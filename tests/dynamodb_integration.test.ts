/**
 * Integration test: DynamoDB Local with "test" prefix tables.
 * Validates all CRUD operations against a real DynamoDB Local instance.
 * S3 Vectors is omitted (no local emulator); vectorSearch methods return [].
 *
 * Prerequisites: DynamoDB Local running on http://localhost:8000
 *   docker run -d -p 8000:8000 amazon/dynamodb-local
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { DynamoDBStore } from "../src/database/dynamodb/dynamodb.js";
import type { MemoryItem, MemoryCategory, Resource, CategoryItem } from "../src/database/models.js";

const ENDPOINT = "http://localhost:8000";
const TABLE_PREFIX = "test";
const SCOPE_FIELDS = ["workspace_id", "agent_id", "channel_id", "user_id", "memory_purpose"];

// Dummy AWS credentials for DynamoDB Local
process.env.AWS_ACCESS_KEY_ID = "fakeMyKeyId";
process.env.AWS_SECRET_ACCESS_KEY = "fakeSecretAccessKey";

let store: DynamoDBStore;

describe("DynamoDB Local integration (test prefix)", () => {
  beforeAll(async () => {
    store = new DynamoDBStore({
      region: "us-east-1",
      endpoint: ENDPOINT,
      tablePrefix: TABLE_PREFIX,
      ddl_mode: "create",
      scopeFields: SCOPE_FIELDS,
      vectorBucketName: null, // no S3 Vectors
    });
    await store.waitUntilReady();
  }, 30000);

  afterAll(async () => {
    // Clean up all test data but leave tables
    await store.memory_item_repo.clearItems({ workspace_id: "ws-integ" });
    await store.memory_item_repo.clearItems({ workspace_id: "ws-integ-2" });
    await store.memory_category_repo.clearCategories({ workspace_id: "ws-integ" });
    await store.resource_repo.clearResources({ workspace_id: "ws-integ" });
    await store.close();
  }, 15000);

  // ===== Table Creation =====
  it("should create 4 tables with test_ prefix", async () => {
    const { DynamoDBClient, ListTablesCommand } = await import("@aws-sdk/client-dynamodb");
    const client = new DynamoDBClient({ region: "us-east-1", endpoint: ENDPOINT });
    const result = await client.send(new ListTablesCommand({}));
    client.destroy();

    const tables = result.TableNames ?? [];
    expect(tables).toContain("test_resources");
    expect(tables).toContain("test_memory_items");
    expect(tables).toContain("test_memory_categories");
    expect(tables).toContain("test_category_items");
  });

  it("should have GSI on all tables", async () => {
    const { DynamoDBClient, DescribeTableCommand } = await import("@aws-sdk/client-dynamodb");
    const client = new DynamoDBClient({ region: "us-east-1", endpoint: ENDPOINT });

    for (const table of ["test_resources", "test_memory_items", "test_memory_categories", "test_category_items"]) {
      const desc = await client.send(new DescribeTableCommand({ TableName: table }));
      const gsiNames = (desc.Table?.GlobalSecondaryIndexes ?? []).map((g) => g.IndexName);
      expect(gsiNames).toContain("gsi_workspace_id");
      if (table === "test_category_items") {
        expect(gsiNames).toContain("gsi_item_id");
      }
    }
    client.destroy();
  });

  // ===== MemoryItem CRUD =====
  describe("MemoryItem CRUD", () => {
    let createdItem: MemoryItem;

    it("createItem", async () => {
      createdItem = await store.memory_item_repo.createItem({
        memory_type: "knowledge",
        summary: "ユーザーはコーヒーが好き",
        user_data: { workspace_id: "ws-integ", user_id: "u-001", agent_id: "agent-1" },
      });
      expect(createdItem.id).toBeTruthy();
      expect(createdItem.memory_type).toBe("knowledge");
      expect(createdItem.summary).toBe("ユーザーはコーヒーが好き");
    });

    it("getItem", async () => {
      const fetched = await store.memory_item_repo.getItem(createdItem.id);
      expect(fetched).not.toBeNull();
      expect(fetched!.id).toBe(createdItem.id);
      expect(fetched!.summary).toBe("ユーザーはコーヒーが好き");
      // scope fields should be present
      expect((fetched as any).workspace_id).toBe("ws-integ");
      expect((fetched as any).user_id).toBe("u-001");
    });

    it("getItem returns null for non-existent", async () => {
      const fetched = await store.memory_item_repo.getItem("non-existent-id");
      expect(fetched).toBeNull();
    });

    it("listItems by workspace", async () => {
      // Create another item in same workspace but different user
      await store.memory_item_repo.createItem({
        memory_type: "profile",
        summary: "ユーザーBの情報",
        user_data: { workspace_id: "ws-integ", user_id: "u-002" },
      });

      const all = await store.memory_item_repo.listItems({ workspace_id: "ws-integ" });
      expect(Object.keys(all).length).toBeGreaterThanOrEqual(2);

      // Filter by user_id
      const userOnly = await store.memory_item_repo.listItems({ workspace_id: "ws-integ", user_id: "u-001" });
      expect(Object.keys(userOnly).length).toBe(1);
      expect(Object.values(userOnly)[0].summary).toBe("ユーザーはコーヒーが好き");
    });

    it("updateItem", async () => {
      const updated = await store.memory_item_repo.updateItem({
        item_id: createdItem.id,
        summary: "ユーザーはエチオピア産ダークローストコーヒーが好き",
      });
      expect(updated.summary).toBe("ユーザーはエチオピア産ダークローストコーヒーが好き");
      expect(updated.updated_at.getTime()).toBeGreaterThanOrEqual(createdItem.updated_at.getTime());

      // Verify persisted
      const fetched = await store.memory_item_repo.getItem(createdItem.id);
      expect(fetched!.summary).toBe("ユーザーはエチオピア産ダークローストコーヒーが好き");
    });

    it("deleteItem", async () => {
      const tempItem = await store.memory_item_repo.createItem({
        memory_type: "event",
        summary: "削除テスト用",
        user_data: { workspace_id: "ws-integ", user_id: "u-001" },
      });
      await store.memory_item_repo.deleteItem(tempItem.id);
      const fetched = await store.memory_item_repo.getItem(tempItem.id);
      expect(fetched).toBeNull();
    });

    it("vectorSearchItems returns [] without S3 Vectors", async () => {
      const results = await store.memory_item_repo.vectorSearchItems(
        new Array(1536).fill(0.1),
        5,
        { workspace_id: "ws-integ" }
      );
      expect(results).toEqual([]);
    });
  });

  // ===== Scope isolation =====
  describe("Scope isolation", () => {
    it("items in different workspaces are isolated", async () => {
      await store.memory_item_repo.createItem({
        memory_type: "knowledge",
        summary: "ws-integ-2のデータ",
        user_data: { workspace_id: "ws-integ-2", user_id: "u-001" },
      });

      const ws1 = await store.memory_item_repo.listItems({ workspace_id: "ws-integ" });
      const ws2 = await store.memory_item_repo.listItems({ workspace_id: "ws-integ-2" });

      // ws1 should not contain ws2 data and vice versa
      for (const item of Object.values(ws1)) {
        expect((item as any).workspace_id).toBe("ws-integ");
      }
      for (const item of Object.values(ws2)) {
        expect((item as any).workspace_id).toBe("ws-integ-2");
      }
    });

    it("clearItems scoped to workspace", async () => {
      await store.memory_item_repo.clearItems({ workspace_id: "ws-integ-2" });
      const ws2 = await store.memory_item_repo.listItems({ workspace_id: "ws-integ-2" });
      expect(Object.keys(ws2).length).toBe(0);

      // ws-integ should still have data
      const ws1 = await store.memory_item_repo.listItems({ workspace_id: "ws-integ" });
      expect(Object.keys(ws1).length).toBeGreaterThanOrEqual(1);
    });
  });

  // ===== MemoryCategory CRUD =====
  describe("MemoryCategory CRUD", () => {
    let catId: string;

    it("getOrCreateCategory creates new", async () => {
      const cat = await store.memory_category_repo.getOrCreateCategory({
        name: "preferences",
        description: "ユーザーの好みや嗜好",
        user_data: { workspace_id: "ws-integ", user_id: "u-001" },
      });
      expect(cat.id).toBeTruthy();
      expect(cat.name).toBe("preferences");
      catId = cat.id;
    });

    it("getOrCreateCategory returns existing (idempotent)", async () => {
      const cat = await store.memory_category_repo.getOrCreateCategory({
        name: "preferences",
        description: "ユーザーの好みや嗜好",
        user_data: { workspace_id: "ws-integ", user_id: "u-001" },
      });
      expect(cat.id).toBe(catId);
    });

    it("getCategory", async () => {
      const cat = await store.memory_category_repo.getCategory(catId);
      expect(cat).not.toBeNull();
      expect(cat!.name).toBe("preferences");
    });

    it("listCategories", async () => {
      // Create another category
      await store.memory_category_repo.getOrCreateCategory({
        name: "work",
        description: "仕事関連の情報",
        user_data: { workspace_id: "ws-integ", user_id: "u-001" },
      });

      const cats = await store.memory_category_repo.listCategories({ workspace_id: "ws-integ" });
      expect(Object.keys(cats).length).toBeGreaterThanOrEqual(2);
    });

    it("updateCategory", async () => {
      const updated = await store.memory_category_repo.updateCategory({
        category_id: catId,
        summary: "コーヒー、ジャズ音楽が好み",
      });
      expect(updated.summary).toBe("コーヒー、ジャズ音楽が好み");
    });
  });

  // ===== Resource CRUD =====
  describe("Resource CRUD", () => {
    let resourceId: string;

    it("createResource", async () => {
      const res = await store.resource_repo.createResource({
        url: "file:///tmp/test.txt",
        modality: "text",
        local_path: "/tmp/test.txt",
        caption: "テスト文書",
        user_data: { workspace_id: "ws-integ", user_id: "u-001" },
      });
      expect(res.id).toBeTruthy();
      expect(res.url).toBe("file:///tmp/test.txt");
      resourceId = res.id;
    });

    it("getResource", async () => {
      const res = await store.resource_repo.getResource(resourceId);
      expect(res).not.toBeNull();
      expect(res!.url).toBe("file:///tmp/test.txt");
      expect(res!.caption).toBe("テスト文書");
    });

    it("listResources", async () => {
      const resources = await store.resource_repo.listResources({ workspace_id: "ws-integ" });
      expect(Object.keys(resources).length).toBeGreaterThanOrEqual(1);
    });

    it("updateResource", async () => {
      const updated = await store.resource_repo.updateResource({
        resource_id: resourceId,
        caption: "更新されたキャプション",
      });
      expect(updated.caption).toBe("更新されたキャプション");
    });

    it("deleteResource", async () => {
      await store.resource_repo.deleteResource(resourceId);
      const fetched = await store.resource_repo.getResource(resourceId);
      expect(fetched).toBeNull();
    });
  });

  // ===== CategoryItem (link/unlink) =====
  describe("CategoryItem link/unlink", () => {
    let itemId: string;
    let catId: string;

    it("setup: create item and category", async () => {
      const item = await store.memory_item_repo.createItem({
        memory_type: "knowledge",
        summary: "リンクテスト用アイテム",
        user_data: { workspace_id: "ws-integ", user_id: "u-001" },
      });
      itemId = item.id;

      const cat = await store.memory_category_repo.getOrCreateCategory({
        name: "link-test-cat",
        description: "リンクテスト用カテゴリ",
        user_data: { workspace_id: "ws-integ", user_id: "u-001" },
      });
      catId = cat.id;
    });

    it("linkItemCategory", async () => {
      const rel = await store.category_item_repo.linkItemCategory(
        itemId, catId,
        { workspace_id: "ws-integ", user_id: "u-001" }
      );
      expect(rel.item_id).toBe(itemId);
      expect(rel.category_id).toBe(catId);
    });

    it("linkItemCategory is idempotent", async () => {
      const rel = await store.category_item_repo.linkItemCategory(
        itemId, catId,
        { workspace_id: "ws-integ", user_id: "u-001" }
      );
      expect(rel.item_id).toBe(itemId);
    });

    it("getItemCategories", async () => {
      const rels = await store.category_item_repo.getItemCategories(itemId);
      expect(rels.length).toBe(1);
      expect(rels[0].category_id).toBe(catId);
    });

    it("listRelations", async () => {
      const rels = await store.category_item_repo.listRelations({ workspace_id: "ws-integ" });
      expect(rels.length).toBeGreaterThanOrEqual(1);
    });

    it("unlinkItemCategory", async () => {
      await store.category_item_repo.unlinkItemCategory(itemId, catId);
      const rels = await store.category_item_repo.getItemCategories(itemId);
      expect(rels.length).toBe(0);
    });
  });

  // ===== Validate (ddl_mode: "validate") =====
  it("validate mode succeeds when tables exist", async () => {
    const validateStore = new DynamoDBStore({
      region: "us-east-1",
      endpoint: ENDPOINT,
      tablePrefix: TABLE_PREFIX,
      ddl_mode: "validate",
      scopeFields: SCOPE_FIELDS,
      vectorBucketName: null,
    });
    await expect(validateStore.waitUntilReady()).resolves.toBeUndefined();
    await validateStore.close();
  });

  it("validate mode fails when tables don't exist", async () => {
    const validateStore = new DynamoDBStore({
      region: "us-east-1",
      endpoint: ENDPOINT,
      tablePrefix: "nonexistent_prefix",
      ddl_mode: "validate",
      scopeFields: SCOPE_FIELDS,
      vectorBucketName: null,
    });
    await expect(validateStore.waitUntilReady()).rejects.toThrow(/missing table/);
    await validateStore.close();
  });

  // ===== Reconnect / re-open =====
  it("data persists across store instances", async () => {
    // Create item in first store
    const item = await store.memory_item_repo.createItem({
      memory_type: "knowledge",
      summary: "永続性テスト",
      user_data: { workspace_id: "ws-integ", user_id: "u-persist" },
    });

    // Open new store instance pointing to same tables
    const store2 = new DynamoDBStore({
      region: "us-east-1",
      endpoint: ENDPOINT,
      tablePrefix: TABLE_PREFIX,
      ddl_mode: "validate",
      scopeFields: SCOPE_FIELDS,
      vectorBucketName: null,
    });
    await store2.waitUntilReady();

    const fetched = await store2.memory_item_repo.getItem(item.id);
    expect(fetched).not.toBeNull();
    expect(fetched!.summary).toBe("永続性テスト");

    // Clean up
    await store2.memory_item_repo.deleteItem(item.id);
    await store2.close();
  });
});
