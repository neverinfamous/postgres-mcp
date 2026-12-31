/**
 * Payload Contract Tests: Docstore
 *
 * Validates all 9 docstore collection/document/index tools using an isolated
 * temporary collection and guaranteed try/finally cleanup.
 */

import { randomUUID } from "node:crypto";
import { test, expect } from "./fixtures.js";
import type { Client } from "@modelcontextprotocol/client";
import { createClient, callToolAndParse, expectSuccess } from "./helpers.js";

test.describe.configure({ mode: "serial" });

test.describe("Payload Contracts: Docstore", () => {
  let client: Client;
  const suffix = randomUUID().slice(0, 8).replace(/-/g, "");
  const collection = `e2e_docs_${suffix}`;

  test.beforeAll(async () => {
    client = await createClient();
  });

  test.afterAll(async () => {
    try {
      await callToolAndParse(client, "pg_doc_drop_collection", {
        collection,
        ifExists: true,
      }).catch(() => undefined);
    } finally {
      await client.close();
    }
  });

  test("lists seeded test_documents and runs full collection/doc/index lifecycle", async () => {
    const listed = await callToolAndParse(
      client,
      "pg_doc_list_collections",
      {},
    );
    expectSuccess(listed);
    expect(Array.isArray(listed.collections)).toBe(true);

    const created = await callToolAndParse(
      client,
      "pg_doc_create_collection",
      { collection },
    );
    expectSuccess(created);

    const info = await callToolAndParse(client, "pg_doc_collection_info", {
      collection,
    });
    expectSuccess(info);

    const added = await callToolAndParse(client, "pg_doc_add", {
      collection,
      documents: [{ name: "Ada", role: "engineer", score: 10 }],
    });
    expectSuccess(added);

    const found = await callToolAndParse(client, "pg_doc_find", {
      collection,
      filter: { name: "Ada" },
      fields: ["name", "role"],
    });
    expectSuccess(found);
    expect(Array.isArray(found.documents)).toBe(true);

    const modified = await callToolAndParse(client, "pg_doc_modify", {
      collection,
      filter: { name: "Ada" },
      set: { score: 20 },
    });
    expectSuccess(modified);

    const indexed = await callToolAndParse(client, "pg_doc_create_index", {
      collection,
      field: "role",
    });
    expectSuccess(indexed);

    const removed = await callToolAndParse(client, "pg_doc_remove", {
      collection,
      filter: { name: "Ada" },
    });
    expectSuccess(removed);

    const dropped = await callToolAndParse(client, "pg_doc_drop_collection", {
      collection,
    });
    expectSuccess(dropped);
  });

  test("returns structured error for missing collection and empty args", async () => {
    const missing = await callToolAndParse(client, "pg_doc_find", {
      collection: `nonexistent_docs_${suffix}`,
    });
    expect(missing.success).toBe(false);
    expect(typeof missing.error).toBe("string");

    const emptyCreate = await callToolAndParse(
      client,
      "pg_doc_create_collection",
      {},
    );
    expect(emptyCreate.success).toBe(false);
    expect(typeof emptyCreate.error).toBe("string");
  });
});
