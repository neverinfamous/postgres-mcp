/**
 * postgres-mcp - pgBackRest Subprocess Timeout Grace Timer Tests
 *
 * Verifies `spawnBoundedProcess` preserves `forceKillTimer` after timeout
 * (even if a post-timeout `error` event fires) so `SIGKILL` is sent after
 * the 5s grace window, and clears `forceKillTimer` when the child closes early.
 */

import { EventEmitter } from "node:events";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const { spawnMock } = vi.hoisted(() => ({
  spawnMock: vi.fn(),
}));

vi.mock("node:child_process", () => ({
  spawn: spawnMock,
}));

import {
  runPgBackRest,
  setPgBackRestExecutorForTesting,
} from "../pgbackrest/exec.js";
import type { PostgresAdapter } from "../../postgres-adapter.js";
import { createMockPostgresAdapter } from "../../../../__tests__/mocks/index.js";

interface FakeStream extends EventEmitter {
  destroy: ReturnType<typeof vi.fn>;
}

interface FakeChild extends EventEmitter {
  stdout: FakeStream;
  stderr: FakeStream;
  kill: ReturnType<typeof vi.fn>;
}

function createFakeChild(): FakeChild {
  const stdout = Object.assign(new EventEmitter(), { destroy: vi.fn() });
  const stderr = Object.assign(new EventEmitter(), { destroy: vi.fn() });
  const child = Object.assign(new EventEmitter(), {
    stdout,
    stderr,
    kill: vi.fn(() => true),
  });
  return child;
}

function createConfiguredAdapter(timeoutMs = 1000): PostgresAdapter {
  const mock = createMockPostgresAdapter();
  (mock as Record<string, unknown>)["getEcosystemConfig"] = vi.fn(() => ({
    pgbackrest: {
      binPath: "pgbackrest",
      stanza: "main",
      timeoutMs,
      allowRestore: false,
    },
  }));
  return mock as unknown as PostgresAdapter;
}

describe("pgBackRest spawnBoundedProcess timeout SIGKILL grace timer", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    setPgBackRestExecutorForTesting(null);
  });

  it("sends SIGTERM on timeout, preserves forceKillTimer across post-timeout error, and sends SIGKILL after 5s grace", async () => {
    const child = createFakeChild();
    spawnMock.mockReturnValueOnce(child);
    const adapter = createConfiguredAdapter(1000);

    vi.useFakeTimers();
    try {
      const promise = runPgBackRest(adapter, ["info"]);
      const rejection = expect(promise).rejects.toThrow(
        /timed out after 1000ms/i,
      );

      await vi.advanceTimersByTimeAsync(1000);
      await rejection;

      expect(child.kill).toHaveBeenCalledTimes(1);
      expect(child.kill).toHaveBeenNthCalledWith(1, "SIGTERM");
      expect(child.stdout.destroy).toHaveBeenCalledTimes(1);
      expect(child.stderr.destroy).toHaveBeenCalledTimes(1);

      // Post-timeout stream/launch error must not clear the pending SIGKILL timer.
      child.emit("error", new Error("post-timeout stream error"));

      await vi.advanceTimersByTimeAsync(5000);
      expect(child.kill).toHaveBeenCalledTimes(2);
      expect(child.kill).toHaveBeenNthCalledWith(2, "SIGKILL");
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears forceKillTimer when child closes before the 5s grace window expires", async () => {
    const child = createFakeChild();
    spawnMock.mockReturnValueOnce(child);
    const adapter = createConfiguredAdapter(1000);

    vi.useFakeTimers();
    try {
      const promise = runPgBackRest(adapter, ["info"]);
      const rejection = expect(promise).rejects.toThrow(
        /timed out after 1000ms/i,
      );

      await vi.advanceTimersByTimeAsync(1000);
      await rejection;

      expect(child.kill).toHaveBeenCalledTimes(1);
      expect(child.kill).toHaveBeenNthCalledWith(1, "SIGTERM");

      child.emit("close", null, "SIGTERM");

      await vi.advanceTimersByTimeAsync(5000);
      expect(child.kill).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
