/**
 * Minimal loopback PostgreSQL v3 Simple Query wire-protocol stub for PgBouncer E2E tests.
 *
 * [BOUNDARY]: Binds strictly to `127.0.0.1:0`. Returns deterministic synthetic rows
 * for known PgBouncer `SHOW *` verbs (including sensitive `CONFIG` entries for
 * redaction checks) and an empty `CommandComplete` tagged with the leading verb
 * for other console commands (`RELOAD`, `PAUSE`, `RESUME`, `RECONNECT`, etc.).
 */

import * as net from "node:net";

interface StubResultSet {
  readonly columns: readonly string[];
  readonly rows: readonly (readonly string[])[];
  readonly tag: string;
}

export interface PgBouncerWireStub {
  readonly host: string;
  readonly port: number;
  readonly url: string;
  readonly commands: string[];
  close(): Promise<void>;
}

const SHOW_RESPONSES = new Map<string, StubResultSet>([
  [
    "SHOW POOLS",
    {
      columns: ["database", "user", "cl_active", "cl_waiting", "sv_active"],
      rows: [["postgres", "postgres", "2", "0", "1"]],
      tag: "SHOW",
    },
  ],
  [
    "SHOW STATS",
    {
      columns: ["database", "total_xact_count", "total_query_count"],
      rows: [["postgres", "42", "128"]],
      tag: "SHOW",
    },
  ],
  [
    "SHOW STATS_TOTALS",
    {
      columns: ["database", "xact_count", "query_count"],
      rows: [["postgres", "42", "128"]],
      tag: "SHOW",
    },
  ],
  [
    "SHOW STATS_AVERAGES",
    {
      columns: ["database", "xact_count", "query_count"],
      rows: [["postgres", "7", "21"]],
      tag: "SHOW",
    },
  ],
  [
    "SHOW CLIENTS",
    {
      columns: ["type", "user", "database", "state", "addr"],
      rows: [["C", "postgres", "postgres", "active", "127.0.0.1"]],
      tag: "SHOW",
    },
  ],
  [
    "SHOW SERVERS",
    {
      columns: ["type", "user", "database", "state", "addr"],
      rows: [["S", "postgres", "postgres", "idle", "127.0.0.1"]],
      tag: "SHOW",
    },
  ],
  [
    "SHOW DATABASES",
    {
      columns: ["name", "host", "port", "database", "pool_size"],
      rows: [["postgres", "127.0.0.1", "5432", "postgres", "20"]],
      tag: "SHOW",
    },
  ],
  [
    "SHOW LISTS",
    {
      columns: ["list", "items"],
      rows: [
        ["databases", "1"],
        ["users", "1"],
        ["pools", "1"],
      ],
      tag: "SHOW",
    },
  ],
  [
    "SHOW CONFIG",
    {
      columns: ["key", "value", "default", "changeable"],
      rows: [
        ["pool_mode", "transaction", "session", "yes"],
        ["auth_file", "/etc/pgbouncer/userlist.txt", "", "yes"],
        ["auth_query", "SELECT usename, passwd FROM pg_shadow", "", "yes"],
      ],
      tag: "SHOW",
    },
  ],
]);

function frameMessage(type: string, payload: Buffer): Buffer {
  const header = Buffer.alloc(5);
  header.write(type, 0, 1, "ascii");
  header.writeInt32BE(payload.length + 4, 1);
  return Buffer.concat([header, payload]);
}

function encodeReadyForQuery(): Buffer {
  return frameMessage("Z", Buffer.from("I", "ascii"));
}

function encodeAuthOk(): Buffer {
  const ok = Buffer.alloc(4);
  ok.writeInt32BE(0, 0);
  return Buffer.concat([frameMessage("R", ok), encodeReadyForQuery()]);
}

function encodeRowDescription(columns: readonly string[]): Buffer {
  const parts: Buffer[] = [];
  const countBuf = Buffer.alloc(2);
  countBuf.writeInt16BE(columns.length, 0);
  parts.push(countBuf);
  for (const col of columns) {
    const meta = Buffer.alloc(18);
    meta.writeInt32BE(25, 6); // TEXT OID
    meta.writeInt16BE(-1, 10);
    meta.writeInt32BE(-1, 12);
    parts.push(Buffer.from(`${col}\0`, "utf8"), meta);
  }
  return frameMessage("T", Buffer.concat(parts));
}

function encodeDataRow(values: readonly string[]): Buffer {
  const parts: Buffer[] = [];
  const countBuf = Buffer.alloc(2);
  countBuf.writeInt16BE(values.length, 0);
  parts.push(countBuf);
  for (const val of values) {
    const bytes = Buffer.from(val, "utf8");
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeInt32BE(bytes.length, 0);
    parts.push(lenBuf, bytes);
  }
  return frameMessage("D", Buffer.concat(parts));
}

function encodeCommandComplete(tag: string): Buffer {
  return frameMessage("C", Buffer.from(`${tag}\0`, "utf8"));
}

function resolveCommand(sql: string): StubResultSet {
  const normalized = sql.trim().replace(/;+$/, "").toUpperCase();
  const known = SHOW_RESPONSES.get(normalized);
  if (known) return known;
  const verb = normalized.split(/\s+/)[0] ?? "OK";
  return { columns: [], rows: [], tag: verb };
}

function handleQuery(socket: net.Socket, sql: string, commands: string[]): void {
  commands.push(sql.trim());
  const result = resolveCommand(sql);
  const chunks: Buffer[] = [];
  if (result.columns.length > 0) {
    chunks.push(encodeRowDescription(result.columns));
    for (const row of result.rows) {
      chunks.push(encodeDataRow(row));
    }
  }
  chunks.push(encodeCommandComplete(result.tag), encodeReadyForQuery());
  socket.write(Buffer.concat(chunks));
}

function attachProtocolHandler(socket: net.Socket, commands: string[]): void {
  let started = false;
  let buffer: Buffer = Buffer.alloc(0);

  socket.on("data", (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length > 0) {
      if (!started) {
        if (buffer.length < 8) return;
        const msgLen = buffer.readInt32BE(0);
        if (msgLen < 8 || msgLen > 1_048_576) {
          socket.destroy();
          return;
        }
        const code = buffer.readInt32BE(4);
        if (buffer.length < msgLen) return;
        buffer = buffer.subarray(msgLen);
        if (code === 80877103) {
          socket.write("N"); // Decline SSLRequest cleanly
          continue;
        }
        started = true;
        socket.write(encodeAuthOk());
        continue;
      }
      if (buffer.length < 5) return;
      const type = buffer.subarray(0, 1).toString("ascii");
      const msgLen = buffer.readInt32BE(1);
      if (msgLen < 4 || msgLen > 1_048_576) {
        socket.destroy();
        return;
      }
      if (buffer.length < msgLen + 1) return;
      const body = buffer.subarray(5, msgLen + 1);
      buffer = buffer.subarray(msgLen + 1);
      if (type === "X") {
        socket.end();
        return;
      }
      if (type === "Q") {
        const sql = body.toString("utf8").replace(/\0+$/, "");
        handleQuery(socket, sql, commands);
      }
    }
  });
}

export async function startPgBouncerWireStub(): Promise<PgBouncerWireStub> {
  const commands: string[] = [];
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {
      socket.destroy();
    });
    socket.on("close", () => {
      sockets.delete(socket);
    });
    attachProtocolHandler(socket, commands);
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      resolve();
    });
  });

  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("PgBouncer wire stub failed to bind TCP port");
  }

  return {
    host: "127.0.0.1",
    port: addr.port,
    url: `postgresql://postgres@127.0.0.1:${String(addr.port)}/pgbouncer`,
    commands,
    async close(): Promise<void> {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    },
  };
}
