import { test, expect } from "./fixtures.js";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  CallToolResultSchema,
  ProgressNotificationSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { createClient } from "./helpers.js";

test.describe.configure({ mode: "serial" });

test.describe("Progress Notifications (Transport Layer)", () => {
  let client: Client;

  test.beforeAll(async () => {
    client = await createClient();
  });

  test.afterAll(async () => {
    await client.close();
  });

  test("pg_dump_table emits progress events", async () => {
    const notifications: Array<{ progress: number; total?: number }> = [];

    // We use callTool with the onprogress option
    const response = await client.callTool(
      {
        name: "pg_dump_table",
        arguments: {
          table: "test_products",
          includeData: true,
          limit: 5, // keep it small for speed
        },
      },
      CallToolResultSchema,
      {
        onprogress: (progress) => {
          notifications.push({
            progress: progress.progress,
            total: progress.total,
          });
        },
      }
    );

    // Wait a brief moment to allow SSE stream to flush any trailing notifications
    await new Promise(resolve => setTimeout(resolve, 500));

    // Verify the tool actually completed
    console.log("RECEIVED NOTIFICATIONS:", notifications);
    expect(response.content.length).toBeGreaterThan(0);
    expect(response.isError).toBeFalsy();

    // Verify progress notifications were emitted and received over the transport
    expect(notifications.length).toBeGreaterThanOrEqual(2);
    
    // Verify the sequence: 1/3, 2/3, 3/3
    expect(notifications[0].progress).toBe(1);
    expect(notifications[0].total).toBe(3);
    
    // The last notification should be completion
    const last = notifications[notifications.length - 1];
    expect(last.progress).toBe(3);
    expect(last.total).toBe(3);
  });
});
