#!/usr/bin/env npx tsx
/**
 * Live AWS integration test: DynamoDB + S3 Vectors on real AWS.
 * Uses AWS profile "stelabura-dev", region us-east-1, "test" prefix.
 *
 * Run: AWS_PROFILE=stelabura-dev npx tsx tests/aws_live_integration.ts
 *
 * This script:
 *  1. Creates DynamoDB tables (test_resources, test_memory_items, etc.)
 *  2. Creates S3 Vectors bucket (test-memu-vectors)
 *  3. Runs full CRUD + vector search operations
 *  4. Cleans up all test data (optionally tables/bucket)
 */
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { S3VectorsClient } from "@aws-sdk/client-s3vectors";
import { fromIni } from "@aws-sdk/credential-providers";
import { DescribeTableCommand, DeleteTableCommand, ListTablesCommand } from "@aws-sdk/client-dynamodb";
import {
  GetVectorBucketCommand,
  DeleteVectorBucketCommand,
  ListIndexesCommand,
  DeleteIndexCommand,
} from "@aws-sdk/client-s3vectors";

// Import our modules
import { DynamoDBResourceRepository } from "../src/database/dynamodb/repositories/resource_repo.js";
import { DynamoDBMemoryItemRepository } from "../src/database/dynamodb/repositories/memory_item_repo.js";
import { DynamoDBMemoryCategoryRepository } from "../src/database/dynamodb/repositories/memory_category_repo.js";
import { DynamoDBCategoryItemRepository } from "../src/database/dynamodb/repositories/category_item_repo.js";
import { DynamoDBStore } from "../src/database/dynamodb/dynamodb.js";
import { clearIndexCache } from "../src/database/dynamodb/s3vectors.js";
import type { S3VectorsConfig } from "../src/database/dynamodb/s3vectors.js";

const PROFILE = "stelabura-dev";
const REGION = "ap-northeast-1";
const TABLE_PREFIX = "test_memu";
const VECTOR_BUCKET = process.env.MEMU_TEST_VECTOR_BUCKET || "test-memu-vectors"; // set to null to disable S3 Vectors
const SCOPE_FIELDS = ["workspace_id", "agent_id", "channel_id", "user_id", "memory_purpose"];
const DIMENSION = 8; // Small dimension for testing
const USE_VECTORS = !!VECTOR_BUCKET;

// Simple assertion helpers
let passed = 0;
let failed = 0;
function assert(condition: boolean, msg: string) {
  if (condition) {
    console.log(`  \x1b[32m✓\x1b[0m ${msg}`);
    passed++;
  } else {
    console.error(`  \x1b[31m✗\x1b[0m ${msg}`);
    failed++;
  }
}
function assertEq(actual: unknown, expected: unknown, msg: string) {
  assert(actual === expected, `${msg} (got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)})`);
}

function randomVec(dim: number): number[] {
  return Array.from({ length: dim }, () => Math.random() * 2 - 1);
}

async function main() {
  console.log("\n\x1b[1m=== memU-ts AWS Live Integration Test ===\x1b[0m");
  console.log(`Profile: ${PROFILE}, Region: ${REGION}`);
  console.log(`Table prefix: ${TABLE_PREFIX}, Vector bucket: ${VECTOR_BUCKET ?? '(disabled)'}`);
  console.log(`Dimension: ${DIMENSION}\n`);

  const credentials = fromIni({ profile: PROFILE });

  // ============ Phase 0: Pre-clean any leftover data ============
  console.log("\x1b[1m--- Phase 0: Pre-cleanup ---\x1b[0m");

  // ============ Phase 1: Create DynamoDB tables + S3 Vectors bucket ============
  console.log("\x1b[1m--- Phase 1: DDL (create tables + vector bucket) ---\x1b[0m");

  // We need to pass credentials to DynamoDBStore, but it creates its own clients.
  // So we'll set environment variables to use the profile.
  process.env.AWS_PROFILE = PROFILE;
  process.env.AWS_REGION = REGION;

  // Clear index cache from any prior run
  clearIndexCache();

  const store = new DynamoDBStore({
    region: REGION,
    tablePrefix: TABLE_PREFIX,
    ddl_mode: "create",
    scopeFields: SCOPE_FIELDS,
    vectorBucketName: VECTOR_BUCKET,
    vectorDimension: DIMENSION,
    vectorRegion: REGION,
  } as any);

  await store.waitUntilReady();
  console.log("  Store initialized successfully.");

  // Verify tables exist
  const ddbClient = new DynamoDBClient({ region: REGION, credentials });
  for (const suffix of ["resources", "memory_items", "memory_categories", "category_items"]) {
    const tableName = `${TABLE_PREFIX}_${suffix}`;
    try {
      const desc = await ddbClient.send(new DescribeTableCommand({ TableName: tableName }));
      assert(desc.Table?.TableStatus === "ACTIVE", `Table ${tableName} is ACTIVE`);
      const gsiNames = (desc.Table?.GlobalSecondaryIndexes ?? []).map((g) => g.IndexName);
      assert(gsiNames.includes("gsi_workspace_id"), `  ${tableName} has gsi_workspace_id`);
      if (suffix === "category_items") {
        assert(gsiNames.includes("gsi_item_id"), `  ${tableName} has gsi_item_id`);
      }
    } catch (err) {
      assert(false, `Table ${tableName} exists: ${err}`);
    }
  }

  // Verify vector bucket exists
  const s3vClient = new S3VectorsClient({ region: REGION, credentials });
  if (USE_VECTORS) {
    try {
      const bucket = await s3vClient.send(new GetVectorBucketCommand({ vectorBucketName: VECTOR_BUCKET! }));
      assert(!!bucket.vectorBucket, `Vector bucket ${VECTOR_BUCKET} exists`);
    } catch (err) {
      assert(false, `Vector bucket: ${err}`);
    }
  } else {
    console.log("  S3 Vectors disabled (no MEMU_TEST_VECTOR_BUCKET). DynamoDB-only test.");
  }

  // Pre-clean leftover data from previous runs
  try {
    await store.memory_item_repo.clearItems({ workspace_id: "ws-test" });
    await store.memory_item_repo.clearItems({ workspace_id: "ws-test-other" });
    await store.memory_category_repo.clearCategories({ workspace_id: "ws-test" });
    await store.resource_repo.clearResources({ workspace_id: "ws-test" });
    console.log("  Cleaned leftover data from previous runs.");
  } catch {
    console.log("  No leftover data to clean (or tables are fresh).");
  }

  // ============ Phase 2: MemoryItem CRUD + Vector Search ============
  console.log("\n\x1b[1m--- Phase 2: MemoryItem CRUD + Vector Search ---\x1b[0m");

  const embCoffee = randomVec(DIMENSION);
  const embJazz = randomVec(DIMENSION);
  const embPython = randomVec(DIMENSION);

  const item1 = await store.memory_item_repo.createItem({
    memory_type: "knowledge",
    summary: "ユーザーはコーヒーが好き",
    embedding: embCoffee,
    user_data: { workspace_id: "ws-test", user_id: "u-001", agent_id: "agent-1" },
  });
  assert(!!item1.id, `Created item1: ${item1.id}`);

  const item2 = await store.memory_item_repo.createItem({
    memory_type: "knowledge",
    summary: "ユーザーはジャズ音楽が好き",
    embedding: embJazz,
    user_data: { workspace_id: "ws-test", user_id: "u-001" },
  });
  assert(!!item2.id, `Created item2: ${item2.id}`);

  const item3 = await store.memory_item_repo.createItem({
    memory_type: "skill",
    summary: "Pythonプログラミングが得意",
    embedding: embPython,
    user_data: { workspace_id: "ws-test", user_id: "u-002" },
  });
  assert(!!item3.id, `Created item3: ${item3.id}`);

  // getItem
  const fetched = await store.memory_item_repo.getItem(item1.id);
  assert(fetched !== null, "getItem returns item");
  assertEq(fetched?.summary, "ユーザーはコーヒーが好き", "getItem summary matches");
  assertEq((fetched as any)?.workspace_id, "ws-test", "getItem has workspace_id");

  // listItems scoped
  const allWs = await store.memory_item_repo.listItems({ workspace_id: "ws-test" });
  assertEq(Object.keys(allWs).length, 3, "listItems(ws-test) returns 3 items");

  const u001Only = await store.memory_item_repo.listItems({ workspace_id: "ws-test", user_id: "u-001" });
  assertEq(Object.keys(u001Only).length, 2, "listItems(u-001) returns 2 items");

  // updateItem
  const updated = await store.memory_item_repo.updateItem({
    item_id: item1.id,
    summary: "ユーザーはエチオピア産コーヒーが好き",
    embedding: embCoffee, // keep same embedding
  });
  assertEq(updated.summary, "ユーザーはエチオピア産コーヒーが好き", "updateItem summary");

  // Vector search - query similar to coffee
  if (USE_VECTORS) {
    console.log("\n  Waiting 3s for S3 Vectors index propagation...");
    await new Promise((r) => setTimeout(r, 3000));

    const searchResults = await store.memory_item_repo.vectorSearchItems(
      embCoffee, 3, { workspace_id: "ws-test" }
    );
    console.log(`  Vector search results: ${JSON.stringify(searchResults.map(([id, score]) => ({ id: id.slice(0, 8), score: score.toFixed(3) })))}`);
    assert(searchResults.length > 0, "vectorSearchItems returns results");
    // The coffee embedding should be most similar to itself
    assertEq(searchResults[0][0], item1.id, "Top result is coffee item");

    // Vector search with user_id filter
    const filteredSearch = await store.memory_item_repo.vectorSearchItems(
      embPython, 3, { workspace_id: "ws-test", user_id: "u-002" }
    );
    assert(filteredSearch.length > 0, "Filtered vector search returns results");
    assertEq(filteredSearch[0][0], item3.id, "Filtered top result is Python item (u-002)");
  } else {
    const emptyResults = await store.memory_item_repo.vectorSearchItems(
      embCoffee, 3, { workspace_id: "ws-test" }
    );
    assertEq(emptyResults.length, 0, "vectorSearchItems returns [] without S3 Vectors");
  }

  // ============ Phase 3: MemoryCategory + CategoryItem ============
  console.log("\n\x1b[1m--- Phase 3: MemoryCategory + CategoryItem ---\x1b[0m");

  const embPref = randomVec(DIMENSION);
  const cat1 = await store.memory_category_repo.getOrCreateCategory({
    name: "preferences",
    description: "ユーザーの好みや嗜好",
    embedding: embPref,
    user_data: { workspace_id: "ws-test", user_id: "u-001" },
  });
  assert(!!cat1.id, `Created category: ${cat1.id}`);

  // Idempotent
  const cat1Again = await store.memory_category_repo.getOrCreateCategory({
    name: "preferences",
    description: "ユーザーの好みや嗜好",
    user_data: { workspace_id: "ws-test", user_id: "u-001" },
  });
  assertEq(cat1Again.id, cat1.id, "getOrCreateCategory is idempotent");

  // Update category summary
  await store.memory_category_repo.updateCategory({
    category_id: cat1.id,
    summary: "コーヒーとジャズ音楽",
    embedding: embPref,
  });
  const catFetched = await store.memory_category_repo.getCategory(cat1.id);
  assertEq(catFetched?.summary, "コーヒーとジャズ音楽", "Category summary updated");

  // Vector search categories
  if (USE_VECTORS) {
    console.log("  Waiting 2s for category vector propagation...");
    await new Promise((r) => setTimeout(r, 2000));

    const catSearch = await store.memory_category_repo.vectorSearchCategories(
      embPref, 3, { workspace_id: "ws-test" }
    );
    assert(catSearch.length > 0, "vectorSearchCategories returns results");
  }

  // Link items to category
  const rel = await store.category_item_repo.linkItemCategory(
    item1.id, cat1.id,
    { workspace_id: "ws-test", user_id: "u-001" }
  );
  assert(!!rel.id, "linkItemCategory created relation");

  await store.category_item_repo.linkItemCategory(
    item2.id, cat1.id,
    { workspace_id: "ws-test", user_id: "u-001" }
  );

  const rels = await store.category_item_repo.getItemCategories(item1.id);
  assertEq(rels.length, 1, "getItemCategories returns 1 relation");
  assertEq(rels[0].category_id, cat1.id, "Relation points to correct category");

  // ============ Phase 4: Resource CRUD ============
  console.log("\n\x1b[1m--- Phase 4: Resource CRUD ---\x1b[0m");

  const embRes = randomVec(DIMENSION);
  const res1 = await store.resource_repo.createResource({
    url: "file:///tmp/test.txt",
    modality: "text",
    local_path: "/tmp/test.txt",
    caption: "テスト文書",
    embedding: embRes,
    user_data: { workspace_id: "ws-test", user_id: "u-001" },
  });
  assert(!!res1.id, `Created resource: ${res1.id}`);

  const resFetched = await store.resource_repo.getResource(res1.id);
  assertEq(resFetched?.caption, "テスト文書", "getResource caption");

  const resList = await store.resource_repo.listResources({ workspace_id: "ws-test" });
  assertEq(Object.keys(resList).length, 1, "listResources returns 1");

  // ============ Phase 5: Scope isolation ============
  console.log("\n\x1b[1m--- Phase 5: Scope isolation ---\x1b[0m");

  await store.memory_item_repo.createItem({
    memory_type: "knowledge",
    summary: "別ワークスペースのデータ",
    embedding: randomVec(DIMENSION),
    user_data: { workspace_id: "ws-test-other", user_id: "u-001" },
  });

  const wsTest = await store.memory_item_repo.listItems({ workspace_id: "ws-test" });
  const wsOther = await store.memory_item_repo.listItems({ workspace_id: "ws-test-other" });
  assertEq(Object.keys(wsTest).length, 3, "ws-test still has 3 items");
  assertEq(Object.keys(wsOther).length, 1, "ws-test-other has 1 item");

  // ============ Phase 6: Cleanup ============
  console.log("\n\x1b[1m--- Phase 6: Cleanup ---\x1b[0m");

  // Clean data
  await store.category_item_repo.unlinkItemCategory(item1.id, cat1.id);
  await store.category_item_repo.unlinkItemCategory(item2.id, cat1.id);
  await store.memory_item_repo.clearItems({ workspace_id: "ws-test" });
  await store.memory_item_repo.clearItems({ workspace_id: "ws-test-other" });
  await store.memory_category_repo.clearCategories({ workspace_id: "ws-test" });
  await store.resource_repo.clearResources({ workspace_id: "ws-test" });

  const remaining = await store.memory_item_repo.listItems({ workspace_id: "ws-test" });
  assertEq(Object.keys(remaining).length, 0, "All items cleaned up");
  console.log("  Data cleaned.");

  // Infrastructure cleanup (tables, indexes, bucket) — controlled by env var
  const TEARDOWN = process.env.MEMU_TEST_TEARDOWN === "1";
  if (TEARDOWN) {
    // Delete vector indexes + bucket
    if (USE_VECTORS) {
      try {
        const indexes = await s3vClient.send(
          new ListIndexesCommand({ vectorBucketName: VECTOR_BUCKET! })
        );
        for (const idx of indexes.indexes ?? []) {
          console.log(`  Deleting vector index: ${idx.indexName}`);
          await s3vClient.send(
            new DeleteIndexCommand({
              vectorBucketName: VECTOR_BUCKET!,
              indexName: idx.indexName!
            })
          );
        }
      } catch (err) {
        console.log(`  Index cleanup: ${err}`);
      }

      try {
        await s3vClient.send(new DeleteVectorBucketCommand({ vectorBucketName: VECTOR_BUCKET! }));
        console.log(`  Deleted vector bucket: ${VECTOR_BUCKET}`);
      } catch (err) {
        console.log(`  Bucket cleanup: ${err}`);
      }
    }

    // Delete DynamoDB tables
    for (const suffix of ["resources", "memory_items", "memory_categories", "category_items"]) {
      const tableName = `${TABLE_PREFIX}_${suffix}`;
      try {
        await ddbClient.send(new DeleteTableCommand({ TableName: tableName }));
        console.log(`  Deleted table: ${tableName}`);
      } catch (err) {
        console.log(`  Table cleanup ${tableName}: ${err}`);
      }
    }
  } else {
    console.log("  Infrastructure retained (tables + bucket). Set MEMU_TEST_TEARDOWN=1 to delete.");
  }

  await store.close();
  ddbClient.destroy();
  s3vClient.destroy();

  // ============ Summary ============
  console.log(`\n\x1b[1m=== Results: ${passed} passed, ${failed} failed ===\x1b[0m`);
  if (failed > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
