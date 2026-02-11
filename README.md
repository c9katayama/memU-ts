# memU-ts

**AIエージェントのための長期記憶フレームワーク** (TypeScript 実装)

[memU](https://github.com/NevaMind-AI/memU) の TypeScript ポートです。テキスト・会話・ドキュメント・画像・音声などの情報を構造化して記憶し、意味検索で取り出すことができます。

---

## 特徴

- **自動記憶抽出** — テキストや会話を投入すると、LLM がプロフィール・知識・イベントなどのメモリアイテムを自動抽出
- **意味検索 (RAG)** — ベクトル埋め込みによるセマンティック検索で、関連する記憶をスコア付きで取得
- **カテゴリ自動整理** — 記憶は自動的にカテゴリに分類され、サマリーが生成される
- **マルチエージェント対応** — `retrieveMulti` で複数スコープを横断検索。エージェント・チャネル・ユーザーごとに記憶を分離
- **複数ストレージ** — インメモリ / SQLite / PostgreSQL から選択可能
- **マルチモーダル** — テキスト、会話、ドキュメント、画像、音声、動画に対応

---

## インストール

```bash
npm install memU-ts
```

開発時（ソースから利用する場合）:

```bash
git clone <repository-url>
cd memU-ts
npm install
npm run build
```

### 前提条件

- Node.js 18+
- OpenAI API キー（または OpenAI 互換 API）

---

## クイックスタート

### 基本的な使い方

```typescript
import { MemoryService } from "memU-ts";

// 1. サービスを作成
const service = new MemoryService({
  llm_profiles: {
    default: { api_key: "sk-your-openai-api-key" }
  }
});

// 2. テキストを記憶させる
await service.memorize({
  resource_url: "./data/conversation.txt",
  modality: "text",
  user: { workspace_id: "ws-001", user_id: "user-001" }
});

// 3. 記憶を検索する
const result = await service.retrieve({
  queries: [
    { role: "user", content: { text: "ユーザーの趣味は何？" } }
  ],
  where: { workspace_id: "ws-001", user_id: "user-001" }
});

console.log(result.items);
// → [{ summary: "ユーザーはジャズ音楽が好き", score: 0.89, ... }, ...]

// 4. 終了時にクローズ
await service.close();
```

### CLIで簡単に試す（chat）

`npm install` 後、以下で対話CLIを起動できます。

```bash
npx memU-ts chat --workspace ws-demo --user user-001
```

事前にLLM接続情報を設定してください（OpenAI例）:

```bash
export OPENAI_API_KEY=sk-...
```

Bedrockで試す場合:

```bash
export MEMU_LLM_PROVIDER=bedrock
export AWS_REGION=ap-northeast-1
```

主なコマンド:

- `/help` ヘルプ表示
- `/scope` 現在のスコープ表示
- `/retrieve <query>` 記憶検索のみ実行
- `/debug` 参照した記憶の表示切り替え
- `/exit` 終了

入力したテキストは `memorize` され、同じスコープの記憶を `retrieve` した上で、
LLMがフレンドリーな短い返答を生成します（Function calling は使いません）。

### 対応モダリティ

| モダリティ | 説明 | 入力例 |
|---|---|---|
| `text` | プレーンテキスト | `.txt` ファイル |
| `conversation` | 会話形式テキスト | チャットログ |
| `document` | ドキュメント | 長文テキスト |
| `image` | 画像 | `.jpg`, `.png` |
| `audio` | 音声 | `.mp3`, `.wav` |
| `video` | 動画 | `.mp4` (ffmpeg 必要) |

---

## マルチエージェントでの使い方

複数の AI エージェントがそれぞれ独立した記憶を持ち、共有チャネルの情報と組み合わせて回答するシナリオに対応しています。

### セットアップ

```typescript
import { MemoryService, MultiAgentUserModel } from "memU-ts";

const service = new MemoryService({
  llm_profiles: {
    default: { api_key: "sk-your-openai-api-key" }
  },
  // マルチエージェント用 UserModel を指定
  user_config: { model: MultiAgentUserModel },
  // SQLite でデータを永続化
  database_config: {
    metadata_store: { provider: "sqlite", ddl_mode: "create", dsn: "./data/agents.db" }
  }
});
```

`MultiAgentUserModel` は以下の 5 つのスコープフィールドを持ちます:

| フィールド | 用途 | 例 |
|---|---|---|
| `workspace_id` | ワークスペース（テナント）の識別子 | `"ws-product"` |
| `agent_id` | エージェントの識別子 | `"agent-ux"`, `"agent-pm"` |
| `channel_id` | チャネルの識別子 | `"C-product-design"` |
| `user_id` | エンドユーザーの識別子 | `"user-yamada"` |
| `memory_purpose` | 記憶の種類 | `"role"`, `"knowledge"`, `"channel"` |

### エージェントの記憶を保存する

```typescript
// エージェントのロール（役割定義）を記憶
await service.memorize({
  resource_url: "./agents/ux_expert_role.txt",
  modality: "text",
  user: { workspace_id: "ws-product", agent_id: "agent-ux", memory_purpose: "role" }
});

// エージェントの専門知識を記憶
await service.memorize({
  resource_url: "./agents/ux_knowledge.txt",
  modality: "text",
  user: { workspace_id: "ws-product", agent_id: "agent-ux", memory_purpose: "knowledge" }
});

// チャネルの議論を記憶（エージェント横断で共有）
await service.memorize({
  resource_url: "./channels/product_design_discussion.txt",
  modality: "text",
  user: { workspace_id: "ws-product", channel_id: "C-product-design", memory_purpose: "channel" }
});
```

### 複数スコープを横断検索する

`retrieveMulti` を使うと、エージェントの知識・チャネルの議論・ユーザー理解を同時に検索し、スコアベースでマージできます。

```typescript
const result = await service.retrieveMulti({
  queries: [
    { role: "user", content: { text: "ダッシュボードの改善案を教えて" } }
  ],
  scopes: [
    // エージェント自身の知識 (weight: 1.0)
    { label: "knowledge", where: { workspace_id: "ws-product", agent_id: "agent-ux", memory_purpose: "knowledge" }, weight: 1.0 },
    // チャネルの議論コンテキスト (weight: 0.8)
    { label: "channel",   where: { workspace_id: "ws-product", channel_id: "C-product-design" }, weight: 0.8 },
    // エージェントのロール定義 (weight: 0.7)
    { label: "role",      where: { workspace_id: "ws-product", agent_id: "agent-ux", memory_purpose: "role" }, weight: 0.7 }
  ],
  top_k: 10
});

// マージされた結果（スコア降順）
for (const item of result.items) {
  console.log(`[${item._source_scope}] ${item.summary} (score: ${item.score})`);
}

// スコープごとの生の結果も取得可能
console.log(result.by_scope["knowledge"]);
console.log(result.by_scope["channel"]);
```

### retrieveMulti の仕組み

```
User: "@agent-ux ダッシュボードの改善案を教えて"
                    │
                    ▼
        ┌───────────────────────┐
        │    retrieveMulti()    │
        └───────────┬───────────┘
                    │
       ┌────────────┼────────────┐
       ▼            ▼            ▼
  ┌─────────┐ ┌──────────┐ ┌─────────┐
  │ scope 1 │ │ scope 2  │ │ scope 3 │
  │ 知識    │ │ チャネル │ │ ロール  │
  │ w=1.0   │ │ w=0.8    │ │ w=0.7   │
  └────┬────┘ └────┬─────┘ └────┬────┘
       │           │            │
       └─────┬─────┘────────────┘
             ▼
  ┌───────────────────────────┐
  │  スコア × weight でマージ  │
  │  重複排除 → top_k で制限   │
  └───────────────────────────┘
             │
             ▼
     マージされた結果を返却
```

---

## CRUD 操作

記憶アイテムをプログラムから直接操作できます。

```typescript
// 一覧取得
const items = await service.list_memory_items({ workspace_id: "ws-001", user_id: "user-001" });

// カテゴリ一覧
const categories = await service.list_memory_categories({ workspace_id: "ws-001", user_id: "user-001" });

// 手動でメモリアイテムを作成
await service.create_memory_item({
  memory_type: "knowledge",
  memory_content: "ユーザーは毎朝コーヒーを飲む",
  memory_categories: ["preferences"],
  user: { workspace_id: "ws-001", user_id: "user-001" }
});

// メモリアイテムを更新
await service.update_memory_item({
  memory_id: "item-uuid",
  memory_content: "ユーザーは毎朝エチオピア産のダークローストコーヒーを飲む"
});

// メモリアイテムを削除
await service.delete_memory_item({ memory_id: "item-uuid" });

// 特定ユーザーの記憶を全削除
await service.clear_memory({ workspace_id: "ws-001", user_id: "user-001" });
```

---

## システムへの組み込み

### Slack Bot への組み込み例

```typescript
import { MemoryService, MultiAgentUserModel } from "memU-ts";
import { App } from "@slack/bolt";

// MemoryService をグローバルに1つ作成
const memory = new MemoryService({
  llm_profiles: { default: { api_key: process.env.OPENAI_API_KEY! } },
  user_config: { model: MultiAgentUserModel },
  database_config: {
    metadata_store: { provider: "sqlite", ddl_mode: "create", dsn: "./data/slack_memory.db" }
  },
  memorize_config: {
    memory_types: ["profile", "knowledge"],
    memory_categories: []
  },
  retrieve_config: {
    method: "rag",
    route_intention: false,
    sufficiency_check: false,
    category: { enabled: false, top_k: 0 },
    item: { enabled: true, top_k: 5 },
    resource: { enabled: false, top_k: 0 }
  }
});

const AGENT_ID = "my-slack-agent";

const app = new App({
  token: process.env.SLACK_BOT_TOKEN,
  signingSecret: process.env.SLACK_SIGNING_SECRET
});

// メンションされた時のハンドラ
app.event("app_mention", async ({ event, say }) => {
  const query = event.text.replace(/<@[A-Z0-9]+>/g, "").trim();
  const channelId = event.channel;
  const userId = event.user;

  // エージェントの知識 + チャネルの議論を横断検索
  const memories = await memory.retrieveMulti({
    queries: [{ role: "user", content: { text: query } }],
    scopes: [
      { label: "knowledge", where: { workspace_id: "ws-slack", agent_id: AGENT_ID, memory_purpose: "knowledge" }, weight: 1.0 },
      { label: "channel",   where: { workspace_id: "ws-slack", channel_id: channelId, memory_purpose: "channel" }, weight: 0.8 }
    ],
    top_k: 5
  });

  // 取得した記憶をコンテキストとして LLM に渡す
  const context = memories.items
    .map((item: any) => item.summary)
    .join("\n");

  // ここで LLM API を呼び出して回答を生成
  const answer = await generateResponse(query, context);
  await say(answer);
});

// チャネルのメッセージを記憶に蓄積
app.event("message", async ({ event }) => {
  if (event.subtype) return; // bot メッセージ等はスキップ
  const channelId = (event as any).channel;
  const text = (event as any).text;
  if (!text) return;

  // テキストを一時ファイルに書き出して memorize
  const tmpFile = `/tmp/slack_msg_${Date.now()}.txt`;
  await fs.writeFile(tmpFile, text, "utf-8");
  await memory.memorize({
    resource_url: tmpFile,
    modality: "text",
    user: { workspace_id: "ws-slack", channel_id: channelId, memory_purpose: "channel" }
  });
});
```

### LangGraph / LangChain への組み込み

```typescript
import { MemoryService } from "memU-ts";

const memory = new MemoryService({ /* 設定 */ });

// LangGraph のノードとして使用
async function memoryRetrieveNode(state: { query: string; userId: string }) {
  const result = await memory.retrieve({
    queries: [{ role: "user", content: { text: state.query } }],
    where: { workspace_id: "ws-langgraph", user_id: state.userId }
  });
  return { ...state, memories: result.items };
}

async function memorySaveNode(state: { conversation: string; userId: string }) {
  const tmpFile = `/tmp/conv_${Date.now()}.txt`;
  await fs.writeFile(tmpFile, state.conversation, "utf-8");
  await memory.memorize({
    resource_url: tmpFile,
    modality: "conversation",
    user: { workspace_id: "ws-langgraph", user_id: state.userId }
  });
  return state;
}
```

### REST API サーバーとして公開

```typescript
import express from "express";
import { MemoryService } from "memU-ts";

const app = express();
app.use(express.json());

const memory = new MemoryService({ /* 設定 */ });

// 記憶を保存
app.post("/memorize", async (req, res) => {
  const { resource_url, modality, user } = req.body;
  const result = await memory.memorize({ resource_url, modality, user });
  res.json(result);
});

// 記憶を検索
app.post("/retrieve", async (req, res) => {
  const { queries, where } = req.body;
  const result = await memory.retrieve({ queries, where });
  res.json(result);
});

// 複数スコープ横断検索
app.post("/retrieve-multi", async (req, res) => {
  const { queries, scopes, top_k } = req.body;
  const result = await memory.retrieveMulti({ queries, scopes, top_k });
  res.json(result);
});

app.listen(3000, () => console.log("Memory API running on :3000"));
```

---

## 設定リファレンス

### MemoryService コンストラクタ

```typescript
new MemoryService({
  llm_profiles,       // LLM 接続設定
  database_config,    // データベース設定
  memorize_config,    // 記憶抽出の設定
  retrieve_config,    // 検索の設定
  user_config,        // ユーザーモデル設定
  blob_config,        // ファイルストレージ設定
  workflow_runner,    // ワークフロー実行設定
})
```

### LLM プロファイル

```typescript
// OpenAI の場合
{
  llm_profiles: {
    default: {
      provider: "openai",                          // "openai" | "grok" | "openrouter" | "doubao"
      base_url: "https://api.openai.com/v1",
      api_key: "sk-...",
      chat_model: "gpt-4o-mini",
      embed_model: "text-embedding-3-small",
      client_backend: "sdk"                        // "sdk" | "httpx"
    }
  }
}

// AWS Bedrock の場合
{
  llm_profiles: {
    default: {
      provider: "bedrock",
      client_backend: "bedrock",                   // ← Bedrock SDK を使用
      base_url: "ap-northeast-1",                  // AWS リージョン
      chat_model: "anthropic.claude-3-haiku-20240307-v1:0",
      embed_model: "amazon.titan-embed-text-v2:0"
    }
  }
}

// Bedrock + OpenAI 混在（チャットは Claude、埋め込みは OpenAI）
{
  llm_profiles: {
    default: {
      provider: "bedrock",
      client_backend: "bedrock",
      chat_model: "anthropic.claude-3-haiku-20240307-v1:0"
    },
    embedding: {
      provider: "openai",
      client_backend: "sdk",
      api_key: "sk-...",
      embed_model: "text-embedding-3-small"
    }
  }
}
```

### データベース設定

```typescript
{
  database_config: {
    metadata_store: {
      provider: "inmemory",      // "inmemory" | "sqlite" | "postgres"
      ddl_mode: "create",       // "create" | "validate"
      dsn: null                  // SQLite: ファイルパス, Postgres: 接続文字列
    },
    vector_index: {
      provider: "bruteforce",    // "bruteforce" | "pgvector" | "none"
      dsn: null
    }
  }
}
```

### Blob（取り込みファイル/前処理データ）保持設定

```typescript
{
  blob_config: {
    resources_dir: "./data/resources",
    preprocessed_dir: "./data/resources/preprocessed",
    keep_imported_resource_after_memorize: true,   // false なら memorize 後に取り込みファイルを削除
    keep_preprocessed_data_after_memorize: false   // true なら前処理データ(Markdown)を保存
  }
}
```

| プロバイダ | データ保存先 | 永続化 | ベクトル検索 |
|---|---|---|---|
| `inmemory` | プロセスメモリ | なし（プロセス終了で消失） | bruteforce (cosine) |
| `sqlite` | ローカルファイル | あり | bruteforce (cosine) |
| `postgres` | PostgreSQL | あり | pgvector 対応 |

### 記憶抽出設定

```typescript
{
  memorize_config: {
    memory_types: ["profile", "knowledge"],  // 抽出するメモリタイプ
    memory_categories: [                     // 自動分類カテゴリ
      { name: "preferences", description: "ユーザーの好みや嗜好" },
      { name: "work", description: "仕事に関する情報" }
    ]
  }
}
```

メモリタイプ:

| タイプ | 説明 |
|---|---|
| `profile` | ユーザーの属性・特徴 |
| `knowledge` | 事実・知識 |
| `event` | 出来事・イベント |
| `behavior` | 行動パターン |
| `skill` | スキル・能力 |

### 検索設定

```typescript
{
  retrieve_config: {
    method: "rag",                    // "rag" (ベクトル検索) | "llm" (LLMランキング)
    route_intention: true,            // クエリの意図判定を行うか
    sufficiency_check: true,          // 検索結果の十分性チェックを行うか
    category: { enabled: true, top_k: 5 },
    item: { enabled: true, top_k: 5 },
    resource: { enabled: true, top_k: 5 }
  }
}
```

---

## テスト

```bash
# ユニットテストのみ（LLM 不要）
npm test

# LLM 統合テストを含む全テスト
OPENAI_API_KEY=sk-... MEMU_RUN_LLM_TESTS=1 npm test
```

環境変数を `.env.local` ファイルに記載することもできます:

```bash
OPENAI_API_KEY=sk-your-key-here
MEMU_RUN_LLM_TESTS=1
```

---

## ライセンス

Apache License 2.0
