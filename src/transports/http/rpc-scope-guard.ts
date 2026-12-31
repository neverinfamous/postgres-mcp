/**
 * postgres-mcp - Pre-SDK HTTP JSON-RPC Batch & Scope Guard
 *
 * [BOUNDARY]: Enforces JSON-RPC batch size caps (`MAX_RPC_BATCH_SIZE = 16`)
 * and OAuth 2.1 scopes on SEP-2640 `skills/*` (`read` + `db:{name}` when database-scoped),
 * `prompts/get` (`authorizePromptRead`), and `resources/{read,directory/read,subscribe,unsubscribe}`
 * (`authorizeResourceRead`, with `postgres://table/*` reads and subscriptions checking `SCOPES.READ` pre-SDK) before
 * dispatching into `@modelcontextprotocol/node` transports (because
 * `McpServer`'s `extensions: [skillCatalog]` option registers handlers directly on `McpServer`).
 */

import type { ServerResponse } from "node:http";
import { getAuthContext } from "../../auth/auth-context.js";
import { InsufficientScopeError, isOAuthError } from "../../auth/errors.js";
import { formatOAuthError } from "../../auth/middleware.js";
import {
  authorizePromptRead,
  authorizeResourceRead,
} from "../../auth/scope-enforcement.js";
import { hasDatabaseScope, hasScope, SCOPE_PATTERNS, SCOPES } from "../../auth/scopes.js";
import { isRecord } from "../../utils/type-guards.js";
import { MAX_JSONRPC_BATCH_SIZE } from "./body-and-bind.js";

export const MAX_RPC_BATCH_SIZE = MAX_JSONRPC_BATCH_SIZE;

function writeOAuthForbidden(res: ServerResponse, error: unknown): void {
  const { status, body } = formatOAuthError(error);
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (isOAuthError(error) && error.wwwAuthenticate) {
    headers["WWW-Authenticate"] = error.wwwAuthenticate;
  }
  res.writeHead(status, headers);
  res.end(JSON.stringify(body));
}

function checkSkillsRpcScope(
  res: ServerResponse,
  authCtx: NonNullable<ReturnType<typeof getAuthContext>>,
  databaseName?: string,
): boolean {
  if (!hasScope(authCtx.scopes, SCOPES.READ)) {
    writeOAuthForbidden(res, new InsufficientScopeError([SCOPES.READ]));
    return false;
  }
  const isAdmin =
    hasScope(authCtx.scopes, SCOPES.ADMIN) ||
    hasScope(authCtx.scopes, SCOPES.FULL);
  const hasDb = authCtx.scopes.some((s) => SCOPE_PATTERNS.DATABASE.test(s));
  if (
    !isAdmin &&
    hasDb &&
    databaseName !== undefined &&
    databaseName !== "" &&
    !hasDatabaseScope(authCtx.scopes, databaseName)
  ) {
    writeOAuthForbidden(
      res,
      new InsufficientScopeError([`db:${databaseName}`]),
    );
    return false;
  }
  return true;
}

type RpcMethodScopeCategory = "skills" | "prompt" | "resource" | "other";

const RPC_METHOD_SCOPE_MAP: ReadonlyMap<string, RpcMethodScopeCategory> =
  new Map<string, RpcMethodScopeCategory>([
    ["prompts/get", "prompt"],
    ["resources/read", "resource"],
    ["resources/directory/read", "resource"],
    ["resources/subscribe", "resource"],
    ["resources/unsubscribe", "resource"],
  ]);

function classifyRpcMethod(method: string): RpcMethodScopeCategory {
  if (method.startsWith("skills/")) return "skills";
  return RPC_METHOD_SCOPE_MAP.get(method) ?? "other";
}

type AuthenticatedAuthCtx = NonNullable<ReturnType<typeof getAuthContext>>;

const RPC_SCOPE_HANDLERS: Readonly<
  Record<
    RpcMethodScopeCategory,
    (
      msg: Record<string, unknown>,
      res: ServerResponse,
      authCtx: AuthenticatedAuthCtx,
      databaseName?: string,
    ) => boolean
  >
> = {
  skills: (_msg, res, authCtx, databaseName) =>
    checkSkillsRpcScope(res, authCtx, databaseName),
  prompt: (_msg, res, authCtx) => {
    try {
      authorizePromptRead(authCtx);
      return true;
    } catch (err: unknown) {
      writeOAuthForbidden(res, err);
      return false;
    }
  },
  resource: (msg, res, authCtx, databaseName) => {
    const params = isRecord(msg["params"]) ? msg["params"] : undefined;
    const uri = typeof params?.["uri"] === "string" ? params["uri"] : "";
    // [BOUNDARY]: Pre-SDK checks `SCOPES.READ`; `readDynamicTablePayload` and `enforceSubscriptionScope` enforce `pg_describe_table` (`db:{name}` & granular scopes).
    if (uri.startsWith("postgres://table/")) {
      if (!hasScope(authCtx.scopes, SCOPES.READ)) {
        writeOAuthForbidden(res, new InsufficientScopeError([SCOPES.READ]));
        return false;
      }
      return true;
    }
    try {
      authorizeResourceRead(authCtx, uri, databaseName);
      return true;
    } catch (err: unknown) {
      writeOAuthForbidden(res, err);
      return false;
    }
  },
  other: () => true,
};

function checkSingleRpcMessage(
  msg: Record<string, unknown>,
  res: ServerResponse,
  authCtx: ReturnType<typeof getAuthContext>,
  databaseName?: string,
): boolean {
  if (!authCtx?.authenticated) {
    return true;
  }

  const method = msg["method"];
  if (typeof method !== "string") {
    return true;
  }

  const category = classifyRpcMethod(method);
  return RPC_SCOPE_HANDLERS[category](msg, res, authCtx, databaseName);
}

/**
 * Validate JSON-RPC batch structure and pre-SDK OAuth scopes.
 * Returns `true` when the request may proceed, or `false` if a response was written.
 */
export function enforceHttpRpcScopeGuard(
  body: unknown,
  res: ServerResponse,
  databaseName?: string,
): boolean {
  const authCtx = getAuthContext();
  if (Array.isArray(body)) {
    if (body.length > MAX_RPC_BATCH_SIZE) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          error: {
            code: -32600,
            message: `JSON-RPC batch size exceeds maximum of ${String(MAX_RPC_BATCH_SIZE)}`,
          },
          id: null,
        }),
      );
      return false;
    }
    if (body.length === 0 || body.some((item) => !isRecord(item))) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          error: { code: -32600, message: "Invalid JSON-RPC batch request" },
          id: null,
        }),
      );
      return false;
    }
    for (const item of body) {
      if (
        !isRecord(item) ||
        !checkSingleRpcMessage(item, res, authCtx, databaseName)
      ) {
        return false;
      }
    }
    return true;
  }

  if (isRecord(body)) {
    return checkSingleRpcMessage(body, res, authCtx, databaseName);
  }
  return true;
}
