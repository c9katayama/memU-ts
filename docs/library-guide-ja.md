# memU-ts ライブラリガイド

## 1. このライブラリで得られるメリット

`memU-ts` は、AIエージェントに「会話を超えて蓄積される長期記憶」を与えるためのライブラリです。  
単発のRAG検索ではなく、記憶を構造化して管理・検索できるため、以下の効果が得られます。

- **応答の一貫性向上**  
  過去の会話や知識を継続的に参照できるため、会話セッションが変わっても回答の文脈が途切れにくくなります。
- **パーソナライズ精度の向上**  
  `profile / behavior / event / knowledge / skill` の形で情報を分解して保持するため、ユーザーごとの嗜好や傾向を回答に反映しやすくなります。
- **マルチエージェント運用での再利用性**  
  エージェント固有知識、チャネル共有知識、ユーザー固有知識を分離したうえで横断検索でき、役割ごとの最適な文脈を合成できます。
- **アプリ側の実装コスト削減**  
  前処理・抽出・埋め込み・分類・要約更新・検索までを1つのAPI群で扱えるため、アプリ側で複雑な記憶管理基盤を自作する必要が減ります。
- **運用段階での拡張性**  
  InMemory/SQLite/PostgreSQL を選択でき、PoCから本番運用まで段階的に移行しやすい設計です。

---

## 2. このライブラリが実現する機能（詳細）

## 2.1 データがどのように作られるか（`memorize`）

`memorize()` は、入力リソースを記憶アイテムへ変換するパイプラインです。

1. **リソース取り込み**  
   `resource_url` と `modality`（text/conversation/document/image/audio/video）を受け取り、ローカル参照可能な形に整えます。
2. **モダリティ前処理**  
   会話整形・文書要約・画像/動画説明生成・音声文字起こしなどを行い、抽出に適したテキストへ変換します。
3. **記憶抽出（LLM）**  
   設定されたメモリタイプごとに、`<memory><content>...` 形式の構造化出力を生成します。
4. **埋め込み生成**  
   抽出した記憶サマリをベクトル化し、意味検索用に保持します。
5. **カテゴリ紐付け**  
   設定カテゴリ名をIDへマッピングして `memory_item` と `memory_category` を関連付けます。
6. **カテゴリサマリ更新**  
   追加/更新された記憶をもとにカテゴリ要約を更新します。

結果として、`resource`・`memory_item`・`category`・`category_item relation` が作成/更新されます。

## 2.2 どのように検索されるか（`retrieve` / `retrieveMulti`）

### `retrieve`

- **RAGモード**: ベクトル類似度でカテゴリ→アイテム→リソースを段階的に探索
- **LLMモード**: LLMランキングで関連カテゴリ/アイテム/リソースを選定
- 返却値には通常 `categories/items/resources` と各スコアが含まれます

### `retrieveMulti`

複数 `scope`（`where + weight + label`）を同時実行し、以下を実施します。

- 各スコープで `retrieve` を実行
- スコアに `weight` を乗算
- `id` 単位で重複排除（最大スコアを採用）
- スコア降順で `top_k` に絞り込み
- `_source_scope` で出所スコープを付与

これにより「エージェント知識 + チャネル文脈 + ユーザー情報」のような横断検索が可能になります。

## 2.3 どのようにデータ分離されるか

分離は `user_model` のフィールドで制御されます。

- デフォルト: `DefaultUserModel`（`user_id`）
- マルチエージェント: `MultiAgentUserModel`（`agent_id`, `channel_id`, `user_id`, `memory_purpose`）
- アプリ独自モデル: 任意フィールドを定義可能（例: `workspace_id`, `avatar_id` など）

`memorize/create/update/delete/retrieve` の各処理で、これらフィールドが `where` 条件として使われます。  
特に `update/delete` はスコープ一致が検証されるため、他スコープデータの誤更新を防げます。

### 複数AIエージェント利用時の分離方法（推奨）

複数エージェントから同一ライブラリを使う場合は、`memory_purpose` を含めてスコープを明示し、  
**「誰の、どの用途の記憶か」を保存時と検索時で必ず一致**させるのが基本です。

#### 推奨スコープ設計

- `agent_id`: どのエージェントの記憶か
- `channel_id`: どの共有チャネル文脈か
- `user_id`: どのエンドユーザーに関する記憶か
- `memory_purpose`: 記憶の用途（例: `role`, `knowledge`, `channel`, `user_profile`, `learned`）

#### 保存時のルール

- エージェント固有知識: `{ agent_id, memory_purpose: "knowledge" }`
- エージェントの役割定義: `{ agent_id, memory_purpose: "role" }`
- チャネル共有文脈: `{ channel_id, memory_purpose: "channel" }`
- ユーザー理解: `{ user_id, memory_purpose: "user_profile" }`

同じテキストでも用途が違うなら `memory_purpose` を分けて保存します。  
これにより検索時に意図した記憶だけを選択できます。

#### 検索時のルール

- 単一スコープ検索（`retrieve`）では、必要最小限の `where` を厳密に指定する
- 横断検索（`retrieveMulti`）では、用途ごとに `scopes` を分け、`weight` で優先度を制御する

例:

- `knowledge`（エージェント知識）: `weight=1.0`
- `channel`（共有文脈）: `weight=0.8`
- `role`（行動方針）: `weight=0.7`

#### 分離を強く保つための運用ポイント

- `user_model.fields` に分離したい境界（workspace, agent, channel, user, purpose）を漏れなく入れる
- `update/delete` は必ず保存時と同じスコープを渡す（スコープ不一致はエラー）
- スコープが曖昧なまま保存しない（後で正しく検索できなくなる）
- まず厳しく分離し、必要な結合は `retrieveMulti` で明示的に行う

## 2.4 データがどこに置かれるか

### メタデータとベクトル

- **InMemory**: プロセスメモリ（永続化なし）
- **SQLite**: ローカルDBファイル（`database_config.metadata_store.dsn`）
- **PostgreSQL**: DBサーバ（必要に応じて `pgvector`）

保持対象:

- `resources`: 元リソース情報（URL, modality, caption, embedding, scope fields）
- `memory_items`: 抽出記憶（type, summary, embedding, scope fields）
- `memory_categories`: カテゴリ定義/要約（embedding含む）
- `category_items`: アイテムとカテゴリの関連

### Blob（入力リソース）

- 既定で `./data/resources`（`blob_config.resources_dir` で変更可能）
- テキスト/会話/ドキュメント/画像/音声/動画の入力元参照先として利用

---

## 3. 使い方

## 3.1 インストール

```bash
npm install memU-ts
```

## 3.2 最小構成（シングルユーザー）

```ts
import { MemoryService } from "memU-ts";

const service = new MemoryService({
  llm_profiles: {
    default: {
      provider: "openai",
      client_backend: "sdk",
      api_key: process.env.OPENAI_API_KEY!,
      chat_model: "gpt-4o-mini",
      embed_model: "text-embedding-3-small"
    }
  },
  database_config: {
    metadata_store: { provider: "sqlite", ddl_mode: "create", dsn: "./data/memory.db" }
  }
});

await service.memorize({
  resource_url: "./data/resources/sample.txt",
  modality: "text",
  user: { user_id: "user-001" }
});

const result = await service.retrieve({
  queries: [{ role: "user", content: { text: "このユーザーの特徴は？" } }],
  where: { user_id: "user-001" }
});

console.log(result.items);
await service.close();
```

## 3.3 マルチエージェント構成

```ts
import { MemoryService, MultiAgentUserModel } from "memU-ts";

const service = new MemoryService({
  user_config: { model: MultiAgentUserModel },
  llm_profiles: { default: { api_key: process.env.OPENAI_API_KEY! } },
  database_config: {
    metadata_store: { provider: "sqlite", ddl_mode: "create", dsn: "./data/agents.db" }
  }
});

// エージェント知識
await service.memorize({
  resource_url: "./data/resources/agent_ux.txt",
  modality: "text",
  user: { agent_id: "agent-ux", memory_purpose: "knowledge" }
});

// チャネル文脈
await service.memorize({
  resource_url: "./data/resources/channel_discussion.txt",
  modality: "text",
  user: { channel_id: "C-design", memory_purpose: "channel" }
});

const merged = await service.retrieveMulti({
  queries: [{ role: "user", content: { text: "改善提案を出して" } }],
  scopes: [
    { label: "knowledge", where: { agent_id: "agent-ux", memory_purpose: "knowledge" }, weight: 1.0 },
    { label: "channel", where: { channel_id: "C-design", memory_purpose: "channel" }, weight: 0.8 }
  ],
  top_k: 10
});

console.log(merged.items);
await service.close();
```

## 3.4 運用時の推奨設定

- **PoC**: `inmemory` で高速試作
- **ローカル永続化**: `sqlite`
- **本番運用/多インスタンス**: `postgres`（必要なら `pgvector`）
- **スコープ設計**: アプリのテナント境界（workspace, agent, channel, user など）を `user_model.fields` に必ず反映
- **終了処理**: プロセス終了時に `await service.close()`

---

## 4. 実装・運用上の注意点

- `where` には `user_model.fields` に定義したフィールドのみ使用できます。
- スコープのない `update/delete` は許可されません（安全性のため）。
- `retrieveMulti` の `weight` はランキングに直接影響するため、ドメイン要件に合わせて調整してください。
- モダリティ前処理が失敗した場合はエラーが返るため、呼び出し側で `try/catch` とログ出力を推奨します。

