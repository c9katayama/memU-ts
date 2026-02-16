/**
 * Lexical (softmatcha) integration: 約100件のテストケースで
 * softmatch あり/なしの結果差を検証する評価テスト。
 *
 * - 単体: lexical スコープのみでモックを使い、100ケースでマージ結果を検証（LLM 不要）。
 * - 統合: 1件は RAG + lexical の両方を使い、件数差を検証（MEMU_RUN_LLM_TESTS=1 時のみ）。
 */
import { describe, it, expect } from "vitest";
import path from "node:path";
import os from "node:os";
import { promises as fs } from "node:fs";
import { MemoryService, MultiAgentUserModel, MockLexicalClient } from "../src/index.js";
import { LEXICAL_EVALUATION_CASES, mockHitsForQuery } from "./lexical_evaluation_cases.js";

const apiKey = process.env.OPENAI_API_KEY;
const runLive = process.env.MEMU_RUN_LLM_TESTS === "1";

/* ================================================================== */
/*  Lexical-only scope: 100 cases (LLM 不要)                           */
/* ================================================================== */

describe("lexical softmatch evaluation (100 cases, no LLM)", () => {
  const mockClient = new MockLexicalClient((query: string, options?: { top_k?: number }) => {
    const topK = options?.top_k ?? 20;
    return mockHitsForQuery(query, topK);
  });

  it.each(LEXICAL_EVALUATION_CASES.map((c) => [c.id, c.query, c.expected_lexical_hits] as const))(
    "case %s: query \"%s\" → lexical scope returns items (expected min %i hits)",
    async (id, query, expectedMinHits) => {
      const service = new MemoryService({
        llm_profiles: { default: { api_key: "sk-dummy" } },
        database_config: { metadata_store: { provider: "inmemory", ddl_mode: "create" } },
        user_config: { model: MultiAgentUserModel },
        retrieve_config: {
          method: "rag",
          route_intention: false,
          sufficiency_check: false,
          category: { enabled: false, top_k: 0 },
          item: { enabled: true, top_k: 20 },
          resource: { enabled: false, top_k: 0 }
        },
        lexical_client: mockClient
      });

      const result = await service.retrieveMulti({
        queries: [{ role: "user", content: { text: query } }],
        scopes: [
          {
            label: "lexical",
            where: { workspace_id: "ws-eval" },
            weight: 1.0,
            lexical_backend: { base_url: "http://localhost:8765", top_k: 20 }
          }
        ],
        top_k: 25
      });

      expect(result.scopes_executed).toBe(1);
      expect(result.by_scope["lexical"]).toBeDefined();
      const items = result.items as Array<{ id: string; summary: string; score: number; _source_scope?: string }>;
      expect(items.length).toBeGreaterThanOrEqual(expectedMinHits);
      for (const item of items) {
        expect(item._source_scope).toBe("lexical");
        expect(item.id).toBeDefined();
        expect(item.summary).toBeDefined();
        expect(typeof item.score).toBe("number");
      }
      await service.close();
    }
  );

  it("merged items have _source_scope and lexical ids when only lexical scope", async () => {
    const service = new MemoryService({
      llm_profiles: { default: { api_key: "sk-dummy" } },
      database_config: { metadata_store: { provider: "inmemory", ddl_mode: "create" } },
      user_config: { model: MultiAgentUserModel },
      retrieve_config: {
        method: "rag",
        route_intention: false,
        sufficiency_check: false,
        category: { enabled: false, top_k: 0 },
        item: { enabled: true, top_k: 10 },
        resource: { enabled: false, top_k: 0 }
      },
      lexical_client: mockClient
    });

    const result = await service.retrieveMulti({
      queries: [{ role: "user", content: { text: "olympics gold medalist" } }],
      scopes: [
        {
          label: "lexical",
          where: { workspace_id: "ws-eval" },
          weight: 1.0,
          lexical_backend: { base_url: "http://localhost:8765", top_k: 10 }
        }
      ],
      top_k: 15
    });

    expect(result.items.length).toBeGreaterThan(0);
    expect(result.items.every((i: any) => i._source_scope === "lexical")).toBe(true);
    expect(result.items.some((i: any) => String(i.id).startsWith("lexical:"))).toBe(true);
    await service.close();
  });
});

/* ================================================================== */
/*  With vs without lexical: 同一クエリで RAG のみ vs RAG + lexical の件数比較 */
/* ================================================================== */

describe("lexical softmatch: with vs without (integration)", () => {
  it.skipIf(!apiKey || !runLive)(
    "retrieveMulti: RAG only vs RAG + lexical で lexical 追加時は件数が増える or 同数",
    async () => {
      const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "memu-lex-eval-"));
      try {
        const service = new MemoryService({
          llm_profiles: { default: { api_key: apiKey } },
          database_config: { metadata_store: { provider: "inmemory", ddl_mode: "create" } },
          user_config: { model: MultiAgentUserModel },
          memorize_config: { memory_types: ["profile", "knowledge"], memory_categories: [] },
          retrieve_config: {
            method: "rag",
            route_intention: false,
            sufficiency_check: false,
            category: { enabled: false, top_k: 0 },
            item: { enabled: true, top_k: 5 },
            resource: { enabled: false, top_k: 0 }
          },
          lexical_client: new MockLexicalClient((q, opts) => mockHitsForQuery(q, opts?.top_k ?? 10))
        });

        const seedFile = path.join(tmpDir, "seed.txt");
        await fs.writeFile(
          seedFile,
          "User likes olympics and gold medals. Team prefers mobile first design. Sprint velocity is 42.",
          "utf-8"
        );
        await service.memorize({
          resource_url: seedFile,
          modality: "text",
          user: { workspace_id: "ws-1", agent_id: "agent-1", memory_purpose: "knowledge" }
        });

        const query = "olympics gold medalist";
        const where = { workspace_id: "ws-1", agent_id: "agent-1" };

        const withoutLexical = await service.retrieveMulti({
          queries: [{ role: "user", content: { text: query } }],
          scopes: [{ label: "rag", where, weight: 1.0 }],
          top_k: 15
        });

        const withLexical = await service.retrieveMulti({
          queries: [{ role: "user", content: { text: query } }],
          scopes: [
            { label: "rag", where, weight: 1.0 },
            {
              label: "lexical",
              where: { workspace_id: "ws-1" },
              weight: 0.9,
              lexical_backend: { base_url: "http://localhost:8765", top_k: 10 }
            }
          ],
          top_k: 15
        });

        expect(withLexical.scopes_executed).toBe(2);
        expect(withLexical.items.length).toBeGreaterThanOrEqual(withoutLexical.items.length);
        const lexicalItems = withLexical.items.filter((i: any) => i._source_scope === "lexical");
        expect(lexicalItems.length).toBeGreaterThan(0);

        await service.close();
      } finally {
        await fs.rm(tmpDir, { recursive: true, force: true });
      }
    },
    60000
  );
});
