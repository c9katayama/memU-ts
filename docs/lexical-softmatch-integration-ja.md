# Lexical（Soft Pattern）検索の組み込み

## 概要

`retrieveMulti` に **lexical スコープ** を追加し、外部の lexical 検索サービス（例: [softmatcha2](https://github.com/softmatcha/softmatcha2) をマイクロサービス化したもの）と組み合わせて、表記ゆれ・typo に強い検索結果を得られます。

- **別プロセス/マイクロサービス化**: lexical 検索は HTTP で別サービスを呼び出す想定です。
- **softmatch あり/なし**: 同じクエリで「RAG のみ」と「RAG + lexical」を比較するテストが約100件あります。

## 使い方

### 1. スコープに `lexical_backend` を指定する

```typescript
const result = await service.retrieveMulti({
  queries: [{ role: "user", content: { text: "olympics gold medalist" } }],
  scopes: [
    { label: "knowledge", where: { workspace_id: "ws", agent_id: "agent-ux" }, weight: 1.0 },
    {
      label: "lexical",
      where: { workspace_id: "ws" },
      weight: 0.9,
      lexical_backend: {
        base_url: "http://localhost:8765",
        index_id: "corpus",
        top_k: 20
      }
    }
  ],
  top_k: 15
});
```

`lexical_backend` を付けたスコープでは、memU-ts の `retrieve()` は呼ばれず、指定した `base_url` の検索 API にクエリが送られます。

### 2. マイクロサービスの API 契約

Lexical サービスは次の形式を期待します。

- **リクエスト**: `GET {base_url}/search?q={query}&top_k={top_k}&index_id={index_id}`（任意）
- **レスポンス**: `{ "items": [ { "string": "マッチしたフレーズ", "score": 0.0～100.0, "count": 件数 } ] }`

スコアは 0–1 に正規化され、`id` / `summary` / `score` に変換して RAG 結果とマージされます。

### 3. テスト用モック

LLM を使わない単体テストでは `MockLexicalClient` を注入できます。

```typescript
import { MemoryService, MockLexicalClient } from "memU-ts";

const mockClient = new MockLexicalClient((query, options) => {
  return [
    { id: "lexical:0:0:phrase", summary: "matched phrase", score: 0.95 }
  ];
});

const service = new MemoryService({
  // ...
  lexical_client: mockClient
});
```

## 評価テスト（softmatch あり/なし）

- **100件のケース**（`tests/lexical_evaluation_cases.ts`）: クエリと期待ヒット数。lexical スコープのみでモックを使い、マージ結果を検証（LLM 不要）。
- **統合 1 件**: RAG のみ vs RAG + lexical で、lexical 追加時に件数が増える（または同数）ことを検証。`MEMU_RUN_LLM_TESTS=1` と OpenAI API キーが必要。

実行:

```bash
npm test
# 統合テストも含める場合
MEMU_RUN_LLM_TESTS=1 OPENAI_API_KEY=sk-... npm test
```

## 結果の見方

- **softmatch なし**: lexical スコープを付けない場合。RAG のみの結果。
- **softmatch あり**: lexical スコープを付けた場合。RAG 結果と lexical 結果が `weight` で重み付けされ、`id` で重複排除されたうえで `top_k` 件にマージされます。各アイテムの `_source_scope` で「rag」か「lexical」を判別できます。

## 評価結果（テスト実行サマリ）

- **lexical のみスコープ（100ケース）**: 全件パス。クエリごとにモックが返すヒット数と、`retrieveMulti` のマージ結果（件数・`_source_scope`）が一致することを確認。
- **RAG + lexical 統合**: `MEMU_RUN_LLM_TESTS=1` 時、RAG のみより「RAG + lexical」の方が取得件数が増える（または同数）ことを 1 件で検証。

実行コマンドと全件パス例:

```bash
npm test
# → Test Files  7 passed | 1 skipped
#    Tests  151 passed | 5 skipped
```

## ライセンス・注意

- softmatcha2 本体のライセンスはリポジトリで未明記のため、コードの直接取り込みは行っていません。HTTP で別プロセス/別サービスとして利用する構成です。
- 本機能は lexical サービスが未設定でも動作し、`lexical_backend` を付けないスコープは従来どおり `retrieve()` のみです。
