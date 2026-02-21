#!/usr/bin/env npx tsx
/**
 * AWS live benchmark: measure write and read latencies.
 */
import { DynamoDBStore } from "../src/database/dynamodb/dynamodb.js";
import { clearIndexCache } from "../src/database/dynamodb/s3vectors.js";

const PROFILE = "stelabura-dev";
const REGION = "ap-northeast-1";
const TABLE_PREFIX = "test_memu";
const VECTOR_BUCKET = "test-memu-vectors";
const SCOPE_FIELDS = ["workspace_id", "agent_id", "channel_id", "user_id", "memory_purpose"];
const DIM = 8;

process.env.AWS_PROFILE = PROFILE;
process.env.AWS_REGION = REGION;

const hr = () => console.log("\u2500".repeat(80));

function makeVec(seed: number[]): number[] {
  const v = Array.from({ length: DIM }, (_, i) => seed[i % seed.length] ?? 0);
  const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
  return v.map((x) => x / norm);
}

interface Timing { label: string; ms: number; }

async function timed<T>(label: string, fn: () => Promise<T>): Promise<{ result: T; ms: number }> {
  const start = performance.now();
  const result = await fn();
  const ms = performance.now() - start;
  return { result, ms };
}

async function main() {
  clearIndexCache();

  // ---- Store init ----
  const { result: store, ms: initMs } = await timed("Store init", async () => {
    const s = new DynamoDBStore({
      region: REGION,
      tablePrefix: TABLE_PREFIX,
      ddl_mode: "create",
      scopeFields: SCOPE_FIELDS,
      vectorBucketName: VECTOR_BUCKET,
      vectorDimension: DIM,
      vectorRegion: REGION,
    } as any);
    await s.waitUntilReady();
    return s;
  });

  // Pre-clean
  await store.memory_item_repo.clearItems({ workspace_id: "ws-bench" });
  await store.memory_category_repo.clearCategories({ workspace_id: "ws-bench" });
  await store.resource_repo.clearResources({ workspace_id: "ws-bench" });

  const writeTimes: Timing[] = [];
  const readTimes: Timing[] = [];

  // ============================================================
  console.log("\n\x1b[1;36m\u2588\u2588 書き込みベンチマーク \u2588\u2588\x1b[0m\n");
  // ============================================================

  const embeddings = [
    { label: "コーヒー",   type: "knowledge", summary: "ユーザーは毎朝エチオピア産コーヒーを飲む", vec: makeVec([0.9, 0.1, 0.0, -0.1, 0.2, 0.0, 0.1, -0.2]) },
    { label: "ほうじ茶",   type: "knowledge", summary: "午後はほうじ茶を好む",                   vec: makeVec([0.8, 0.2, 0.0, -0.1, 0.3, 0.0, 0.1, -0.1]) },
    { label: "ジャズ",     type: "behavior",  summary: "週末にジャズバーに通う",                   vec: makeVec([-0.1, 0.8, 0.7, 0.0, -0.2, 0.1, 0.0, 0.0]) },
    { label: "Python",   type: "skill",     summary: "Python歴10年、FastAPIをよく使う",         vec: makeVec([0.0, -0.1, 0.1, 0.9, 0.8, -0.2, 0.3, 0.1]) },
    { label: "Docker",   type: "skill",     summary: "Dockerコンテナの運用経験が豊富",           vec: makeVec([0.0, -0.1, 0.2, 0.8, 0.7, -0.1, 0.4, 0.2]) },
  ];

  const createdIds: string[] = [];

  // -- Individual createItem timings --
  for (const e of embeddings) {
    const { result: item, ms } = await timed(`createItem(${e.label})`, () =>
      store.memory_item_repo.createItem({
        memory_type: e.type,
        summary: e.summary,
        embedding: e.vec,
        user_data: { workspace_id: "ws-bench", user_id: "u-tanaka", agent_id: "agent-assistant" },
      })
    );
    createdIds.push(item.id);
    writeTimes.push({ label: `createItem(${e.label})`, ms });
    console.log(`  createItem  [${e.label.padEnd(10)}]  ${ms.toFixed(0).padStart(6)} ms`);
  }

  // -- createCategory --
  const { result: cat1, ms: catMs1 } = await timed("createCategory(飲み物)", () =>
    store.memory_category_repo.getOrCreateCategory({
      name: "飲み物の好み",
      description: "ユーザーが好む飲み物",
      embedding: makeVec([0.85, 0.15, 0.0, -0.1, 0.25, 0.0, 0.1, -0.15]),
      user_data: { workspace_id: "ws-bench", user_id: "u-tanaka" },
    })
  );
  writeTimes.push({ label: "createCategory(飲み物)", ms: catMs1 });
  console.log(`  createCat   [飲み物     ]  ${catMs1.toFixed(0).padStart(6)} ms`);

  const { result: cat2, ms: catMs2 } = await timed("createCategory(技術)", () =>
    store.memory_category_repo.getOrCreateCategory({
      name: "技術スキル",
      description: "プログラミングやインフラ",
      embedding: makeVec([0.0, -0.1, 0.15, 0.85, 0.75, -0.15, 0.35, 0.15]),
      user_data: { workspace_id: "ws-bench", user_id: "u-tanaka" },
    })
  );
  writeTimes.push({ label: "createCategory(技術)", ms: catMs2 });
  console.log(`  createCat   [技術       ]  ${catMs2.toFixed(0).padStart(6)} ms`);

  // -- linkItemCategory --
  const links = [
    { itemIdx: 0, catId: cat1.id, label: "コーヒー→飲み物" },
    { itemIdx: 1, catId: cat1.id, label: "ほうじ茶→飲み物" },
    { itemIdx: 3, catId: cat2.id, label: "Python→技術" },
    { itemIdx: 4, catId: cat2.id, label: "Docker→技術" },
  ];
  for (const lnk of links) {
    const { ms } = await timed(lnk.label, () =>
      store.category_item_repo.linkItemCategory(
        createdIds[lnk.itemIdx], lnk.catId,
        { workspace_id: "ws-bench", user_id: "u-tanaka" }
      )
    );
    writeTimes.push({ label: `linkItem(${lnk.label})`, ms });
    console.log(`  linkItem    [${lnk.label.padEnd(10)}]  ${ms.toFixed(0).padStart(6)} ms`);
  }

  // -- createResource --
  const { ms: resMs } = await timed("createResource", () =>
    store.resource_repo.createResource({
      url: "file:///docs/meeting.md",
      modality: "document",
      local_path: "/docs/meeting.md",
      caption: "2024年Q4会議メモ",
      embedding: makeVec([0.5, 0.3, 0.2, 0.1, 0.4, -0.1, 0.2, 0.0]),
      user_data: { workspace_id: "ws-bench", user_id: "u-tanaka" },
    })
  );
  writeTimes.push({ label: "createResource", ms: resMs });
  console.log(`  createRes   [会議メモ   ]  ${resMs.toFixed(0).padStart(6)} ms`);

  const totalWrite = writeTimes.reduce((s, t) => s + t.ms, 0);
  console.log(`\n  \x1b[1m書き込み合計: ${totalWrite.toFixed(0)} ms  (平均 ${(totalWrite / writeTimes.length).toFixed(0)} ms/op, ${writeTimes.length} ops)\x1b[0m`);

  // ============================================================
  hr();
  console.log("\n\x1b[1;36m\u2588\u2588 読み取りベンチマーク \u2588\u2588\x1b[0m\n");
  // ============================================================

  // -- getItem --
  const { result: fetched, ms: getMs } = await timed("getItem", () =>
    store.memory_item_repo.getItem(createdIds[0])
  );
  readTimes.push({ label: "getItem (single)", ms: getMs });
  console.log(`  getItem     [single    ]  ${getMs.toFixed(0).padStart(6)} ms  → "${fetched?.summary}"`);

  // -- listItems (all in workspace) --
  const { result: listAll, ms: listAllMs } = await timed("listItems(ws)", () =>
    store.memory_item_repo.listItems({ workspace_id: "ws-bench" })
  );
  readTimes.push({ label: "listItems(ws) 5件", ms: listAllMs });
  console.log(`  listItems   [ws-bench  ]  ${listAllMs.toFixed(0).padStart(6)} ms  → ${Object.keys(listAll).length} 件`);

  // -- listItems (filtered) --
  const { result: listFiltered, ms: listFilterMs } = await timed("listItems(filtered)", () =>
    store.memory_item_repo.listItems({ workspace_id: "ws-bench", user_id: "u-tanaka", agent_id: "agent-assistant" })
  );
  readTimes.push({ label: "listItems(filtered)", ms: listFilterMs });
  console.log(`  listItems   [filtered  ]  ${listFilterMs.toFixed(0).padStart(6)} ms  → ${Object.keys(listFiltered).length} 件`);

  // -- listCategories --
  const { result: cats, ms: catListMs } = await timed("listCategories", () =>
    store.memory_category_repo.listCategories({ workspace_id: "ws-bench" })
  );
  readTimes.push({ label: "listCategories", ms: catListMs });
  console.log(`  listCats    [ws-bench  ]  ${catListMs.toFixed(0).padStart(6)} ms  → ${Object.keys(cats).length} 件`);

  // -- getItemCategories --
  const { result: itemCats, ms: itemCatMs } = await timed("getItemCategories", () =>
    store.category_item_repo.getItemCategories(createdIds[0])
  );
  readTimes.push({ label: "getItemCategories", ms: itemCatMs });
  console.log(`  getItemCats [item⇒cat  ]  ${itemCatMs.toFixed(0).padStart(6)} ms  → ${itemCats.length} 件`);

  // -- getCategory --
  const { result: catGet, ms: catGetMs } = await timed("getCategory", () =>
    store.memory_category_repo.getCategory(cat1.id)
  );
  readTimes.push({ label: "getCategory", ms: catGetMs });
  console.log(`  getCategory [single    ]  ${catGetMs.toFixed(0).padStart(6)} ms  → "${catGet?.name}"`);

  // ============================================================
  hr();
  console.log("\n\x1b[1;36m\u2588\u2588 ベクトル検索ベンチマーク (S3 Vectors) \u2588\u2588\x1b[0m\n");
  // ============================================================

  // Wait for propagation
  console.log("  ⏳ S3 Vectors 伝播待ち (3秒)...");
  await new Promise((r) => setTimeout(r, 3000));

  const queryDrink = makeVec([0.85, 0.15, 0.0, -0.1, 0.25, 0.0, 0.1, -0.15]);
  const queryTech  = makeVec([0.0, -0.1, 0.15, 0.85, 0.75, -0.15, 0.35, 0.15]);
  const queryJazz  = makeVec([-0.1, 0.8, 0.7, 0.0, -0.2, 0.1, 0.0, 0.0]);

  // -- vectorSearchItems: drink --
  const { result: vr1, ms: vs1Ms } = await timed("vectorSearch(飲み物)", () =>
    store.memory_item_repo.vectorSearchItems(queryDrink, 5, { workspace_id: "ws-bench" })
  );
  readTimes.push({ label: "vectorSearch(items,飲み物)", ms: vs1Ms });
  console.log(`\n  \x1b[1mvectorSearch \"飲み物の好み\"\x1b[0m  ${vs1Ms.toFixed(0).padStart(6)} ms`);
  for (const [id, score] of vr1) {
    const item = embeddings.find((e) => createdIds[embeddings.indexOf(e)] === id);
    console.log(`    ${score >= 0.5 ? "\ud83d\udfe2" : score >= 0 ? "\ud83d\udfe1" : "\ud83d\udd34"} ${score.toFixed(4)}  ${item?.summary ?? id}`);
  }

  // -- vectorSearchItems: tech --
  const { result: vr2, ms: vs2Ms } = await timed("vectorSearch(技術)", () =>
    store.memory_item_repo.vectorSearchItems(queryTech, 5, { workspace_id: "ws-bench" })
  );
  readTimes.push({ label: "vectorSearch(items,技術)", ms: vs2Ms });
  console.log(`\n  \x1b[1mvectorSearch \"技術スキル\"\x1b[0m  ${vs2Ms.toFixed(0).padStart(6)} ms`);
  for (const [id, score] of vr2) {
    const item = embeddings.find((e) => createdIds[embeddings.indexOf(e)] === id);
    console.log(`    ${score >= 0.5 ? "\ud83d\udfe2" : score >= 0 ? "\ud83d\udfe1" : "\ud83d\udd34"} ${score.toFixed(4)}  ${item?.summary ?? id}`);
  }

  // -- vectorSearchItems: jazz --
  const { result: vr3, ms: vs3Ms } = await timed("vectorSearch(ジャズ)", () =>
    store.memory_item_repo.vectorSearchItems(queryJazz, 5, { workspace_id: "ws-bench" })
  );
  readTimes.push({ label: "vectorSearch(items,ジャズ)", ms: vs3Ms });
  console.log(`\n  \x1b[1mvectorSearch \"ジャズ\"\x1b[0m  ${vs3Ms.toFixed(0).padStart(6)} ms`);
  for (const [id, score] of vr3) {
    const item = embeddings.find((e) => createdIds[embeddings.indexOf(e)] === id);
    console.log(`    ${score >= 0.5 ? "\ud83d\udfe2" : score >= 0 ? "\ud83d\udfe1" : "\ud83d\udd34"} ${score.toFixed(4)}  ${item?.summary ?? id}`);
  }

  // -- vectorSearchItems: with metadata filter --
  const { result: vr4, ms: vs4Ms } = await timed("vectorSearch(filter)", () =>
    store.memory_item_repo.vectorSearchItems(queryTech, 3, { workspace_id: "ws-bench", agent_id: "agent-assistant" })
  );
  readTimes.push({ label: "vectorSearch(+filter)", ms: vs4Ms });
  console.log(`\n  \x1b[1mvectorSearch + agent_idフィルタ\x1b[0m  ${vs4Ms.toFixed(0).padStart(6)} ms`);
  for (const [id, score] of vr4) {
    const item = embeddings.find((e) => createdIds[embeddings.indexOf(e)] === id);
    console.log(`    ${score >= 0.5 ? "\ud83d\udfe2" : score >= 0 ? "\ud83d\udfe1" : "\ud83d\udd34"} ${score.toFixed(4)}  ${item?.summary ?? id}`);
  }

  // -- vectorSearchCategories --
  const { result: vcr, ms: vcMs } = await timed("vectorSearchCategories", () =>
    store.memory_category_repo.vectorSearchCategories(queryDrink, 5, { workspace_id: "ws-bench" })
  );
  readTimes.push({ label: "vectorSearch(categories)", ms: vcMs });
  console.log(`\n  \x1b[1mvectorSearchCategories\x1b[0m  ${vcMs.toFixed(0).padStart(6)} ms`);
  for (const [id, score] of vcr) {
    const cat = [cat1, cat2].find((c) => c.id === id);
    console.log(`    ${score >= 0.5 ? "\ud83d\udfe2" : score >= 0 ? "\ud83d\udfe1" : "\ud83d\udd34"} ${score.toFixed(4)}  "${cat?.name}"`);
  }

  const totalRead = readTimes.reduce((s, t) => s + t.ms, 0);

  // ============================================================
  hr();
  console.log("\n\x1b[1;36m\u2588\u2588 サマリー \u2588\u2588\x1b[0m\n");
  // ============================================================

  console.log(`  Store init (DDL check):       ${initMs.toFixed(0).padStart(6)} ms\n`);

  console.log("  \x1b[1m--- 書き込み ---\x1b[0m");
  for (const t of writeTimes) {
    const bar = "\u2588".repeat(Math.round(t.ms / 10));
    console.log(`  ${t.label.padEnd(30)} ${t.ms.toFixed(0).padStart(6)} ms  ${bar}`);
  }
  console.log(`  ${"─".repeat(30)} ${"─".repeat(6)}───`);
  console.log(`  ${"合計".padEnd(28)} ${totalWrite.toFixed(0).padStart(6)} ms  (平均 ${(totalWrite / writeTimes.length).toFixed(0)} ms)`);

  console.log("\n  \x1b[1m--- 読み取り ---\x1b[0m");
  for (const t of readTimes) {
    const bar = "\u2588".repeat(Math.round(t.ms / 10));
    console.log(`  ${t.label.padEnd(30)} ${t.ms.toFixed(0).padStart(6)} ms  ${bar}`);
  }
  console.log(`  ${"─".repeat(30)} ${"─".repeat(6)}───`);
  console.log(`  ${"合計".padEnd(28)} ${totalRead.toFixed(0).padStart(6)} ms  (平均 ${(totalRead / readTimes.length).toFixed(0)} ms)`);

  console.log();

  // cleanup data
  await store.memory_item_repo.clearItems({ workspace_id: "ws-bench" });
  await store.memory_category_repo.clearCategories({ workspace_id: "ws-bench" });
  await store.resource_repo.clearResources({ workspace_id: "ws-bench" });
  await store.close();
}

main().catch((err) => { console.error("Fatal:", err); process.exit(1); });
