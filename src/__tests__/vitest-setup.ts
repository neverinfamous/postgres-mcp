import { afterAll, afterEach, vi } from "vitest";

const BASE_ENV_SYMBOL = Symbol.for("postgres-mcp.vitest.baseEnv");
const globalStore = globalThis as Record<
  symbol,
  Record<string, string | undefined> | undefined
>;

let baseEnv = globalStore[BASE_ENV_SYMBOL];
if (baseEnv === undefined) {
  baseEnv = { ...process.env };
  globalStore[BASE_ENV_SYMBOL] = baseEnv;
}

afterEach(() => {
  vi.useRealTimers();
});

afterAll(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  const snapshot = globalStore[BASE_ENV_SYMBOL];
  if (snapshot === undefined) {
    return;
  }
  for (const key of Object.keys(process.env)) {
    if (!Object.hasOwn(snapshot, key)) {
      Reflect.deleteProperty(process.env, key);
    }
  }
  for (const [key, value] of Object.entries(snapshot)) {
    if (value === undefined) {
      Reflect.deleteProperty(process.env, key);
    } else if (process.env[key] !== value) {
      process.env[key] = value;
    }
  }
});
