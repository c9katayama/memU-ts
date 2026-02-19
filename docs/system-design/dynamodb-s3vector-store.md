# DynamoDB + S3 Vectors データストア設計

## 概要

既存の inmemory / sqlite / postgres プロバイダに加えて、AWS DynamoDB をメタデータストア、Amazon S3 Vectors をベクトルインデックスとするデータストアプロバイダを追加する。

## アーキテクチャ

```
┌──────────────────────────────────────────────────┐
│              DynamoDBStore                        │
│         implements Database                      │
├──────────────────────────────────────────────────┤
│  DatabaseState (in-memory cache)                 │
│    ├── resources: Record<string, Resource>       │
│    ├── items: Record<string, MemoryItem>         │
│    ├── categories: Record<string, MemoryCategory>│
│    └── relations: CategoryItem[]                 │
├──────────────────────────────────────────────────┤
│  DynamoDB (metadata persistence)                 │
│    ├── {prefix}_resources                        │
│    ├── {prefix}_memory_items                     │
│    ├── {prefix}_memory_categories                │
│    └── {prefix}_category_items                   │
├──────────────────────────────────────────────────┤
│  S3 Vectors (vector search)                      │
│    Vector Bucket: {vector_bucket_name}            │
│    Indexes partitioned by workspace_id:           │
│    ├── {prefix}_{ws-001}_resources       (index) │
│    ├── {prefix}_{ws-001}_memory_items    (index) │
│    ├── {prefix}_{ws-001}_memory_categories(index)│
│    ├── {prefix}_{ws-002}_resources       (index) │
│    └── ...                                       │
└──────────────────────────────────────────────────┘
```

## 設計方針

### 責務分離

| コンポーネント | 責務 |
|---|---|
| DynamoDB | メタデータの永続化（CRUD）。embedding は保存しない |
| S3 Vectors | embedding の保存 + ネイティブ cosine 類似度検索 |
| DatabaseState | インメモリキャッシュ（読み取り高速化） |

### DatabaseState キャッシュパターンの踏襲

SQLite / Postgres と同様に、起動時に `loadExisting()` で DynamoDB から全レコードをインメモリキャッシュ (`DatabaseState`) にロードする。読み取りはキャッシュから行い、書き込みはキャッシュと DynamoDB の両方に反映する。

embedding は DynamoDB に保存しないが、`loadExisting()` 時にキャッシュの MemoryItem 等の `embedding` フィールドは null のまま。ベクトル検索は S3 Vectors の `QueryVectors` API で行うため、キャッシュ上の embedding は不要。

### DynamoDB テーブル設計

#### テーブル名

プレフィックス（デフォルト: `memu`）を使い、同一 AWS アカウント内で複数環境を分離可能。

- `{prefix}_resources`
- `{prefix}_memory_items`
- `{prefix}_memory_categories`
- `{prefix}_category_items`

#### キー設計

全テーブル共通:
- **Partition Key**: `id` (String) — UUID

DynamoDB は schemaless なので、scope フィールド（workspace_id, agent_id 等）はアイテム属性として保存。

`category_items` テーブルには GSI を追加:
- **GSI `gsi_item_id`**: Partition Key = `item_id`

#### 属性マッピング

| モデルフィールド | DynamoDB 属性 | 型 |
|---|---|---|
| id | id | S |
| created_at | created_at | S (ISO 8601) |
| updated_at | updated_at | S (ISO 8601) |
| embedding | _(DynamoDB には保存しない。S3 Vectors に保存)_ | |
| extra (MemoryItem) | extra_json | S (JSON stringified object) |
| その他 | そのまま | S / N |

### S3 Vectors 設計

#### Vector Bucket

1つの vector bucket に複数の index を配置する。bucket 名は設定で指定。

#### Vector Index — workspace_id パーティション分割

**workspace_id ごと × エンティティ種別**でインデックスを作成する。
これにより、S3 Vectors のインデックスあたりベクトル数上限を workspace 単位で分散し、
ワークスペース削除時のクリーンアップも容易になる。

インデックス命名規則: `{prefix}_{workspace_id}_{entity_type}`

例（prefix = `memu`）:
- `memu_ws-001_resources`
- `memu_ws-001_memory_items`
- `memu_ws-001_memory_categories`
- `memu_ws-002_resources`
- `memu_ws-002_memory_items`
- `memu_ws-002_memory_categories`

workspace_id が未指定の場合は `{prefix}__default_{entity_type}` にフォールバックする。

各 index の設定:
- **dataType**: `float32`
- **dimension**: embedding モデルに依存（初回 PutVectors 時に動的に index を作成）
- **distanceMetric**: `cosine`

#### Vector Key

DynamoDB の `id` をそのまま vector key として使用。

#### Metadata

S3 Vectors の metadata には **workspace_id 以外の** スコープフィールドを保存する。
workspace_id はインデックス名で既にパーティション分割されているため、メタデータには含めない。

```json
{
  "agent_id": "agent-ux",
  "channel_id": "C-product",
  "user_id": "user-001",
  "memory_purpose": "knowledge"
}
```

`QueryVectors` の filter で上記フィールドによるスコープ絞り込みを行う。

#### ベクトル検索フロー

```
vectorSearchItems(query_vec, top_k, where: { workspace_id, agent_id, ... })
  ↓
1. workspace_id を where から抽出 → インデックス名を決定
2. workspace_id を where から除外 → 残りのフィールドで filter を構築
  ↓
QueryVectors(
  indexName: "{prefix}_{workspace_id}_memory_items",
  topK: top_k,
  queryVector: { float32: query_vec },
  filter: { agent_id: { $eq: "agent-ux" } },  // workspace_id は含まない
  returnDistance: true
)
  ↓
distance → score 変換 (score = 1 - distance)
  ↓
return [[id, score], ...]
```

#### ヘルパー関数

| 関数 | 用途 |
|------|------|
| `buildWorkspaceIndexSuffix(baseSuffix, workspaceId?)` | workspace_id 付きインデックスサフィックスを生成 |
| `buildVectorMetadata(scopeFields, record)` | workspace_id を除外したメタデータを構築 |
| `buildVectorWhere(where?)` | workspace_id を除外した検索フィルタを構築 |
| `extractWorkspaceId(data?)` | レコードや where から workspace_id を抽出 |

## 設定

### MetadataStoreConfig の拡張

```typescript
interface MetadataStoreConfig {
  provider: "inmemory" | "postgres" | "sqlite" | "dynamodb";
  ddl_mode: "create" | "validate";
  dsn?: string | null;        // DynamoDB の場合は未使用
  region?: string | null;     // AWS リージョン
  table_prefix?: string | null; // テーブル名プレフィックス（デフォルト: "memu"）
  endpoint?: string | null;   // DynamoDB Local 用エンドポイント
}
```

### VectorIndexConfig の拡張

```typescript
interface VectorIndexConfig {
  provider: "bruteforce" | "pgvector" | "s3vectors" | "none";
  dsn?: string | null;
  vector_bucket_name?: string | null; // S3 Vectors bucket 名
  index_prefix?: string | null;       // S3 Vectors index 名プレフィックス
  region?: string | null;             // AWS リージョン
  dimension?: number | null;          // embedding 次元数
}
```

### 使用例

```typescript
const service = new MemoryService({
  llm_profiles: { default: { api_key: "sk-..." } },
  database_config: {
    metadata_store: {
      provider: "dynamodb",
      ddl_mode: "create",
      region: "ap-northeast-1",
      table_prefix: "memu"
    },
    vector_index: {
      provider: "s3vectors",
      vector_bucket_name: "my-memu-vectors",
      index_prefix: "memu",
      region: "us-east-1",
      dimension: 1536
    }
  }
});
```

## ファイル構成

```
src/database/dynamodb/
  ├── dynamodb.ts              # DynamoDBStore クラス
  ├── base.ts                  # DynamoDB ヘルパー (scan, put, delete)
  ├── s3vectors.ts             # S3 Vectors ヘルパー (put, query, delete, ensureIndex)
  └── repositories/
      ├── resource_repo.ts
      ├── memory_item_repo.ts
      ├── memory_category_repo.ts
      └── category_item_repo.ts
```

## テスト戦略

- DynamoDB Client + S3 Vectors Client をモック化してユニットテスト
- 各リポジトリの CRUD + ベクトル検索をテスト
- `buildDatabase` ファクトリで `"dynamodb"` プロバイダが正しく解決されるテスト
- スコープフィルタリングのテスト
