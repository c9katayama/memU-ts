import { describe, it, expect } from "vitest";
import path from "node:path";
import os from "node:os";
import { promises as fs } from "node:fs";
import { mergeRetrieveResults } from "../src/app/retrieve.js";
import { MemoryService, MultiAgentUserModel } from "../src/index.js";

const apiKey = process.env.OPENAI_API_KEY;
const runLive = process.env.MEMU_RUN_LLM_TESTS === "1";

/* ================================================================== */
/*  Unit tests — mergeRetrieveResults (LLM 不要)                       */
/* ================================================================== */

describe("mergeRetrieveResults (unit)", () => {
  it("単一スコープのアイテムをマージする", () => {
    const scopeResults = [
      {
        label: "agent",
        weight: 1.0,
        result: {
          categories: [],
          items: [
            { id: "item-1", summary: "Jazz fan", score: 0.9 },
            { id: "item-2", summary: "Coffee lover", score: 0.7 }
          ],
          resources: []
        }
      }
    ];
    const merged = mergeRetrieveResults(scopeResults, 10);
    expect(merged.items).toHaveLength(2);
    expect(merged.items[0].id).toBe("item-1");
    expect(merged.items[0].score).toBe(0.9);
    expect(merged.items[1].id).toBe("item-2");
    expect(merged.items[1].score).toBe(0.7);
  });

  it("複数スコープ（重複なし）のアイテムをマージし、weightを適用する", () => {
    const scopeResults = [
      {
        label: "agent",
        weight: 1.0,
        result: {
          categories: [],
          items: [{ id: "item-1", summary: "Jazz", score: 0.9 }],
          resources: []
        }
      },
      {
        label: "channel",
        weight: 0.8,
        result: {
          categories: [],
          items: [{ id: "item-2", summary: "Design discussion", score: 0.85 }],
          resources: []
        }
      }
    ];
    const merged = mergeRetrieveResults(scopeResults, 10);
    expect(merged.items).toHaveLength(2);
    // item-1: 0.9 * 1.0 = 0.9
    expect(merged.items[0].id).toBe("item-1");
    expect(merged.items[0].score).toBe(0.9);
    // item-2: 0.85 * 0.8 = 0.68
    expect(merged.items[1].id).toBe("item-2");
    expect(merged.items[1].score).toBeCloseTo(0.68);
  });

  it("同一IDの重複アイテムは、最大weightedスコアのものを保持する", () => {
    const scopeResults = [
      {
        label: "scope-a",
        weight: 1.0,
        result: {
          categories: [],
          items: [{ id: "item-1", summary: "Jazz", score: 0.5 }],
          resources: []
        }
      },
      {
        label: "scope-b",
        weight: 2.0,
        result: {
          categories: [],
          items: [{ id: "item-1", summary: "Jazz", score: 0.4 }],
          resources: []
        }
      }
    ];
    const merged = mergeRetrieveResults(scopeResults, 10);
    expect(merged.items).toHaveLength(1);
    // scope-a: 0.5 * 1.0 = 0.5, scope-b: 0.4 * 2.0 = 0.8 → scope-b wins
    expect(merged.items[0].score).toBeCloseTo(0.8);
    expect(merged.items[0]._source_scope).toBe("scope-b");
  });

  it("top_k でアイテム数を制限する", () => {
    const items = Array.from({ length: 20 }, (_, i) => ({
      id: `item-${i}`,
      summary: `Item ${i}`,
      score: 1.0 - i * 0.05
    }));
    const scopeResults = [
      { label: "test", weight: 1.0, result: { categories: [], items, resources: [] } }
    ];
    const merged = mergeRetrieveResults(scopeResults, 5);
    expect(merged.items).toHaveLength(5);
    expect(merged.items[0].id).toBe("item-0");
    expect(merged.items[4].id).toBe("item-4");
  });

  it("空の scopeResults を処理する", () => {
    const merged = mergeRetrieveResults([], 10);
    expect(merged.categories).toHaveLength(0);
    expect(merged.items).toHaveLength(0);
    expect(merged.resources).toHaveLength(0);
  });

  it("スコープ内の結果が空でもエラーにならない", () => {
    const scopeResults = [
      {
        label: "empty-scope",
        weight: 1.0,
        result: { categories: [], items: [], resources: [] }
      },
      {
        label: "has-data",
        weight: 1.0,
        result: {
          categories: [],
          items: [{ id: "item-1", summary: "Data", score: 0.9 }],
          resources: []
        }
      }
    ];
    const merged = mergeRetrieveResults(scopeResults, 10);
    expect(merged.items).toHaveLength(1);
    expect(merged.items[0].id).toBe("item-1");
  });

  it("id が無いアイテムはスキップする", () => {
    const scopeResults = [
      {
        label: "test",
        weight: 1.0,
        result: {
          categories: [],
          items: [
            { id: "item-1", summary: "Has ID", score: 0.9 },
            { summary: "No ID", score: 0.95 }
          ],
          resources: []
        }
      }
    ];
    const merged = mergeRetrieveResults(scopeResults, 10);
    expect(merged.items).toHaveLength(1);
    expect(merged.items[0].id).toBe("item-1");
  });

  it("score が無いアイテムは score=0 として扱う", () => {
    const scopeResults = [
      {
        label: "test",
        weight: 1.0,
        result: {
          categories: [],
          items: [
            { id: "item-1", summary: "With score", score: 0.5 },
            { id: "item-2", summary: "No score" }
          ],
          resources: []
        }
      }
    ];
    const merged = mergeRetrieveResults(scopeResults, 10);
    expect(merged.items).toHaveLength(2);
    expect(merged.items[0].id).toBe("item-1");
    expect(merged.items[0].score).toBe(0.5);
    expect(merged.items[1].id).toBe("item-2");
    expect(merged.items[1].score).toBe(0);
  });

  it("categories, items, resources をすべてマージする", () => {
    const scopeResults = [
      {
        label: "scope-a",
        weight: 1.0,
        result: {
          categories: [{ id: "cat-1", name: "preferences", score: 0.8 }],
          items: [{ id: "item-1", summary: "Jazz", score: 0.9 }],
          resources: [{ id: "res-1", url: "/file.txt", score: 0.7 }]
        }
      },
      {
        label: "scope-b",
        weight: 0.5,
        result: {
          categories: [{ id: "cat-2", name: "work", score: 0.9 }],
          items: [{ id: "item-2", summary: "Code", score: 0.85 }],
          resources: [{ id: "res-2", url: "/doc.md", score: 0.6 }]
        }
      }
    ];
    const merged = mergeRetrieveResults(scopeResults, 10);
    expect(merged.categories).toHaveLength(2);
    expect(merged.items).toHaveLength(2);
    expect(merged.resources).toHaveLength(2);
  });

  it("各アイテムに _source_scope が付与される", () => {
    const scopeResults = [
      {
        label: "agent-knowledge",
        weight: 1.0,
        result: {
          categories: [],
          items: [{ id: "item-1", summary: "Jazz", score: 0.9 }],
          resources: []
        }
      },
      {
        label: "channel-context",
        weight: 0.8,
        result: {
          categories: [],
          items: [{ id: "item-2", summary: "Design", score: 0.85 }],
          resources: []
        }
      }
    ];
    const merged = mergeRetrieveResults(scopeResults, 10);
    expect(merged.items[0]._source_scope).toBe("agent-knowledge");
    expect(merged.items[1]._source_scope).toBe("channel-context");
  });

  it("weight=0 のスコープのアイテムは score=0 になる", () => {
    const scopeResults = [
      {
        label: "zero-weight",
        weight: 0,
        result: {
          categories: [],
          items: [{ id: "item-1", summary: "Ignored", score: 0.99 }],
          resources: []
        }
      },
      {
        label: "normal",
        weight: 1.0,
        result: {
          categories: [],
          items: [{ id: "item-2", summary: "Normal", score: 0.5 }],
          resources: []
        }
      }
    ];
    const merged = mergeRetrieveResults(scopeResults, 10);
    expect(merged.items).toHaveLength(2);
    expect(merged.items[0].id).toBe("item-2");
    expect(merged.items[0].score).toBe(0.5);
    expect(merged.items[1].id).toBe("item-1");
    expect(merged.items[1].score).toBe(0);
  });

  it("result 内にフィールドが無い場合はスキップする", () => {
    const scopeResults = [
      {
        label: "partial",
        weight: 1.0,
        result: {
          items: [{ id: "item-1", summary: "Only items", score: 0.9 }]
          // categories, resources フィールドなし
        }
      }
    ];
    const merged = mergeRetrieveResults(scopeResults, 10);
    expect(merged.items).toHaveLength(1);
    expect(merged.categories).toHaveLength(0);
    expect(merged.resources).toHaveLength(0);
  });

  it("3つ以上のスコープをマージする", () => {
    const scopeResults = [
      {
        label: "agent",
        weight: 1.0,
        result: { categories: [], items: [{ id: "a1", summary: "Agent item", score: 0.9 }], resources: [] }
      },
      {
        label: "channel",
        weight: 0.8,
        result: { categories: [], items: [{ id: "c1", summary: "Channel item", score: 0.85 }], resources: [] }
      },
      {
        label: "user",
        weight: 0.6,
        result: { categories: [], items: [{ id: "u1", summary: "User item", score: 0.8 }], resources: [] }
      }
    ];
    const merged = mergeRetrieveResults(scopeResults, 10);
    expect(merged.items).toHaveLength(3);
    // a1: 0.9*1.0=0.9, c1: 0.85*0.8=0.68, u1: 0.8*0.6=0.48
    expect(merged.items[0].id).toBe("a1");
    expect(merged.items[0].score).toBe(0.9);
    expect(merged.items[1].id).toBe("c1");
    expect(merged.items[1].score).toBeCloseTo(0.68);
    expect(merged.items[2].id).toBe("u1");
    expect(merged.items[2].score).toBeCloseTo(0.48);
  });
});

/* ================================================================== */
/*  Unit tests — MultiAgentUserModel (LLM 不要)                        */
/* ================================================================== */

describe("MultiAgentUserModel (unit)", () => {
  it("必要なフィールドが定義されている", () => {
    expect(MultiAgentUserModel.fields).toContain("workspace_id");
    expect(MultiAgentUserModel.fields).toContain("agent_id");
    expect(MultiAgentUserModel.fields).toContain("channel_id");
    expect(MultiAgentUserModel.fields).toContain("user_id");
    expect(MultiAgentUserModel.fields).toContain("memory_purpose");
  });

  it("parse は workspace_id を必須として、指定されたフィールドを返す", () => {
    const input = {
      workspace_id: "ws-1",
      agent_id: "a",
      channel_id: "c",
      user_id: "u",
      memory_purpose: "knowledge"
    };
    const parsed = MultiAgentUserModel.parse(input);
    expect(parsed).toEqual(input);
  });

  it("parse は workspace_id が無いとエラー", () => {
    expect(() => MultiAgentUserModel.parse(null)).toThrow("workspace_id_required");
    expect(() => MultiAgentUserModel.parse(undefined)).toThrow("workspace_id_required");
    expect(() => MultiAgentUserModel.parse({ agent_id: "a" })).toThrow("workspace_id_required");
  });
});

/* ================================================================== */
/*  Integration tests — マルチスコープ memorize + retrieveMulti        */
/*  (OpenAI API Key + MEMU_RUN_LLM_TESTS=1 が必要)                    */
/* ================================================================== */

describe("retrieveMulti (integration)", () => {
  it.skipIf(!apiKey || !runLive)(
    "複数エージェント + チャネルの memorize → retrieveMulti でスコープ横断検索",
    async () => {
      const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "memu-multi-"));
      try {
        const service = new MemoryService({
          llm_profiles: { default: { api_key: apiKey } },
          database_config: { metadata_store: { provider: "inmemory", ddl_mode: "create" } },
          user_config: { model: MultiAgentUserModel },
          memorize_config: {
            memory_types: ["profile", "knowledge"],
            memory_categories: [] // カテゴリ無しで純粋にアイテム検索をテスト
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

        // --- Agent A (UXエキスパート) の知識を保存 ---
        const fileA = path.join(tmpDir, "agent_ux.txt");
        await fs.writeFile(
          fileA,
          "User prefers minimalist UI design. User likes jazz music and dark mode interfaces.",
          "utf-8"
        );
        await service.memorize({
          resource_url: fileA,
          modality: "text",
          user: { workspace_id: "ws-1", agent_id: "agent-ux", memory_purpose: "knowledge" }
        });

        // --- Agent B (PM) の知識を保存 ---
        const fileB = path.join(tmpDir, "agent_pm.txt");
        await fs.writeFile(
          fileB,
          "Sprint velocity is 42 points. Next release deadline is March 15th.",
          "utf-8"
        );
        await service.memorize({
          resource_url: fileB,
          modality: "text",
          user: { workspace_id: "ws-1", agent_id: "agent-pm", memory_purpose: "knowledge" }
        });

        // --- チャネル記憶（エージェント横断で共有）---
        const fileC = path.join(tmpDir, "channel_design.txt");
        await fs.writeFile(
          fileC,
          "Team decided to prioritize the dashboard redesign. Mobile first approach was agreed upon.",
          "utf-8"
        );
        await service.memorize({
          resource_url: fileC,
          modality: "text",
          user: { workspace_id: "ws-1", channel_id: "C-design", memory_purpose: "channel" }
        });

        // --- データ蓄積の確認 ---
        const db = service.database;
        const allItems = Object.values(db.items);
        expect(allItems.length).toBeGreaterThanOrEqual(4);

        // Agent A のアイテムに agent_id が付いている
        const agentAItems = allItems.filter((item: any) => item.agent_id === "agent-ux");
        expect(agentAItems.length).toBeGreaterThan(0);

        // Agent B のアイテムに agent_id が付いている
        const agentBItems = allItems.filter((item: any) => item.agent_id === "agent-pm");
        expect(agentBItems.length).toBeGreaterThan(0);

        // Channel のアイテムに channel_id が付いている
        const channelItems = allItems.filter((item: any) => item.channel_id === "C-design");
        expect(channelItems.length).toBeGreaterThan(0);

        // --- 単一スコープの retrieve でデータ分離を確認 ---
        const singleResult = await service.retrieve({
          queries: [{ role: "user", content: { text: "What is the sprint velocity?" } }],
          where: { workspace_id: "ws-1", agent_id: "agent-ux" }
        });
        const singleItems = (singleResult as any).items ?? [];
        // Agent UX のスコープには sprint velocity の情報がないので
        // Agent PM のデータは含まれないことを確認
        const hasPMData = singleItems.some(
          (item: any) => typeof item.summary === "string" && item.summary.toLowerCase().includes("sprint")
        );
        expect(hasPMData).toBe(false);

        // --- retrieveMulti: エージェント知識 + チャネルコンテキスト ---
        const multiResult = await service.retrieveMulti({
          queries: [{ role: "user", content: { text: "What is the design approach?" } }],
          scopes: [
            { label: "agent-knowledge", where: { workspace_id: "ws-1", agent_id: "agent-ux" }, weight: 1.0 },
            { label: "channel-context", where: { workspace_id: "ws-1", channel_id: "C-design" }, weight: 0.8 }
          ],
          top_k: 10
        });

        // 基本構造の確認
        expect(multiResult.scopes_executed).toBe(2);
        expect(multiResult.original_query).toBe("What is the design approach?");
        expect(multiResult.by_scope["agent-knowledge"]).toBeDefined();
        expect(multiResult.by_scope["channel-context"]).toBeDefined();

        // マージされたアイテムが存在する
        expect(multiResult.items.length).toBeGreaterThan(0);

        // Agent PM のデータは含まれない
        const hasAgentBData = multiResult.items.some(
          (item: any) =>
            typeof item.summary === "string" &&
            (item.summary.toLowerCase().includes("sprint") || item.summary.toLowerCase().includes("velocity"))
        );
        expect(hasAgentBData).toBe(false);

        // 各アイテムに _source_scope が付いている
        for (const item of multiResult.items) {
          expect(["agent-knowledge", "channel-context"]).toContain(item._source_scope);
        }

        // --- retrieveMulti: 3スコープ ---
        const tripleResult = await service.retrieveMulti({
          queries: [{ role: "user", content: { text: "Tell me about the project" } }],
          scopes: [
            { label: "agent-ux", where: { workspace_id: "ws-1", agent_id: "agent-ux" }, weight: 1.0 },
            { label: "agent-pm", where: { workspace_id: "ws-1", agent_id: "agent-pm" }, weight: 1.0 },
            { label: "channel", where: { workspace_id: "ws-1", channel_id: "C-design" }, weight: 0.8 }
          ],
          top_k: 15
        });

        expect(tripleResult.scopes_executed).toBe(3);
        expect(Object.keys(tripleResult.by_scope)).toHaveLength(3);
        // 3つのスコープからのデータが含まれる
        const sourceScopes = new Set(tripleResult.items.map((item: any) => item._source_scope));
        // 少なくとも2つ以上のスコープからデータが来ているはず
        expect(sourceScopes.size).toBeGreaterThanOrEqual(2);

        await service.close();
      } finally {
        await fs.rm(tmpDir, { recursive: true, force: true });
      }
    },
    120000
  );

  it.skipIf(!apiKey || !runLive)(
    "retrieveMulti のエラーハンドリング",
    async () => {
      const service = new MemoryService({
        llm_profiles: { default: { api_key: apiKey } },
        database_config: { metadata_store: { provider: "inmemory", ddl_mode: "create" } },
        user_config: { model: MultiAgentUserModel },
        memorize_config: { memory_types: ["profile"], memory_categories: [] },
        retrieve_config: {
          method: "rag",
          route_intention: false,
          sufficiency_check: false,
          category: { enabled: false, top_k: 0 },
          item: { enabled: true, top_k: 5 },
          resource: { enabled: false, top_k: 0 }
        }
      });

      // 空のクエリ
      await expect(
        service.retrieveMulti({
          queries: [],
          scopes: [{ where: { workspace_id: "ws-1", agent_id: "a" } }]
        })
      ).rejects.toThrow("empty_queries");

      // 空のスコープ
      await expect(
        service.retrieveMulti({
          queries: [{ role: "user", content: { text: "test" } }],
          scopes: []
        })
      ).rejects.toThrow("empty_scopes");

      await service.close();
    },
    30000
  );

  it.skipIf(!apiKey || !runLive)(
    "memory_purpose でフィルタリングできる",
    async () => {
      const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "memu-purpose-"));
      try {
        const service = new MemoryService({
          llm_profiles: { default: { api_key: apiKey } },
          database_config: { metadata_store: { provider: "inmemory", ddl_mode: "create" } },
          user_config: { model: MultiAgentUserModel },
          memorize_config: { memory_types: ["profile"], memory_categories: [] },
          retrieve_config: {
            method: "rag",
            route_intention: false,
            sufficiency_check: false,
            category: { enabled: false, top_k: 0 },
            item: { enabled: true, top_k: 5 },
            resource: { enabled: false, top_k: 0 }
          }
        });

        // ロール記憶
        const roleFile = path.join(tmpDir, "role.txt");
        await fs.writeFile(roleFile, "You are a UX expert specializing in mobile design.", "utf-8");
        await service.memorize({
          resource_url: roleFile,
          modality: "text",
          user: { workspace_id: "ws-1", agent_id: "agent-ux", memory_purpose: "role" }
        });

        // 知識記憶
        const knowledgeFile = path.join(tmpDir, "knowledge.txt");
        await fs.writeFile(knowledgeFile, "Touch targets should be at least 44px for mobile devices.", "utf-8");
        await service.memorize({
          resource_url: knowledgeFile,
          modality: "text",
          user: { workspace_id: "ws-1", agent_id: "agent-ux", memory_purpose: "knowledge" }
        });

        // memory_purpose: "role" でフィルタ
        const roleResult = await service.retrieve({
          queries: [{ role: "user", content: { text: "What is your expertise?" } }],
          where: { workspace_id: "ws-1", agent_id: "agent-ux", memory_purpose: "role" }
        });
        const roleItems = (roleResult as any).items ?? [];

        // memory_purpose: "knowledge" でフィルタ
        const knowledgeResult = await service.retrieve({
          queries: [{ role: "user", content: { text: "What is your expertise?" } }],
          where: { workspace_id: "ws-1", agent_id: "agent-ux", memory_purpose: "knowledge" }
        });
        const knowledgeItems = (knowledgeResult as any).items ?? [];

        // ロールとナレッジは異なるアイテムのはず
        const roleIds = new Set(roleItems.map((item: any) => item.id));
        const knowledgeIds = new Set(knowledgeItems.map((item: any) => item.id));
        // 重複がないことを確認
        for (const id of roleIds) {
          expect(knowledgeIds.has(id)).toBe(false);
        }

        await service.close();
      } finally {
        await fs.rm(tmpDir, { recursive: true, force: true });
      }
    },
    120000
  );
});
