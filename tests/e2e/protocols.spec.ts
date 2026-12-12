import { test, expect } from "./fixtures.js";

test.describe("HTTP Transport Protocols", () => {
  test("should return server metadata on GET /", async ({ request }) => {
    const response = await request.get("/");
    expect(response.status()).toBe(200);

    const body = await response.json();
    expect(body).toHaveProperty("name", "postgres-mcp");
    expect(body).toHaveProperty("endpoints");
    expect(body.endpoints).toHaveProperty("POST /mcp");
    expect(body.endpoints).not.toHaveProperty("GET /sse");
  });

  test.describe("Streamable HTTP (MCP 2025-11-25)", () => {
    test("should reject generic payload on /mcp without a session ID", async ({
      request,
    }) => {
      // POST without mcp-session-id AND not an 'initialize' request
      const response = await request.post("/mcp", {
        headers: {
          Accept: "application/json, text/event-stream",
        },
        data: {
          jsonrpc: "2.0",
          id: 1,
          method: "ping",
        },
      });

      expect(response.status()).toBe(400);
      const body = await response.json();
      expect(body.error).toHaveProperty(
        "message",
        "Bad Request: No valid session ID provided",
      );
    });

    test("should reject invalid JSON string body on /mcp", async ({
      request,
    }) => {
      const response = await request.post("/mcp", {
        headers: {
          Accept: "application/json, text/event-stream",
          "Content-Type": "application/json",
        },
        data: Buffer.from('{"broken": json}'),
      });

      expect(response.status()).toBe(400);
      const body = await response.json();
      expect(body.error).toHaveProperty("message", "Parse error: Invalid JSON");
    });

    test("should accept initialization and return session ID", async ({
      request,
    }) => {
      const response = await request.post("/mcp", {
        headers: {
          Accept: "application/json, text/event-stream",
        },
        data: {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: {
              name: "playwright-protocol-test",
              version: "1.0.0",
            },
          },
        },
      });

      expect(response.status()).toBe(200);
      const sessionId = response.headers()["mcp-session-id"];
      expect(sessionId).toBeDefined();
    });
  });
});
