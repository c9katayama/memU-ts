import { describe, it, expect, vi, beforeEach } from "vitest";
import { DynamoDBResourceRepository } from "../src/database/dynamodb/repositories/resource_repo.js";
import { DynamoDBMemoryItemRepository } from "../src/database/dynamodb/repositories/memory_item_repo.js";
import { DynamoDBMemoryCategoryRepository } from "../src/database/dynamodb/repositories/memory_category_repo.js";
import { DynamoDBCategoryItemRepository } from "../src/database/dynamodb/repositories/category_item_repo.js";
import * as s3vectors from "../src/database/dynamodb/s3vectors.js";
import type { S3VectorsConfig } from "../src/database/dynamodb/s3vectors.js";
import type { DynamoDBDocumentClient, NativeAttributeValue } from "@aws-sdk/lib-dynamodb";

// ---------- Mock DynamoDB Document Client ----------

type DDBItem = Record<string, NativeAttributeValue>;

const createMockDocClient = (): { client: DynamoDBDocumentClient; tables: Record<string, DDBItem[]> } => {
  const tables: Record<string, DDBItem[]> = {};

  const getTable = (name: string): DDBItem[] => {
    if (!tables[name]) tables[name] = [];
    return tables[name];
  };

  const client = {
    send: vi.fn(async (command: any) => {
      const name = command.constructor?.name ?? "";
      const input = command.input;

      if (name === "ScanCommand") {
        return { Items: [...getTable(input.TableName)], LastEvaluatedKey: undefined };
      }
      if (name === "PutCommand") {
        const table = getTable(input.TableName);
        const idx = table.findIndex((i: DDBItem) => i.id === input.Item.id);
        if (idx >= 0) table[idx] = input.Item;
        else table.push(input.Item);
        return {};
      }
      if (name === "DeleteCommand") {
        const table = getTable(input.TableName);
        const idx = table.findIndex((i: DDBItem) => i.id === input.Key.id);
        if (idx >= 0) table.splice(idx, 1);
        return {};
      }
      if (name === "GetCommand") {
        const table = getTable(input.TableName);
        const item = table.find((i: DDBItem) => i.id === input.Key.id);
        return { Item: item ?? null };
      }
      if (name === "BatchGetCommand") {
        const tableEntries = Object.entries(input.RequestItems) as [string, any][];
        const responses: Record<string, DDBItem[]> = {};
        for (const [tbl, { Keys }] of tableEntries) {
          const table = getTable(tbl);
          responses[tbl] = Keys.map((k: any) => table.find((i: DDBItem) => i.id === k.id)).filter(Boolean);
        }
        return { Responses: responses };
      }
      if (name === "QueryCommand") {
        const table = getTable(input.TableName);
        // Extract partition key name and value
        const pkAlias = Object.keys(input.ExpressionAttributeNames).find((k) => k === "#pk") ?? Object.keys(input.ExpressionAttributeNames)[0];
        const pkName = input.ExpressionAttributeNames[pkAlias];
        const pkValueAlias = pkAlias === "#pk" ? ":pkval" : ":v";
        const pkValue = input.ExpressionAttributeValues[pkValueAlias];
        let items = table.filter((i: DDBItem) => i[pkName] === pkValue);
        // Apply FilterExpression (simple: parse "#fN = :fN" patterns)
        if (input.FilterExpression) {
          const filterParts = (input.FilterExpression as string).split(" AND ");
          for (const part of filterParts) {
            const match = part.trim().match(/^(#\w+)\s*=\s*(:\w+)$/);
            if (match) {
              const fieldName = input.ExpressionAttributeNames[match[1]];
              const fieldValue = input.ExpressionAttributeValues[match[2]];
              items = items.filter((i: DDBItem) => i[fieldName] === fieldValue);
            }
          }
        }
        return { Items: items, LastEvaluatedKey: undefined };
      }
      return {};
    })
  } as unknown as DynamoDBDocumentClient;

  return { client, tables };
};

// ---------- Mock S3 Vectors ----------

interface MockVector {
  key: string;
  embedding: number[];
  metadata?: Record<string, unknown>;
}

const createMockVectorsConfig = (): {
  config: S3VectorsConfig;
  vectors: Record<string, MockVector[]>;
} => {
  const vectors: Record<string, MockVector[]> = {};

  const getIndex = (indexName: string): MockVector[] => {
    if (!vectors[indexName]) vectors[indexName] = [];
    return vectors[indexName];
  };

  // Mock the s3vectors module functions
  vi.spyOn(s3vectors, "putVector").mockImplementation(
    async (_config, indexName, key, embedding, metadata) => {
      const index = getIndex(indexName);
      const existing = index.findIndex((v) => v.key === key);
      const entry: MockVector = { key, embedding, metadata };
      if (existing >= 0) index[existing] = entry;
      else index.push(entry);
    }
  );

  vi.spyOn(s3vectors, "deleteVectors").mockImplementation(
    async (_config, indexName, keys) => {
      const index = getIndex(indexName);
      for (const key of keys) {
        const idx = index.findIndex((v) => v.key === key);
        if (idx >= 0) index.splice(idx, 1);
      }
    }
  );

  vi.spyOn(s3vectors, "queryVectors").mockImplementation(
    async (_config, indexName, queryVec, topK, where) => {
      const index = getIndex(indexName);
      // Brute-force cosine for mock
      const cosine = (a: number[], b: number[]): number => {
        let dot = 0, normA = 0, normB = 0;
        for (let i = 0; i < a.length; i++) {
          dot += a[i] * b[i];
          normA += a[i] * a[i];
          normB += b[i] * b[i];
        }
        return dot / (Math.sqrt(normA) * Math.sqrt(normB) + 1e-9);
      };

      let filtered = index;
      if (where && Object.keys(where).length > 0) {
        filtered = index.filter((v) => {
          if (!v.metadata) return false;
          for (const [key, val] of Object.entries(where)) {
            if (val === undefined || val === null) continue;
            if (v.metadata![key] !== val) return false;
          }
          return true;
        });
      }

      const scored = filtered.map((v) => ({
        key: v.key,
        score: cosine(queryVec, v.embedding)
      }));
      scored.sort((a, b) => b.score - a.score);
      return scored.slice(0, topK).map((s) => [s.key, s.score] as [string, number]);
    }
  );

  const config: S3VectorsConfig = {
    client: {} as any,
    vectorBucketName: "test-bucket",
    dimension: 3
  };

  return { config, vectors };
};

// ---------- Tests ----------

describe("DynamoDB Resource Repository", () => {
  let docClient: DynamoDBDocumentClient;
  let vectorsMock: ReturnType<typeof createMockVectorsConfig>;
  let repo: DynamoDBResourceRepository;

  beforeEach(() => {
    vi.restoreAllMocks();
    const mock = createMockDocClient();
    docClient = mock.client;
    vectorsMock = createMockVectorsConfig();
    repo = new DynamoDBResourceRepository(
      docClient, "test_resources", ["workspace_id", "user_id"], vectorsMock.config
    );
  });

  it("createResource stores in DynamoDB and S3 Vectors", async () => {
    const res = await repo.createResource({
      url: "file:///test.txt",
      modality: "text",
      local_path: "/tmp/test.txt",
      embedding: [0.1, 0.2, 0.3],
      user_data: { workspace_id: "ws-1", user_id: "u-1" }
    });

    expect(res.id).toBeDefined();
    expect(res.url).toBe("file:///test.txt");
    const fetched = await repo.getResource(res.id); expect(fetched).toBeDefined();

    // DynamoDB put was called
    expect(docClient.send).toHaveBeenCalled();

    // S3 Vectors putVector was called with workspace-partitioned index suffix
    expect(s3vectors.putVector).toHaveBeenCalledWith(
      vectorsMock.config,
      "ws-1--resources",
      res.id,
      [0.1, 0.2, 0.3],
      { user_id: "u-1" }  // workspace_id excluded from metadata (partitioned by index)
    );
  });

  it("getResource returns from cache", async () => {
    const res = await repo.createResource({
      url: "file:///test.txt",
      modality: "text",
      local_path: "/tmp/test.txt"
    });
    expect(await repo.getResource(res.id)).toEqual(res);
    expect(await repo.getResource("nonexistent")).toBeNull();
  });

  it("listResources filters by where", async () => {
    await repo.createResource({
      url: "a.txt", modality: "text", local_path: "/a",
      user_data: { workspace_id: "ws-1", user_id: "u-1" }
    });
    await repo.createResource({
      url: "b.txt", modality: "text", local_path: "/b",
      user_data: { workspace_id: "ws-2", user_id: "u-2" }
    });

    const all = await repo.listResources();
    expect(Object.keys(all)).toHaveLength(2);

    const filtered = await repo.listResources({ workspace_id: "ws-1" });
    expect(Object.keys(filtered)).toHaveLength(1);
    expect(Object.values(filtered)[0].url).toBe("a.txt");
  });

  it("updateResource updates cache and DynamoDB", async () => {
    const res = await repo.createResource({
      url: "old.txt", modality: "text", local_path: "/old"
    });
    const updated = await repo.updateResource({
      resource_id: res.id,
      url: "new.txt",
      embedding: [0.4, 0.5, 0.6]
    });
    expect(updated.url).toBe("new.txt");
    const fetchedUpdated = await repo.getResource(res.id); expect(fetchedUpdated!.url).toBe("new.txt");
  });

  it("deleteResource removes from cache and DynamoDB", async () => {
    const res = await repo.createResource({
      url: "del.txt", modality: "text", local_path: "/del",
      embedding: [0.1, 0.2, 0.3],
      user_data: { workspace_id: "ws-del" }
    });
    await repo.deleteResource(res.id);
    const fetchedDeleted = await repo.getResource(res.id); expect(fetchedDeleted).toBeNull();
    expect(s3vectors.deleteVectors).toHaveBeenCalledWith(
      vectorsMock.config, "ws-del--resources", [res.id]
    );
  });

  it("vectorSearchResources delegates to S3 Vectors queryVectors", async () => {
    await repo.createResource({
      url: "a.txt", modality: "text", local_path: "/a",
      embedding: [1, 0, 0],
      user_data: { workspace_id: "ws-1" }
    });
    await repo.createResource({
      url: "b.txt", modality: "text", local_path: "/b",
      embedding: [0, 1, 0],
      user_data: { workspace_id: "ws-1" }
    });

    const results = await repo.vectorSearchResources([1, 0, 0], 1, { workspace_id: "ws-1" });
    expect(results).toHaveLength(1);
    expect(results[0][1]).toBeGreaterThan(0.9); // high cosine similarity
  });

  it("clearResources removes matching items", async () => {
    const r1 = await repo.createResource({
      url: "a.txt", modality: "text", local_path: "/a",
      embedding: [1, 0, 0],
      user_data: { workspace_id: "ws-1" }
    });
    await repo.createResource({
      url: "b.txt", modality: "text", local_path: "/b",
      user_data: { workspace_id: "ws-2" }
    });
    const deleted = await repo.clearResources({ workspace_id: "ws-1" });
    expect(Object.keys(deleted)).toHaveLength(1);
    expect(deleted[r1.id]).toBeDefined();
    // ws-2 resource should still exist
    const remaining = await repo.listResources({ workspace_id: "ws-2" });
    expect(Object.keys(remaining)).toHaveLength(1);
  });
});

describe("DynamoDB Memory Item Repository", () => {
  let docClient: DynamoDBDocumentClient;
  let vectorsMock: ReturnType<typeof createMockVectorsConfig>;
  let repo: DynamoDBMemoryItemRepository;

  beforeEach(() => {
    vi.restoreAllMocks();
    const mock = createMockDocClient();
    docClient = mock.client;
    vectorsMock = createMockVectorsConfig();
    repo = new DynamoDBMemoryItemRepository(
      docClient, "test_memory_items", ["workspace_id"], vectorsMock.config
    );
  });

  it("CRUD operations work correctly", async () => {
    const item = await repo.createItem({
      memory_type: "profile",
      summary: "User likes coffee",
      embedding: [0.1, 0.2, 0.3],
      user_data: { workspace_id: "ws-1" }
    });
    expect(item.summary).toBe("User likes coffee");
    const fetchedItem = await repo.getItem(item.id); expect(fetchedItem).toBeDefined();

    const updated = await repo.updateItem({
      item_id: item.id,
      summary: "User likes dark roast coffee"
    });
    expect(updated.summary).toBe("User likes dark roast coffee");

    expect((await repo.getItem(item.id))?.summary).toBe("User likes dark roast coffee");

    await repo.deleteItem(item.id);
    expect(await repo.getItem(item.id)).toBeNull();
  });

  it("listItems filters by scope", async () => {
    await repo.createItem({
      memory_type: "profile", summary: "A",
      user_data: { workspace_id: "ws-1" }
    });
    await repo.createItem({
      memory_type: "profile", summary: "B",
      user_data: { workspace_id: "ws-2" }
    });

    const ws1 = await repo.listItems({ workspace_id: "ws-1" });
    expect(Object.keys(ws1)).toHaveLength(1);
    expect(Object.values(ws1)[0].summary).toBe("A");
  });

  it("vectorSearchItems delegates to S3 Vectors", async () => {
    await repo.createItem({
      memory_type: "knowledge",
      summary: "item1",
      embedding: [1, 0, 0],
      user_data: { workspace_id: "ws-1" }
    });
    await repo.createItem({
      memory_type: "knowledge",
      summary: "item2",
      embedding: [0, 1, 0],
      user_data: { workspace_id: "ws-1" }
    });

    const results = await repo.vectorSearchItems([1, 0, 0], 5, { workspace_id: "ws-1" });
    expect(results.length).toBeGreaterThanOrEqual(1);
    expect(results[0][1]).toBeGreaterThan(0.9);
  });

  it("clearItems deletes vectors too", async () => {
    await repo.createItem({
      memory_type: "profile", summary: "temp",
      embedding: [0.1, 0.2, 0.3],
      user_data: { workspace_id: "ws-1" }
    });
    await repo.clearItems({ workspace_id: "ws-1" });
    const remaining = await repo.listItems({ workspace_id: "ws-1" });
    expect(Object.keys(remaining)).toHaveLength(0);
    expect(s3vectors.deleteVectors).toHaveBeenCalled();
  });
});

describe("DynamoDB Memory Category Repository", () => {
  let docClient: DynamoDBDocumentClient;
  let vectorsMock: ReturnType<typeof createMockVectorsConfig>;
  let repo: DynamoDBMemoryCategoryRepository;

  beforeEach(() => {
    vi.restoreAllMocks();
    const mock = createMockDocClient();
    docClient = mock.client;
    vectorsMock = createMockVectorsConfig();
    repo = new DynamoDBMemoryCategoryRepository(
      docClient, "test_memory_categories", ["workspace_id"], vectorsMock.config
    );
  });

  it("getOrCreateCategory creates new and returns existing", async () => {
    const cat1 = await repo.getOrCreateCategory({
      name: "preferences",
      description: "User preferences",
      embedding: [0.5, 0.5, 0.5],
      user_data: { workspace_id: "ws-1" }
    });
    expect(cat1.name).toBe("preferences");

    const cat2 = await repo.getOrCreateCategory({
      name: "preferences",
      description: "User preferences",
      user_data: { workspace_id: "ws-1" }
    });
    expect(cat2.id).toBe(cat1.id); // same category returned
  });

  it("getOrCreateCategory isolates by scope", async () => {
    const cat1 = await repo.getOrCreateCategory({
      name: "preferences", description: "desc",
      user_data: { workspace_id: "ws-1" }
    });
    const cat2 = await repo.getOrCreateCategory({
      name: "preferences", description: "desc",
      user_data: { workspace_id: "ws-2" }
    });
    expect(cat1.id).not.toBe(cat2.id);
  });

  it("updateCategory persists changes", async () => {
    const cat = await repo.getOrCreateCategory({
      name: "test", description: "initial",
      user_data: { workspace_id: "ws-1" }
    });
    const updated = await repo.updateCategory({
      category_id: cat.id,
      description: "updated",
      embedding: [0.9, 0.8, 0.7]
    });
    expect(updated.description).toBe("updated");
  });

  it("vectorSearchCategories delegates to S3 Vectors", async () => {
    await repo.getOrCreateCategory({
      name: "cat1", description: "d1",
      embedding: [1, 0, 0],
      user_data: { workspace_id: "ws-1" }
    });
    await repo.getOrCreateCategory({
      name: "cat2", description: "d2",
      embedding: [0, 1, 0],
      user_data: { workspace_id: "ws-1" }
    });

    const results = await repo.vectorSearchCategories([1, 0, 0], 5, { workspace_id: "ws-1" });
    expect(results.length).toBeGreaterThanOrEqual(1);
  });
});

describe("DynamoDB CategoryItem Repository", () => {
  let docClient: DynamoDBDocumentClient;
  let repo: DynamoDBCategoryItemRepository;

  beforeEach(() => {
    vi.restoreAllMocks();
    const mock = createMockDocClient();
    docClient = mock.client;
    repo = new DynamoDBCategoryItemRepository(
      docClient, "test_category_items", ["workspace_id"]
    );
  });

  it("linkItemCategory creates and deduplicates", async () => {
    const rel = await repo.linkItemCategory("item-1", "cat-1", { workspace_id: "ws-1" });
    expect(rel.item_id).toBe("item-1");
    expect(rel.category_id).toBe("cat-1");

    const rel2 = await repo.linkItemCategory("item-1", "cat-1", { workspace_id: "ws-1" });
    expect(rel2.id).toBe(rel.id); // returns existing

    const allRels = await repo.getItemCategories("item-1");
    expect(allRels).toHaveLength(1);
  });

  it("unlinkItemCategory removes the relation", async () => {
    await repo.linkItemCategory("item-1", "cat-1");
    await repo.linkItemCategory("item-1", "cat-2");
    const before = await repo.getItemCategories("item-1");
    expect(before).toHaveLength(2);

    await repo.unlinkItemCategory("item-1", "cat-1");
    const after = await repo.getItemCategories("item-1");
    expect(after).toHaveLength(1);
    expect(after[0].category_id).toBe("cat-2");
  });

  it("getItemCategories returns only matching", async () => {
    await repo.linkItemCategory("item-1", "cat-1");
    await repo.linkItemCategory("item-1", "cat-2");
    await repo.linkItemCategory("item-2", "cat-1");

    const cats = await repo.getItemCategories("item-1");
    expect(cats).toHaveLength(2);
  });

  it("listRelations filters by where", async () => {
    await repo.linkItemCategory("item-1", "cat-1", { workspace_id: "ws-1" });
    await repo.linkItemCategory("item-2", "cat-1", { workspace_id: "ws-2" });

    const ws1 = await repo.listRelations({ workspace_id: "ws-1" });
    expect(ws1).toHaveLength(1);
  });
});

describe("DynamoDB loadExisting", () => {
  it("loads items from DynamoDB scan into cache", async () => {
    const { client, tables } = createMockDocClient();
    tables["test_memory_items"] = [
      {
        id: "item-1",
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        memory_type: "profile",
        summary: "loaded from DynamoDB",
        workspace_id: "ws-1"
      }
    ];

    const repo = new DynamoDBMemoryItemRepository(
      client, "test_memory_items", ["workspace_id"], null
    );

    // loadExisting is a no-op in cacheless DynamoDB provider
    await repo.loadExisting();

    // items getter returns empty (no cache)
    expect(Object.keys(repo.items)).toHaveLength(0);

    // But getItem queries DynamoDB directly
    const item = await repo.getItem("item-1");
    expect(item).not.toBeNull();
    expect(item!.summary).toBe("loaded from DynamoDB");
    expect((item as Record<string, unknown>).workspace_id).toBe("ws-1");
  });
});

describe("Workspace-partitioned S3 Vectors indexes", () => {
  let docClient: DynamoDBDocumentClient;
  let vectorsMock: ReturnType<typeof createMockVectorsConfig>;

  beforeEach(() => {
    vi.restoreAllMocks();
    const mock = createMockDocClient();
    docClient = mock.client;
    vectorsMock = createMockVectorsConfig();
  });

  it("items in different workspaces are stored in separate vector indexes", async () => {
    const repo = new DynamoDBMemoryItemRepository(
      docClient, "test_memory_items", ["workspace_id", "agent_id"], vectorsMock.config
    );

    await repo.createItem({
      memory_type: "knowledge", summary: "fact-A",
      embedding: [1, 0, 0],
      user_data: { workspace_id: "ws-alpha", agent_id: "a1" }
    });
    await repo.createItem({
      memory_type: "knowledge", summary: "fact-B",
      embedding: [0, 1, 0],
      user_data: { workspace_id: "ws-beta", agent_id: "a2" }
    });

    // putVector called with workspace-partitioned suffixes
    expect(s3vectors.putVector).toHaveBeenCalledTimes(2);
    const call1Args = (s3vectors.putVector as ReturnType<typeof vi.fn>).mock.calls[0];
    const call2Args = (s3vectors.putVector as ReturnType<typeof vi.fn>).mock.calls[1];
    expect(call1Args[1]).toBe("ws-alpha--memory-items");
    expect(call2Args[1]).toBe("ws-beta--memory-items");

    // metadata should NOT contain workspace_id (it's partitioned by index)
    expect(call1Args[4]).toEqual({ agent_id: "a1" });
    expect(call2Args[4]).toEqual({ agent_id: "a2" });
  });

  it("vectorSearchItems routes to correct workspace index and strips workspace_id from filter", async () => {
    const repo = new DynamoDBMemoryItemRepository(
      docClient, "test_memory_items", ["workspace_id", "agent_id"], vectorsMock.config
    );

    await repo.createItem({
      memory_type: "knowledge", summary: "ws-alpha item",
      embedding: [1, 0, 0],
      user_data: { workspace_id: "ws-alpha", agent_id: "a1" }
    });
    await repo.createItem({
      memory_type: "knowledge", summary: "ws-beta item",
      embedding: [1, 0, 0],
      user_data: { workspace_id: "ws-beta", agent_id: "a2" }
    });

    // Search within ws-alpha
    const results = await repo.vectorSearchItems(
      [1, 0, 0], 5,
      { workspace_id: "ws-alpha", agent_id: "a1" }
    );

    // queryVectors called with partitioned index and workspace_id stripped from where
    expect(s3vectors.queryVectors).toHaveBeenCalledWith(
      vectorsMock.config,
      "ws-alpha--memory-items",
      [1, 0, 0],
      5,
      { agent_id: "a1" }  // workspace_id stripped
    );
    expect(results.length).toBe(1);
    expect(results[0][1]).toBeGreaterThan(0.9);
  });

  it("items without workspace_id use _default partition", async () => {
    const repo = new DynamoDBMemoryItemRepository(
      docClient, "test_memory_items", ["workspace_id"], vectorsMock.config
    );

    await repo.createItem({
      memory_type: "knowledge", summary: "orphan",
      embedding: [1, 0, 0]
    });

    const callArgs = (s3vectors.putVector as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(callArgs[1]).toBe("default--memory-items");
  });

  it("clearItems targets correct workspace index for vector deletion", async () => {
    const repo = new DynamoDBMemoryItemRepository(
      docClient, "test_memory_items", ["workspace_id"], vectorsMock.config
    );

    await repo.createItem({
      memory_type: "knowledge", summary: "to-clear",
      embedding: [1, 0, 0],
      user_data: { workspace_id: "ws-clear" }
    });

    await repo.clearItems({ workspace_id: "ws-clear" });

    expect(s3vectors.deleteVectors).toHaveBeenCalledWith(
      vectorsMock.config,
      "ws-clear--memory-items",
      expect.any(Array)
    );
  });

  it("deleteItem uses workspace_id from the existing record", async () => {
    const repo = new DynamoDBMemoryItemRepository(
      docClient, "test_memory_items", ["workspace_id"], vectorsMock.config
    );

    const item = await repo.createItem({
      memory_type: "knowledge", summary: "delete-me",
      embedding: [1, 0, 0],
      user_data: { workspace_id: "ws-del" }
    });

    await repo.deleteItem(item.id);

    expect(s3vectors.deleteVectors).toHaveBeenCalledWith(
      vectorsMock.config,
      "ws-del--memory-items",
      [item.id]
    );
  });

  it("resource and category repos also use workspace partitioning", async () => {
    const resRepo = new DynamoDBResourceRepository(
      docClient, "test_resources", ["workspace_id", "user_id"], vectorsMock.config
    );
    const catRepo = new DynamoDBMemoryCategoryRepository(
      docClient, "test_memory_categories", ["workspace_id"], vectorsMock.config
    );

    await resRepo.createResource({
      url: "f.txt", modality: "text", local_path: "/f",
      embedding: [1, 0, 0],
      user_data: { workspace_id: "ws-r", user_id: "u1" }
    });
    await catRepo.getOrCreateCategory({
      name: "cat1", description: "d",
      embedding: [0, 1, 0],
      user_data: { workspace_id: "ws-c" }
    });

    const resCalls = (s3vectors.putVector as ReturnType<typeof vi.fn>).mock.calls;
    expect(resCalls[0][1]).toBe("ws-r--resources");
    expect(resCalls[0][4]).toEqual({ user_id: "u1" }); // workspace_id excluded
    expect(resCalls[1][1]).toBe("ws-c--memory-categories");
    expect(resCalls[1][4]).toEqual({}); // only workspace_id was scope field, excluded
  });
});

describe("vectorSearch → getItem pattern (no listItems needed)", () => {
  let docClient: DynamoDBDocumentClient;
  let vectorsMock: ReturnType<typeof createMockVectorsConfig>;

  beforeEach(() => {
    vi.restoreAllMocks();
    const mock = createMockDocClient();
    docClient = mock.client;
    vectorsMock = createMockVectorsConfig();
  });

  it("vectorSearch returns ids, then getItem fetches individual records", async () => {
    const repo = new DynamoDBMemoryItemRepository(
      docClient, "test_memory_items", ["workspace_id"], vectorsMock.config
    );

    // Create multiple items
    const item1 = await repo.createItem({
      memory_type: "knowledge", summary: "item-A",
      embedding: [1, 0, 0],
      user_data: { workspace_id: "ws-1" }
    });
    const item2 = await repo.createItem({
      memory_type: "knowledge", summary: "item-B",
      embedding: [0, 1, 0],
      user_data: { workspace_id: "ws-1" }
    });
    await repo.createItem({
      memory_type: "knowledge", summary: "item-C",
      embedding: [0, 0, 1],
      user_data: { workspace_id: "ws-1" }
    });

    // vectorSearch returns topK=2 hits
    const hits = await repo.vectorSearchItems([1, 0, 0], 2, { workspace_id: "ws-1" });
    expect(hits).toHaveLength(2);

    // Fetch only the hit items by id (simulating _fetchItemsByHits)
    const pool: Record<string, any> = {};
    for (const [id] of hits) {
      const item = await repo.getItem(id);
      if (item) pool[id] = item;
    }

    // Pool contains exactly 2 items, not all 3
    expect(Object.keys(pool)).toHaveLength(2);
    // The closest match should be item1 (embedding [1,0,0])
    expect(pool[item1.id]?.summary).toBe("item-A");
  });

  it("getItem returns null for non-existent id", async () => {
    const repo = new DynamoDBMemoryItemRepository(
      docClient, "test_memory_items", ["workspace_id"], null
    );
    const result = await repo.getItem("nonexistent-id");
    expect(result).toBeNull();
  });

  it("category getCategory fetches individual records after search", async () => {
    const catRepo = new DynamoDBMemoryCategoryRepository(
      docClient, "test_categories", ["workspace_id"], vectorsMock.config
    );

    const cat1 = await catRepo.getOrCreateCategory({
      name: "prefs", description: "User preferences",
      embedding: [1, 0, 0],
      user_data: { workspace_id: "ws-1" }
    });
    await catRepo.getOrCreateCategory({
      name: "work", description: "Work info",
      embedding: [0, 1, 0],
      user_data: { workspace_id: "ws-1" }
    });

    // Search returns top 1
    const hits = await catRepo.vectorSearchCategories([1, 0, 0], 1, { workspace_id: "ws-1" });
    expect(hits).toHaveLength(1);

    // Fetch only the hit category
    const cat = await catRepo.getCategory(hits[0][0]);
    expect(cat).not.toBeNull();
    expect(cat!.name).toBe("prefs");
  });
});

describe("S3 Vectors helpers", () => {
  it("buildFilter converts where to S3 Vectors filter format", () => {
    const { buildFilter } = s3vectors;
    expect(buildFilter(undefined)).toBeUndefined();
    expect(buildFilter({})).toBeUndefined();

    expect(buildFilter({ workspace_id: "ws-1" })).toEqual({
      workspace_id: { $eq: "ws-1" }
    });

    expect(buildFilter({ workspace_id: "ws-1", user_id: "u-1" })).toEqual({
      $and: [
        { workspace_id: { $eq: "ws-1" } },
        { user_id: { $eq: "u-1" } }
      ]
    });

    expect(buildFilter({ status__in: ["active", "pending"] })).toEqual({
      status: { $in: ["active", "pending"] }
    });
  });

  it("buildWorkspaceIndexName creates workspace-partitioned names", () => {
    const { buildWorkspaceIndexName } = s3vectors;
    expect(buildWorkspaceIndexName("memory_items", "ws-1")).toBe("ws-1--memory-items");
    expect(buildWorkspaceIndexName("resources", "ws-prod")).toBe("ws-prod--resources");
    expect(buildWorkspaceIndexName("memory_items", undefined)).toBe("default--memory-items");
    expect(buildWorkspaceIndexName("memory_items")).toBe("default--memory-items");
  });

  it("buildVectorMetadata excludes workspace_id", () => {
    const { buildVectorMetadata } = s3vectors;
    const fields = ["workspace_id", "agent_id", "user_id"];
    const record = { workspace_id: "ws-1", agent_id: "a1", user_id: "u1" };
    expect(buildVectorMetadata(fields, record)).toEqual({ agent_id: "a1", user_id: "u1" });

    // null values are excluded
    expect(buildVectorMetadata(fields, { workspace_id: "ws-1", agent_id: null as any })).toEqual({});
  });

  it("buildVectorWhere strips workspace_id from where clause", () => {
    const { buildVectorWhere } = s3vectors;
    expect(buildVectorWhere(undefined)).toBeUndefined();
    expect(buildVectorWhere({ workspace_id: "ws-1" })).toBeUndefined();
    expect(buildVectorWhere({ workspace_id: "ws-1", agent_id: "a1" })).toEqual({ agent_id: "a1" });
    expect(buildVectorWhere({ agent_id: "a1", user_id: "u1" })).toEqual({ agent_id: "a1", user_id: "u1" });
  });

  it("extractWorkspaceId extracts string workspace_id", () => {
    const { extractWorkspaceId } = s3vectors;
    expect(extractWorkspaceId(undefined)).toBeUndefined();
    expect(extractWorkspaceId({})).toBeUndefined();
    expect(extractWorkspaceId({ workspace_id: "ws-1" })).toBe("ws-1");
    expect(extractWorkspaceId({ workspace_id: 123 as any })).toBeUndefined();
  });
});

describe("buildDatabase factory for dynamodb", () => {
  it("resolves dynamodb provider", async () => {
    // Mock the DynamoDBStore to avoid real AWS calls
    const waitUntilReadyMock = vi.fn();
    vi.doMock("../src/database/dynamodb/dynamodb.js", () => {
      class MockDynamoDBStore {
        ready = false;
        constructor() {}
        async waitUntilReady(): Promise<void> {
          await waitUntilReadyMock();
          this.ready = true;
        }
      }
      return { DynamoDBStore: MockDynamoDBStore };
    });

    waitUntilReadyMock.mockResolvedValueOnce(undefined);

    const { buildDatabase } = await import("../src/database/factory.js");
    const db = await buildDatabase(
      {
        metadata_store: {
          provider: "dynamodb",
          ddl_mode: "create",
          region: "us-east-1",
          table_prefix: "test"
        },
        vector_index: {
          provider: "s3vectors",
          vector_bucket_name: "test-bucket",

          dimension: 1536
        }
      },
      {
        fields: ["workspace_id"],
        parse(input?: Record<string, unknown> | null): Record<string, unknown> {
          return input ? { ...input } : {};
        }
      }
    );

    expect(waitUntilReadyMock).toHaveBeenCalledTimes(1);
    expect((db as any).ready).toBe(true);
  });
});
