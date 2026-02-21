#!/usr/bin/env npx tsx
/**
 * AWS live demo: insert data, show DynamoDB records, run vector search, display results.
 */
import { DynamoDBStore } from "../src/database/dynamodb/dynamodb.js";
import { clearIndexCache } from "../src/database/dynamodb/s3vectors.js";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, ScanCommand } from "@aws-sdk/lib-dynamodb";
import { fromIni } from "@aws-sdk/credential-providers";

const PROFILE = "stelabura-dev";
const REGION = "ap-northeast-1";
const TABLE_PREFIX = "test_memu";
const VECTOR_BUCKET = "test-memu-vectors";
const SCOPE_FIELDS = ["workspace_id", "agent_id", "channel_id", "user_id", "memory_purpose"];
const DIM = 8;

process.env.AWS_PROFILE = PROFILE;
process.env.AWS_REGION = REGION;

// ---- helpers ----
const hr = () => console.log("─".repeat(80));
const json = (o: unknown) => JSON.stringify(o, null, 2);

function makeVec(seed: number[]): number[] {
  // Deterministic, normalized-ish vector from a seed pattern
  const v = Array.from({ length: DIM }, (_, i) => seed[i % seed.length] ?? 0);
  const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
  return v.map((x) => x / norm);
}

async function scanTable(tableName: string): Promise<Record<string, unknown>[]> {
  const credentials = fromIni({ profile: PROFILE });
  const raw = new DynamoDBClient({ region: REGION, credentials });
  const doc = DynamoDBDocumentClient.from(raw);
  const res = await doc.send(new ScanCommand({ TableName: tableName }));
  raw.destroy();
  return (res.Items ?? []) as Record<string, unknown>[];
}

async function main() {
  clearIndexCache();

  const store = new DynamoDBStore({
    region: REGION,
    tablePrefix: TABLE_PREFIX,
    ddl_mode: "create",
    scopeFields: SCOPE_FIELDS,
    vectorBucketName: VECTOR_BUCKET,
    vectorDimension: DIM,
    vectorRegion: REGION,
  } as any);
  await store.waitUntilReady();

  // Pre-clean
  await store.memory_item_repo.clearItems({ workspace_id: "ws-demo" });
  await store.memory_category_repo.clearCategories({ workspace_id: "ws-demo" });
  await store.resource_repo.clearResources({ workspace_id: "ws-demo" });

  // ===========================================================
  console.log("\n\x1b[1;36m██ Phase 1: データ投入 ██\x1b[0m\n");
  // ===========================================================

  // Deterministic embeddings: similar topics get similar vectors
  const embCoffee  = makeVec([0.9, 0.1, 0.0, -0.1, 0.2, 0.0, 0.1, -0.2]);
  const embTea     = makeVec([0.8, 0.2, 0.0, -0.1, 0.3, 0.0, 0.1, -0.1]); // similar to coffee
  const embJazz    = makeVec([-0.1, 0.8, 0.7, 0.0, -0.2, 0.1, 0.0, 0.0]);
  const embPython  = makeVec([0.0, -0.1, 0.1, 0.9, 0.8, -0.2, 0.3, 0.1]);
  const embDocker  = makeVec([0.0, -0.1, 0.2, 0.8, 0.7, -0.1, 0.4, 0.2]); // similar to python

  const items = [
    { summary: "ユーザーは毎朝エチオピア産コーヒーを飲む", type: "knowledge", emb: embCoffee, user: "u-tanaka" },
    { summary: "午後はほうじ茶を好む",                   type: "knowledge", emb: embTea,    user: "u-tanaka" },
    { summary: "週末にジャズバーに通う",                   type: "behavior",  emb: embJazz,   user: "u-tanaka" },
    { summary: "Python歴10年、FastAPIをよく使う",         type: "skill",     emb: embPython, user: "u-tanaka" },
    { summary: "Dockerコンテナの運用経験が豊富",           type: "skill",     emb: embDocker, user: "u-tanaka" },
  ];

  const createdItems = [];
  for (const item of items) {
    const created = await store.memory_item_repo.createItem({
      memory_type: item.type,
      summary: item.summary,
      embedding: item.emb,
      user_data: { workspace_id: "ws-demo", user_id: item.user, agent_id: "agent-assistant" },
    });
    createdItems.push(created);
    console.log(`  ✅ createItem: [${item.type}] ${item.summary}`);
    console.log(`     → id=${created.id}`);
  }

  // Category
  const embPrefCat = makeVec([0.85, 0.15, 0.0, -0.1, 0.25, 0.0, 0.1, -0.15]);
  const embSkillCat = makeVec([0.0, -0.1, 0.15, 0.85, 0.75, -0.15, 0.35, 0.15]);

  const catPref = await store.memory_category_repo.getOrCreateCategory({
    name: "飲み物の好み",
    description: "ユーザーが好む飲み物に関する記憶",
    embedding: embPrefCat,
    user_data: { workspace_id: "ws-demo", user_id: "u-tanaka" },
  });
  console.log(`\n  ✅ createCategory: "${catPref.name}" → id=${catPref.id}`);

  const catSkill = await store.memory_category_repo.getOrCreateCategory({
    name: "技術スキル",
    description: "プログラミングやインフラ関連のスキル",
    embedding: embSkillCat,
    user_data: { workspace_id: "ws-demo", user_id: "u-tanaka" },
  });
  console.log(`  ✅ createCategory: "${catSkill.name}" → id=${catSkill.id}`);

  // Link items to categories
  await store.category_item_repo.linkItemCategory(createdItems[0].id, catPref.id, { workspace_id: "ws-demo", user_id: "u-tanaka" });
  await store.category_item_repo.linkItemCategory(createdItems[1].id, catPref.id, { workspace_id: "ws-demo", user_id: "u-tanaka" });
  await store.category_item_repo.linkItemCategory(createdItems[3].id, catSkill.id, { workspace_id: "ws-demo", user_id: "u-tanaka" });
  await store.category_item_repo.linkItemCategory(createdItems[4].id, catSkill.id, { workspace_id: "ws-demo", user_id: "u-tanaka" });
  console.log(`\n  ✅ linkItemCategory: コーヒー, ほうじ茶 → 飲み物の好み`);
  console.log(`  ✅ linkItemCategory: Python, Docker → 技術スキル`);

  // Resource
  const embRes = makeVec([0.5, 0.3, 0.2, 0.1, 0.4, -0.1, 0.2, 0.0]);
  const resource = await store.resource_repo.createResource({
    url: "file:///docs/meeting_notes_2024.md",
    modality: "document",
    local_path: "/docs/meeting_notes_2024.md",
    caption: "2024年Q4のプロジェクト会議メモ",
    embedding: embRes,
    user_data: { workspace_id: "ws-demo", user_id: "u-tanaka" },
  });
  console.log(`\n  ✅ createResource: "${resource.caption}" → id=${resource.id}`);

  // ===========================================================
  hr();
  console.log("\n\x1b[1;36m██ Phase 2: DynamoDB に保存された生データ ██\x1b[0m\n");
  // ===========================================================

  console.log("\x1b[1m[test_memu_memory_items]\x1b[0m");
  const rawItems = await scanTable(`${TABLE_PREFIX}_memory_items`);
  for (const row of rawItems.filter((r: any) => r.workspace_id === "ws-demo")) {
    console.log(`  id: ${(row.id as string).slice(0, 8)}...`);
    console.log(`  memory_type: ${row.memory_type}`);
    console.log(`  summary: ${row.summary}`);
    console.log(`  workspace_id: ${row.workspace_id}, user_id: ${row.user_id}, agent_id: ${row.agent_id}`);
    console.log(`  created_at: ${row.created_at}`);
    console.log();
  }

  console.log("\x1b[1m[test_memu_memory_categories]\x1b[0m");
  const rawCats = await scanTable(`${TABLE_PREFIX}_memory_categories`);
  for (const row of rawCats.filter((r: any) => r.workspace_id === "ws-demo")) {
    console.log(`  id: ${(row.id as string).slice(0, 8)}...  name: ${row.name}  description: ${row.description}`);
    console.log(`  workspace_id: ${row.workspace_id}, user_id: ${row.user_id}`);
    console.log();
  }

  console.log("\x1b[1m[test_memu_category_items]\x1b[0m");
  const rawRels = await scanTable(`${TABLE_PREFIX}_category_items`);
  for (const row of rawRels.filter((r: any) => r.workspace_id === "ws-demo")) {
    const itemSummary = createdItems.find((i) => i.id === row.item_id)?.summary ?? "?";
    const catName = [catPref, catSkill].find((c) => c.id === row.category_id)?.name ?? "?";
    console.log(`  item "${itemSummary}" ──→ category "${catName}"`);
  }
  console.log();

  console.log("\x1b[1m[test_memu_resources]\x1b[0m");
  const rawRes = await scanTable(`${TABLE_PREFIX}_resources`);
  for (const row of rawRes.filter((r: any) => r.workspace_id === "ws-demo")) {
    console.log(`  id: ${(row.id as string).slice(0, 8)}...  url: ${row.url}  modality: ${row.modality}`);
    console.log(`  caption: ${row.caption}`);
    console.log();
  }

  // ===========================================================
  hr();
  console.log("\n\x1b[1;36m██ Phase 3: ベクトル検索 (S3 Vectors) ██\x1b[0m\n");
  // ===========================================================

  console.log("  ⏳ S3 Vectors 伝播待ち (3秒)...");
  await new Promise((r) => setTimeout(r, 3000));

  // --- Query 1: 飲み物系 ---
  const queryCoffee = makeVec([0.85, 0.15, 0.0, -0.1, 0.25, 0.0, 0.1, -0.15]);
  console.log("\n\x1b[1m🔍 クエリ 1: \"ユーザーの飲み物の好みは？\"\x1b[0m");
  console.log(`  (クエリベクトル: コーヒー/お茶に近い方向)\n`);

  const results1 = await store.memory_item_repo.vectorSearchItems(
    queryCoffee, 5, { workspace_id: "ws-demo" }
  );
  for (const [id, score] of results1) {
    const item = createdItems.find((i) => i.id === id);
    const bar = "█".repeat(Math.max(0, Math.round((score + 1) * 20)));
    console.log(`  ${score >= 0.5 ? "🟢" : score >= 0 ? "🟡" : "🔴"} score=${score.toFixed(4)}  ${bar}`);
    console.log(`    [${item?.memory_type}] ${item?.summary}`);
  }

  // --- Query 2: 技術系 ---
  const queryTech = makeVec([0.0, -0.1, 0.15, 0.85, 0.75, -0.15, 0.35, 0.15]);
  console.log("\n\x1b[1m🔍 クエリ 2: \"プログラミングスキルは？\"\x1b[0m");
  console.log(`  (クエリベクトル: Python/Docker に近い方向)\n`);

  const results2 = await store.memory_item_repo.vectorSearchItems(
    queryTech, 5, { workspace_id: "ws-demo" }
  );
  for (const [id, score] of results2) {
    const item = createdItems.find((i) => i.id === id);
    const bar = "█".repeat(Math.max(0, Math.round((score + 1) * 20)));
    console.log(`  ${score >= 0.5 ? "🟢" : score >= 0 ? "🟡" : "🔴"} score=${score.toFixed(4)}  ${bar}`);
    console.log(`    [${item?.memory_type}] ${item?.summary}`);
  }

  // --- Query 3: カテゴリ検索 ---
  console.log("\n\x1b[1m🔍 クエリ 3: カテゴリ検索 \"飲み物\"\x1b[0m\n");
  const catResults = await store.memory_category_repo.vectorSearchCategories(
    queryCoffee, 5, { workspace_id: "ws-demo" }
  );
  for (const [id, score] of catResults) {
    const cat = [catPref, catSkill].find((c) => c.id === id);
    console.log(`  ${score >= 0.5 ? "🟢" : score >= 0 ? "🟡" : "🔴"} score=${score.toFixed(4)}  "${cat?.name}" — ${cat?.description}`);
  }

  // --- Query 4: メタデータフィルタ付き ---
  console.log("\n\x1b[1m🔍 クエリ 4: agent_id フィルタ付き検索\x1b[0m");
  console.log(`  where: { workspace_id: "ws-demo", agent_id: "agent-assistant" }\n`);
  const results4 = await store.memory_item_repo.vectorSearchItems(
    queryTech, 3, { workspace_id: "ws-demo", agent_id: "agent-assistant" }
  );
  for (const [id, score] of results4) {
    const item = createdItems.find((i) => i.id === id);
    console.log(`  🟢 score=${score.toFixed(4)}  [${item?.memory_type}] ${item?.summary}`);
  }

  // ===========================================================
  hr();
  console.log("\n\x1b[1;36m██ Phase 4: DynamoDB 読み取り操作 ██\x1b[0m\n");
  // ===========================================================

  // getItem
  console.log("\x1b[1m📖 getItem (単一取得)\x1b[0m");
  const fetched = await store.memory_item_repo.getItem(createdItems[0].id);
  console.log(`  id: ${fetched?.id}`);
  console.log(`  summary: ${fetched?.summary}`);
  console.log(`  memory_type: ${fetched?.memory_type}`);
  console.log(`  workspace_id: ${(fetched as any)?.workspace_id}`);
  console.log(`  created_at: ${fetched?.created_at.toISOString()}`);

  // listItems with filter
  console.log("\n\x1b[1m📖 listItems (スコープフィルタ)\x1b[0m");
  const list1 = await store.memory_item_repo.listItems({ workspace_id: "ws-demo" });
  console.log(`  workspace_id="ws-demo" → ${Object.keys(list1).length} 件`);
  for (const item of Object.values(list1)) {
    console.log(`    [${item.memory_type}] ${item.summary}`);
  }

  // getItemCategories
  console.log("\n\x1b[1m📖 getItemCategories\x1b[0m");
  const rels = await store.category_item_repo.getItemCategories(createdItems[0].id);
  console.log(`  "${createdItems[0].summary}" のカテゴリ:`);
  for (const rel of rels) {
    const cat = [catPref, catSkill].find((c) => c.id === rel.category_id);
    console.log(`    → "${cat?.name}"`);
  }

  // ===========================================================
  hr();
  console.log("\n\x1b[1;33m██ データはAWSに保持されています (テーブル + バケット) ██\x1b[0m");
  console.log("  クリーンアップは次回テスト実行時に自動で行われます。\n");
  // ===========================================================

  await store.close();
}

main().catch((err) => { console.error("Fatal:", err); process.exit(1); });
