/**
 * postgres-mcp - Progress Notification Utilities Tests
 *
 * Tests for progress notification context building,
 * progress sending, and batch progress reporting.
 */

import { describe, it, expect, vi } from "vitest";
import {
  buildProgressContext,
  sendProgress,
  createBatchProgressReporter,
} from "../progress-utils.js";
import type { ProgressContext } from "../progress-utils.js";
import type { McpServer } from "@modelcontextprotocol/server";

// Create a minimal mock Server
function createMockServer() {
  return {
    server: {
      notification: vi.fn().mockResolvedValue(undefined),
    },
  } as unknown as McpServer;
}

describe("buildProgressContext", () => {
  it("should return undefined when ctx is undefined", () => {
    expect(buildProgressContext(undefined)).toBeUndefined();
  });

  it("should return undefined when server is undefined", () => {
    expect(
      buildProgressContext({ progressToken: "tok-1" } as never),
    ).toBeUndefined();
  });

  it("should return undefined when progressToken is undefined", () => {
    const server = createMockServer();
    expect(buildProgressContext({ server } as never)).toBeUndefined();
  });

  it("should return ProgressContext when both server and progressToken are present", () => {
    const server = createMockServer();
    const ctx = buildProgressContext({
      server,
      progressToken: "tok-1",
    } as never);
    expect(ctx).toBeDefined();
    expect(ctx!.server).toBe(server);
    expect(ctx!.progressToken).toBe("tok-1");
  });

  it("should accept numeric progressToken", () => {
    const server = createMockServer();
    const ctx = buildProgressContext({
      server,
      progressToken: 42,
    } as never);
    expect(ctx).toBeDefined();
    expect(ctx!.progressToken).toBe(42);
  });

  it("should build ProgressContext when sendNotification is provided without server", () => {
    const sendNotification = vi.fn().mockResolvedValue(undefined);
    const controller = new AbortController();
    const ctx = buildProgressContext({
      sendNotification,
      progressToken: "tok-notify",
      signal: controller.signal,
    } as never);
    expect(ctx).toBeDefined();
    expect(ctx!.sendNotification).toBe(sendNotification);
    expect(ctx!.signal).toBe(controller.signal);
    expect(ctx!.server).toBeUndefined();
  });
});

describe("sendProgress", () => {
  it("should no-op when ctx is undefined", async () => {
    await expect(sendProgress(undefined, 1)).resolves.toBeUndefined();
  });

  it("should no-op when progressToken is undefined", async () => {
    const server = createMockServer();
    const ctx: ProgressContext = { server };
    await expect(sendProgress(ctx, 1)).resolves.toBeUndefined();
    expect(server.server.notification).not.toHaveBeenCalled();
  });

  it("should send notification with progress only", async () => {
    const server = createMockServer();
    const ctx: ProgressContext = { server, progressToken: "tok-1" };
    await sendProgress(ctx, 5);

    expect(server.server.notification).toHaveBeenCalledWith({
      method: "notifications/progress",
      params: {
        progressToken: "tok-1",
        progress: 5,
      },
    });
  });

  it("should include total when provided", async () => {
    const server = createMockServer();
    const ctx: ProgressContext = { server, progressToken: "tok-1" };
    await sendProgress(ctx, 3, 10);

    expect(server.server.notification).toHaveBeenCalledWith({
      method: "notifications/progress",
      params: {
        progressToken: "tok-1",
        progress: 3,
        total: 10,
      },
    });
  });

  it("should include message when provided", async () => {
    const server = createMockServer();
    const ctx: ProgressContext = { server, progressToken: "tok-1" };
    await sendProgress(ctx, 3, 10, "Processing item 3 of 10");

    expect(server.server.notification).toHaveBeenCalledWith({
      method: "notifications/progress",
      params: {
        progressToken: "tok-1",
        progress: 3,
        total: 10,
        message: "Processing item 3 of 10",
      },
    });
  });

  it("should omit message when it is empty string", async () => {
    const server = createMockServer();
    const ctx: ProgressContext = { server, progressToken: "tok-1" };
    await sendProgress(ctx, 1, undefined, "");

    const call = (server.server.notification as ReturnType<typeof vi.fn>).mock
      .calls[0]![0] as { params: { message?: string } };
    expect(call.params.message).toBeUndefined();
  });

  it("should silently swallow notification errors", async () => {
    const server = createMockServer();
    (
      server.server.notification as ReturnType<typeof vi.fn>
    ).mockRejectedValueOnce(new Error("transport closed"));

    const ctx: ProgressContext = { server, progressToken: "tok-1" };
    await expect(sendProgress(ctx, 1, 10)).resolves.toBeUndefined();
  });

  it("should prefer sendNotification over server.server.notification", async () => {
    const server = createMockServer();
    const sendNotification = vi.fn().mockResolvedValue(undefined);
    const ctx: ProgressContext = {
      server,
      sendNotification,
      progressToken: "tok-pref",
    };
    await sendProgress(ctx, 2, 4, "Working");

    expect(sendNotification).toHaveBeenCalledWith({
      method: "notifications/progress",
      params: {
        progressToken: "tok-pref",
        progress: 2,
        total: 4,
        message: "Working",
      },
    });
    expect(server.server.notification).not.toHaveBeenCalled();
  });

  it("should rethrow notification errors when throwOnError is true", async () => {
    const sendNotification = vi
      .fn()
      .mockRejectedValueOnce(new Error("stream broken"));
    const ctx: ProgressContext = { sendNotification, progressToken: "tok-err" };

    await expect(
      sendProgress(ctx, 1, 2, undefined, { throwOnError: true }),
    ).rejects.toThrow("stream broken");
  });

  it("should strip unsafe control chars from message and omit if blank after stripping", async () => {
    const sendNotification = vi.fn().mockResolvedValue(undefined);
    const ctx: ProgressContext = { sendNotification, progressToken: "tok-sec" };

    await sendProgress(ctx, 1, 2, "ok\x00\x1b\u202e\nmsg");
    await sendProgress(ctx, 2, 2, "\x00\x1f\x7f");

    expect(sendNotification).toHaveBeenCalledTimes(2);
    expect(
      (sendNotification.mock.calls[0]![0] as { params: { message?: string } })
        .params.message,
    ).toBe("ok    msg");
    expect(
      (sendNotification.mock.calls[1]![0] as { params: { message?: string } })
        .params.message,
    ).toBeUndefined();
  });

  it("should skip or throw on non-finite progress or total values", async () => {
    const sendNotification = vi.fn().mockResolvedValue(undefined);
    const ctx: ProgressContext = { sendNotification, progressToken: "tok-nan" };

    await sendProgress(ctx, Number.NaN, 5, "bad");
    await sendProgress(ctx, 1, Number.POSITIVE_INFINITY, "bad");
    expect(sendNotification).not.toHaveBeenCalled();

    await expect(
      sendProgress(ctx, Number.NaN, 5, undefined, { throwOnError: true }),
    ).rejects.toThrow(RangeError);
    await expect(
      sendProgress(ctx, 1, Number.POSITIVE_INFINITY, undefined, {
        throwOnError: true,
      }),
    ).rejects.toThrow(RangeError);
  });

  it("should skip or throw when signal is aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const sendNotification = vi.fn().mockResolvedValue(undefined);
    const ctx: ProgressContext = {
      sendNotification,
      progressToken: "tok-abort",
      signal: controller.signal,
    };

    await expect(sendProgress(ctx, 1, 2)).resolves.toBeUndefined();
    expect(sendNotification).not.toHaveBeenCalled();

    await expect(
      sendProgress(ctx, 1, 2, undefined, { throwOnError: true }),
    ).rejects.toThrow("Operation cancelled by client");
  });
});

describe("createBatchProgressReporter", () => {
  it("should throttle notifications and always emit completion", async () => {
    const sendNotification = vi.fn().mockResolvedValue(undefined);
    const ctx: ProgressContext = { sendNotification, progressToken: "tok-batch" };
    const report = createBatchProgressReporter(ctx, 5, 2);

    await report(1, "step 1");
    await report(2, "step 2");
    await report(3, "step 3");
    await report(4, "step 4");
    await report(5, "step 5");

    expect(sendNotification).toHaveBeenCalledTimes(3);
    expect(sendNotification.mock.calls.map((c) => (c[0] as { params: { progress: number } }).params.progress)).toEqual([2, 4, 5]);
  });

  it("should ignore duplicate completion, regressive, and non-finite current values", async () => {
    const sendNotification = vi.fn().mockResolvedValue(undefined);
    const ctx: ProgressContext = { sendNotification, progressToken: "tok-mono" };
    const report = createBatchProgressReporter(ctx, 5, 2);

    await report(Number.NaN, "bad");
    await report(Number.POSITIVE_INFINITY, "inf");
    await report(2, "step 2");
    await report(2, "dup 2");
    await report(1, "regressive");
    await report(5, "done");
    await report(5, "dup done");
    await report(6, "past total");

    expect(sendNotification).toHaveBeenCalledTimes(3);
    expect(
      sendNotification.mock.calls.map(
        (c) => (c[0] as { params: { progress: number } }).params.progress,
      ),
    ).toEqual([2, 5, 6]);
  });

  it("should no-op when ctx is undefined or total <= 0", async () => {
    const sendNotification = vi.fn().mockResolvedValue(undefined);
    const reportNoCtx = createBatchProgressReporter(undefined, 5, 1);
    const reportZero = createBatchProgressReporter(
      { sendNotification, progressToken: "tok-0" },
      0,
      1,
    );
    const reportNaN = createBatchProgressReporter(
      { sendNotification, progressToken: "tok-nan" },
      Number.NaN,
      1,
    );
    const reportInf = createBatchProgressReporter(
      { sendNotification, progressToken: "tok-inf" },
      Number.POSITIVE_INFINITY,
      1,
    );

    await expect(reportNoCtx(1)).resolves.toBeUndefined();
    await expect(reportZero(1)).resolves.toBeUndefined();
    await expect(reportNaN(1)).resolves.toBeUndefined();
    await expect(reportInf(1)).resolves.toBeUndefined();
    expect(sendNotification).not.toHaveBeenCalled();
  });
});
