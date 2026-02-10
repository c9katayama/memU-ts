import { describe, it, expect } from "vitest";
import { MemoryService, MultiAgentUserModel } from "../src/index.js";

const scopeA = {
  workspace_id: "ws-1",
  agent_id: "agent-a",
  channel_id: "channel-a",
  user_id: "user-a",
  memory_purpose: "knowledge"
};

const scopeB = {
  workspace_id: "ws-1",
  agent_id: "agent-b",
  channel_id: "channel-b",
  user_id: "user-b",
  memory_purpose: "knowledge"
};

const createService = (withCategories = false): MemoryService => {
  return new MemoryService({
    llm_profiles: { default: { api_key: "test-key" } },
    user_config: { model: MultiAgentUserModel },
    database_config: { metadata_store: { provider: "inmemory", ddl_mode: "create" } },
    memorize_config: {
      memory_types: ["profile"],
      memory_categories: withCategories ? [{ name: "preferences", description: "user preferences" }] : []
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
};

describe("CRUD scope guard", () => {
  it("update_memory_item は user スコープ未指定だと失敗する", async () => {
    const service = createService(false);
    const db = await (service as any)._get_database();
    const item = await db.memory_item_repo.createItem({
      memory_type: "profile",
      summary: "original",
      user_data: { ...scopeA }
    });

    await expect(
      service.update_memory_item({
        memory_id: item.id,
        memory_type: "event"
      })
    ).rejects.toThrow("user_scope_required");
  });

  it("update_memory_item は他スコープの item を更新できない", async () => {
    const service = createService(false);
    const db = await (service as any)._get_database();
    const item = await db.memory_item_repo.createItem({
      memory_type: "profile",
      summary: "original",
      user_data: { ...scopeA }
    });

    await expect(
      service.update_memory_item({
        memory_id: item.id,
        memory_type: "event",
        user: { ...scopeB }
      })
    ).rejects.toThrow("scope_mismatch:agent_id");
  });

  it("delete_memory_item は他スコープの item を削除できない", async () => {
    const service = createService(false);
    const db = await (service as any)._get_database();
    const item = await db.memory_item_repo.createItem({
      memory_type: "profile",
      summary: "original",
      user_data: { ...scopeA }
    });

    await expect(
      service.delete_memory_item({
        memory_id: item.id,
        user: { ...scopeB }
      })
    ).rejects.toThrow("scope_mismatch:agent_id");
  });

  it("一致する user スコープなら update_memory_item が成功する", async () => {
    const service = createService(false);
    const db = await (service as any)._get_database();
    const item = await db.memory_item_repo.createItem({
      memory_type: "profile",
      summary: "original",
      user_data: { ...scopeA }
    });

    const result = await service.update_memory_item({
      memory_id: item.id,
      memory_type: "event",
      user: { ...scopeA }
    });

    expect((result.memory_item as Record<string, unknown>).memory_type).toBe("event");
  });
});

describe("Workspace scope requirement", () => {
  it("retrieve は workspace_id が無い where を拒否する", async () => {
    const service = createService(false);
    await expect(
      service.retrieve({
        queries: [{ role: "user", content: { text: "hello" } }],
        where: { user_id: "user-a" }
      })
    ).rejects.toThrow("workspace_id_required_in_where");
  });

  it("list_memory_items は workspace_id が無い where を拒否する", async () => {
    const service = createService(false);
    await expect(
      service.list_memory_items({ agent_id: "agent-a" })
    ).rejects.toThrow("workspace_id_required_in_where");
  });
});

describe("Category initialization is isolated per scope", () => {
  it("同名カテゴリでもスコープごとに独立した category_id が割り当てられる", async () => {
    const service = createService(true);
    (service as any)._llm_clients.embedding = {
      chat_model: "mock-chat",
      embed_model: "mock-embed",
      async embed(inputs: string[]) {
        return inputs.map((_, idx) => [idx + 0.1, 1.0]);
      },
      async summarize(text: string) {
        return text;
      },
      async transcribe() {
        return "";
      },
      async vision() {
        return "";
      }
    };

    const ctx = (service as any)._get_context();
    const store = await (service as any)._get_database();
    const scopeCtxA = await (service as any)._ensure_categories_ready(ctx, store, scopeA);
    const scopeCtxB = await (service as any)._ensure_categories_ready(ctx, store, scopeB);

    expect(scopeCtxA.category_ids).toHaveLength(1);
    expect(scopeCtxB.category_ids).toHaveLength(1);
    expect(scopeCtxA.category_ids[0]).not.toBe(scopeCtxB.category_ids[0]);

    const categoriesA = await service.list_memory_categories({ workspace_id: scopeA.workspace_id, agent_id: scopeA.agent_id });
    const categoriesB = await service.list_memory_categories({ workspace_id: scopeB.workspace_id, agent_id: scopeB.agent_id });

    expect((categoriesA.categories as unknown[]).length).toBe(1);
    expect((categoriesB.categories as unknown[]).length).toBe(1);
  });
});
