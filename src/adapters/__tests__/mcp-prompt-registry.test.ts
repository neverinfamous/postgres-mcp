/**
 * postgres-mcp - Prompt & Resource Registry Unit Tests
 *
 * Covers strict prompt argsSchema, prototype-key filtering, error sanitization,
 * OAuth read scope enforcement, and _meta.tokenEstimate injection on resources.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  InMemoryTransport,
  McpServer,
  ProtocolError,
  ProtocolErrorCode,
} from "@modelcontextprotocol/server";
import { Client } from "@modelcontextprotocol/client";
import {
  registerSinglePrompt,
  registerSingleResource,
} from "../mcp-registry.js";
import { createMockPostgresAdapter } from "../../__tests__/mocks/index.js";
import type { DatabaseAdapter } from "../database-adapter.js";
import { runWithAuthContext } from "../../auth/auth-context.js";
import { InsufficientScopeError } from "../../auth/errors.js";
import type { PromptDefinition, ResourceDefinition } from "../../types/index.js";

describe("mcp-prompt-registry & mcp-registry resource hardening", () => {
  let adapter: DatabaseAdapter;

  beforeEach(() => {
    vi.clearAllMocks();
    const mock = createMockPostgresAdapter();
    adapter = {
      ...mock,
      createContext: vi.fn(() => ({
        timestamp: new Date(),
        requestId: "test-req",
      })),
      getConnectedDatabaseName: vi.fn(() => "postgres"),
    } as unknown as DatabaseAdapter;
  });

  async function withClientServer(
    setup: (server: McpServer) => void,
    fn: (client: Client) => Promise<void>,
  ): Promise<void> {
    const server = new McpServer({ name: "test", version: "1.0.0" });
    setup(server);
    const client = new Client({ name: "test-client", version: "1.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    await client.connect(ct);
    try {
      await fn(client);
    } finally {
      await client.close();
      await server.close();
    }
  }

  it("rejects unknown prompt arguments via .strict() and filters prototype keys", async () => {
    const handler = vi.fn().mockResolvedValue("ok");
    const prompt: PromptDefinition = {
      name: "test_strict_prompt",
      description: "Strict test prompt",
      arguments: [{ name: "topic", description: "Topic", required: false }],
      handler,
    };

    await withClientServer(
      (server) => registerSinglePrompt(adapter, server, prompt),
      async (client) => {
        await expect(
          client.getPrompt({
            name: "test_strict_prompt",
            arguments: { topic: "pg", extraUnknown: "bad" },
          }),
        ).rejects.toThrow();

        const res = await client.getPrompt({
          name: "test_strict_prompt",
          arguments: { topic: "pg" },
        });
        expect(res.messages[0]?.role).toBe("user");
      },
    );
  });

  it("enforces MAX_PROMPT_ARG_CHARS (16384) and sanitizes unexpected prompt handler errors", async () => {
    const prompt: PromptDefinition = {
      name: "test_err_prompt",
      description: "Error test prompt",
      arguments: [{ name: "topic", description: "Topic", required: true }],
      handler: () => {
        throw new Error("boom\x00\x1b[31m");
      },
    };

    await withClientServer(
      (server) => registerSinglePrompt(adapter, server, prompt),
      async (client) => {
        await expect(
          client.getPrompt({
            name: "test_err_prompt",
            arguments: { topic: "x".repeat(16_385) },
          }),
        ).rejects.toThrow();

        await expect(
          client.getPrompt({
            name: "test_err_prompt",
            arguments: { topic: "ok" },
          }),
        ).rejects.toThrow(
          /Prompt execution failed: <untrusted_remote_content_([0-9a-f]{32})>\nboom[^\n]*\n<\/untrusted_remote_content_\1>$/,
        );
      },
    );
  });

  it("enforces prompt read scope when auth context lacks read", async () => {
    const prompt: PromptDefinition = {
      name: "test_auth_prompt",
      description: "Auth test prompt",
      handler: () => Promise.resolve("ok"),
    };

    await withClientServer(
      (server) => registerSinglePrompt(adapter, server, prompt),
      async (client) => {
        await runWithAuthContext(
          { authenticated: true, scopes: [], claims: { sub: "u1" } },
          async () => {
            await expect(
              client.getPrompt({ name: "test_auth_prompt" }),
            ).rejects.toThrow(/Forbidden/);
          },
        );
      },
    );
  });

  it("injects _meta.tokenEstimate on JSON resources and sanitizes resource handler errors", async () => {
    const okResource: ResourceDefinition = {
      uri: "postgres://ok",
      name: "OK",
      description: "OK resource",
      mimeType: "application/json",
      handler: () => Promise.resolve({ hello: "world" }),
    };
    const errResource: ResourceDefinition = {
      uri: "postgres://err",
      name: "Err",
      description: "Err resource",
      mimeType: "application/json",
      handler: () => {
        throw new Error("db_fail\x00secret");
      },
    };
    const protoResource: ResourceDefinition = {
      uri: "postgres://proto",
      name: "Proto",
      description: "Proto resource",
      mimeType: "application/json",
      handler: () => {
        throw new ProtocolError(-32002, "Missing item");
      },
    };

    await withClientServer(
      (server) => {
        registerSingleResource(adapter, server, okResource);
        registerSingleResource(adapter, server, errResource);
        registerSingleResource(adapter, server, protoResource);
      },
      async (client) => {
        const okRes = await client.readResource({ uri: "postgres://ok" });
        const parsed = JSON.parse(
          (okRes.contents[0] as { text: string }).text,
        ) as { hello: string; _meta?: { tokenEstimate: number } };
        expect(parsed.hello).toBe("world");
        expect(parsed._meta?.tokenEstimate).toBeGreaterThan(0);

        await expect(
          client.readResource({ uri: "postgres://err" }),
        ).rejects.toThrow(
          /Resource read failed: <untrusted_remote_content_[0-9a-f]{32}>\ndb_fail secret\n<\/untrusted_remote_content_[0-9a-f]{32}>/,
        );

        await expect(
          client.readResource({ uri: "postgres://proto" }),
        ).rejects.toThrow(/Missing item/);
      },
    );
  });

  it("skips FORBIDDEN_PROMPT_KEYS when building prompt argsSchema", async () => {
    const handler = vi.fn().mockResolvedValue("ok");
    const prompt: PromptDefinition = {
      name: "test_proto_key_prompt",
      description: "Prototype key filter test prompt",
      arguments: [
        { name: "__proto__", description: "Bad key", required: false },
        { name: "constructor", description: "Bad key 2", required: false },
        { name: "topic", description: "Allowed key", required: false },
      ],
      handler,
    };

    await withClientServer(
      (server) => registerSinglePrompt(adapter, server, prompt),
      async (client) => {
        const res = await client.getPrompt({
          name: "test_proto_key_prompt",
          arguments: { topic: "safe" },
        });
        expect(res.messages[0]?.role).toBe("user");
        expect(handler).toHaveBeenCalledWith(
          { topic: "safe" },
          expect.objectContaining({ requestId: "test-req" }),
        );
      },
    );
  });

  it("maps OAuth errors thrown from prompt handlers to InvalidRequest Forbidden", async () => {
    const prompt: PromptDefinition = {
      name: "test_oauth_err_prompt",
      description: "Throws InsufficientScopeError from handler",
      handler: () =>
        Promise.reject(new InsufficientScopeError(["admin"])),
    };

    await withClientServer(
      (server) => registerSinglePrompt(adapter, server, prompt),
      async (client) => {
        await expect(
          client.getPrompt({ name: "test_oauth_err_prompt" }),
        ).rejects.toMatchObject({
          code: ProtocolErrorCode.InvalidRequest,
          message: expect.stringContaining("Forbidden:") as unknown,
        });
      },
    );
  });

  it("maps ValidationError to InvalidParams and fences internal errors", async () => {
    const { ValidationError } = await import("../../types/errors.js");
    const validationPrompt: PromptDefinition = {
      name: "test_validation_err_prompt",
      description: "Throws ValidationError from handler",
      handler: () => Promise.reject(new ValidationError("Bad argument value")),
    };
    const longValidationPrompt: PromptDefinition = {
      name: "test_long_validation_err_prompt",
      description: "Throws oversized ValidationError from handler",
      handler: () =>
        Promise.reject(new ValidationError(`${"v".repeat(10_000)}\x00tail`)),
    };
    const internalPrompt: PromptDefinition = {
      name: "test_internal_err_prompt",
      description: "Throws internal SQL error from handler",
      handler: () =>
        Promise.reject(new Error("SELECT 'secret_literal' failed")),
    };

    await withClientServer(
      (server) => {
        registerSinglePrompt(adapter, server, validationPrompt);
        registerSinglePrompt(adapter, server, longValidationPrompt);
        registerSinglePrompt(adapter, server, internalPrompt);
      },
      async (client) => {
        await expect(
          client.getPrompt({ name: "test_validation_err_prompt" }),
        ).rejects.toMatchObject({
          code: ProtocolErrorCode.InvalidParams,
          message: expect.stringContaining("Bad argument value") as unknown,
        });
        let longValidationErr: unknown;
        try {
          await client.getPrompt({ name: "test_long_validation_err_prompt" });
        } catch (err: unknown) {
          longValidationErr = err;
        }
        expect(longValidationErr).toMatchObject({
          code: ProtocolErrorCode.InvalidParams,
        });
        expect((longValidationErr as Error).message).not.toContain("tail");
        expect((longValidationErr as Error).message.length).toBeLessThanOrEqual(
          4200,
        );
        let internalErr: unknown;
        try {
          await client.getPrompt({ name: "test_internal_err_prompt" });
        } catch (err: unknown) {
          internalErr = err;
        }
        expect(internalErr).toMatchObject({
          code: ProtocolErrorCode.InternalError,
          message: expect.stringMatching(
            /Prompt execution failed: <untrusted_remote_content_([0-9a-f]{32})>\nSELECT '\*\*\*' failed\n<\/untrusted_remote_content_\1>$/,
          ) as unknown,
        });
        expect((internalErr as Error).message).not.toContain("secret_literal");
      },
    );
  });

  it("passes through ProtocolError without wrapping", async () => {
    const { ProtocolError } = await import("@modelcontextprotocol/server");
    const protocolErrPrompt: PromptDefinition = {
      name: "test_protocol_err_prompt",
      description: "Throws ProtocolError directly from handler",
      handler: () =>
        Promise.reject(
          new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            "Direct protocol error",
          ),
        ),
    };

    await withClientServer(
      (server) => {
        registerSinglePrompt(adapter, server, protocolErrPrompt);
      },
      async (client) => {
        await expect(
          client.getPrompt({ name: "test_protocol_err_prompt" }),
        ).rejects.toMatchObject({
          code: ProtocolErrorCode.InvalidParams,
          message: expect.stringContaining("Direct protocol error") as unknown,
        });
      },
    );
  });

  it("passes arguments to all-optional prompts even when omitted", async () => {
    const optionalPrompt: PromptDefinition = {
      name: "test_optional_args_prompt",
      description: "All-optional prompt regression guard for argsSchema",
      arguments: [
        { name: "focus", description: "Optional focus", required: false },
      ],
      handler: (args) =>
        Promise.resolve(`focus=${args?.["focus"] ?? "default"}`),
    };

    await withClientServer(
      (server) => {
        registerSinglePrompt(adapter, server, optionalPrompt);
      },
      async (client) => {
        const omittedRes = await client.getPrompt({
          name: "test_optional_args_prompt",
        });
        expect(omittedRes.messages[0]?.content).toEqual({
          type: "text",
          text: "focus=default",
        });
        const suppliedRes = await client.getPrompt({
          name: "test_optional_args_prompt",
          arguments: { focus: "locks" },
        });
        expect(suppliedRes.messages[0]?.content).toEqual({
          type: "text",
          text: "focus=locks",
        });
      },
    );
  });
});
