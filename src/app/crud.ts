import { WorkflowStep, type WorkflowState } from "../workflow/step.js";
import type { Database } from "../database/interfaces.js";
import type { Context } from "./memorize.js";
import type { MemoryType } from "../database/models.js";
import { CATEGORY_PATCH_PROMPT } from "../prompts/category_patch/index.js";

export class CRUDMixin {
  declare _run_workflow: (name: string, state: WorkflowState) => Promise<WorkflowState>;
  declare _get_context: () => Context;
  declare _get_database: () => Promise<Database>;
  declare _get_step_llm_client: (stepContext: Record<string, unknown> | null) => any;
  declare _get_step_embedding_client: (stepContext: Record<string, unknown> | null) => any;
  declare _get_llm_client: (profile?: string | null, stepContext?: Record<string, unknown> | null) => any;
  declare _model_dump_without_embeddings: (obj: any) => Record<string, unknown>;
  declare _extract_json_blob: (raw: string) => string;
  declare _escape_prompt_value: (value: string) => string;
  declare user_model: { fields: string[]; parse(input?: Record<string, unknown> | null): Record<string, unknown> };

  private _require_user_scope(user: Record<string, unknown> | null | undefined): Record<string, unknown> {
    if (!user) {
      throw new Error("user_scope_required");
    }
    if (typeof user.workspace_id !== "string" || !user.workspace_id.trim()) {
      throw new Error("workspace_id_required");
    }
    return user;
  }

  private _assert_item_scope_matches(item: Record<string, unknown>, userScope: Record<string, unknown>): void {
    for (const field of this.user_model.fields ?? []) {
      if (!Object.prototype.hasOwnProperty.call(userScope, field)) {
        continue;
      }
      if (item[field] !== userScope[field]) {
        throw new Error(`scope_mismatch:${field}`);
      }
    }
  }

  async list_memory_items(where?: Record<string, unknown> | null): Promise<Record<string, unknown>> {
    const ctx = this._get_context();
    const store = await this._get_database();
    const whereFilters = this._normalize_where(where ?? undefined);
    const state: WorkflowState = { ctx, store, where: whereFilters };
    const result = await this._run_workflow("crud_list_memory_items", state);
    const response = result.response as Record<string, unknown> | undefined;
    if (!response) {
      throw new Error("List memory items workflow failed to produce a response");
    }
    return response;
  }

  async list_memory_categories(where?: Record<string, unknown> | null): Promise<Record<string, unknown>> {
    const ctx = this._get_context();
    const store = await this._get_database();
    const whereFilters = this._normalize_where(where ?? undefined);
    const state: WorkflowState = { ctx, store, where: whereFilters };
    const result = await this._run_workflow("crud_list_memory_categories", state);
    const response = result.response as Record<string, unknown> | undefined;
    if (!response) {
      throw new Error("List memory categories workflow failed to produce a response");
    }
    return response;
  }

  async clear_memory(where?: Record<string, unknown> | null): Promise<Record<string, unknown>> {
    const ctx = this._get_context();
    const store = await this._get_database();
    const whereFilters = this._normalize_where(where ?? undefined);
    const state: WorkflowState = { ctx, store, where: whereFilters };
    const result = await this._run_workflow("crud_clear_memory", state);
    const response = result.response as Record<string, unknown> | undefined;
    if (!response) {
      throw new Error("Clear memory workflow failed to produce a response");
    }
    return response;
  }

  _build_list_memory_items_workflow(): WorkflowStep[] {
    return [
      new WorkflowStep({
        step_id: "list_memory_items",
        role: "read_memories",
        handler: this._crud_list_memory_items.bind(this),
        requires: new Set(["ctx", "store", "where"]),
        produces: new Set(["items"]),
        capabilities: new Set(["db"])
      }),
      new WorkflowStep({
        step_id: "build_response",
        role: "emit",
        handler: this._crud_build_list_items_response.bind(this),
        requires: new Set(["items", "ctx", "store"]),
        produces: new Set(["response"]),
        capabilities: new Set()
      })
    ];
  }

  static _list_list_memories_initial_keys(): Set<string> {
    return new Set(["ctx", "store", "where"]);
  }

  _build_list_memory_categories_workflow(): WorkflowStep[] {
    return [
      new WorkflowStep({
        step_id: "list_memory_categories",
        role: "read_categories",
        handler: this._crud_list_memory_categories.bind(this),
        requires: new Set(["ctx", "store", "where"]),
        produces: new Set(["categories"]),
        capabilities: new Set(["db"])
      }),
      new WorkflowStep({
        step_id: "build_response",
        role: "emit",
        handler: this._crud_build_list_categories_response.bind(this),
        requires: new Set(["categories", "ctx", "store"]),
        produces: new Set(["response"]),
        capabilities: new Set()
      })
    ];
  }

  _build_clear_memory_workflow(): WorkflowStep[] {
    return [
      new WorkflowStep({
        step_id: "clear_memory_categories",
        role: "delete_memories",
        handler: this._crud_clear_memory_categories.bind(this),
        requires: new Set(["ctx", "store", "where"]),
        produces: new Set(["deleted_categories"]),
        capabilities: new Set(["db"])
      }),
      new WorkflowStep({
        step_id: "clear_memory_items",
        role: "delete_memories",
        handler: this._crud_clear_memory_items.bind(this),
        requires: new Set(["ctx", "store", "where"]),
        produces: new Set(["deleted_items"]),
        capabilities: new Set(["db"])
      }),
      new WorkflowStep({
        step_id: "clear_memory_resources",
        role: "delete_memories",
        handler: this._crud_clear_memory_resources.bind(this),
        requires: new Set(["ctx", "store", "where"]),
        produces: new Set(["deleted_resources"]),
        capabilities: new Set(["db"])
      }),
      new WorkflowStep({
        step_id: "build_response",
        role: "emit",
        handler: this._crud_build_clear_memory_response.bind(this),
        requires: new Set(["ctx", "store", "deleted_categories", "deleted_items", "deleted_resources"]),
        produces: new Set(["response"]),
        capabilities: new Set()
      })
    ];
  }

  static _list_clear_memories_initial_keys(): Set<string> {
    return new Set(["ctx", "store", "where"]);
  }

  _normalize_where(where?: Record<string, unknown>): Record<string, unknown> {
    const validFields = new Set(this.user_model.fields ?? []);
    const requiresWorkspace = validFields.has("workspace_id");
    if (!where) {
      if (requiresWorkspace) {
        throw new Error("workspace_id_required_in_where");
      }
      return {};
    }
    const cleaned: Record<string, unknown> = {};
    for (const [rawKey, value] of Object.entries(where)) {
      if (value == null) continue;
      const field = rawKey.split("__", 1)[0];
      if (!validFields.has(field)) {
        throw new Error(`Unknown filter field '${field}' for current user scope`);
      }
      cleaned[rawKey] = value;
    }
    if (requiresWorkspace) {
      const workspace = cleaned.workspace_id;
      if (typeof workspace !== "string" || !workspace.trim()) {
        throw new Error("workspace_id_required_in_where");
      }
      cleaned.workspace_id = workspace.trim();
    }
    return cleaned;
  }

  private async _crud_list_memory_items(state: WorkflowState): Promise<WorkflowState> {
    const whereFilters = (state.where as Record<string, unknown>) ?? {};
    const store = state.store as Database;
    const items = await store.memory_item_repo.listItems(whereFilters);
    return { ...state, items };
  }

  private async _crud_list_memory_categories(state: WorkflowState): Promise<WorkflowState> {
    const whereFilters = (state.where as Record<string, unknown>) ?? {};
    const store = state.store as Database;
    const categories = await store.memory_category_repo.listCategories(whereFilters);
    return { ...state, categories };
  }

  private _crud_build_list_items_response(state: WorkflowState): WorkflowState {
    const items = state.items as Record<string, any>;
    const itemsList = Object.values(items).map((item) => this._model_dump_without_embeddings(item));
    return { ...state, response: { items: itemsList } };
  }

  private _crud_build_list_categories_response(state: WorkflowState): WorkflowState {
    const categories = state.categories as Record<string, any>;
    const categoriesList = Object.values(categories).map((cat) => this._model_dump_without_embeddings(cat));
    return { ...state, response: { categories: categoriesList } };
  }

  private async _crud_clear_memory_categories(state: WorkflowState): Promise<WorkflowState> {
    const whereFilters = (state.where as Record<string, unknown>) ?? {};
    const store = state.store as Database;
    const deleted = await store.memory_category_repo.clearCategories(whereFilters);
    return { ...state, deleted_categories: deleted };
  }

  private async _crud_clear_memory_items(state: WorkflowState): Promise<WorkflowState> {
    const whereFilters = (state.where as Record<string, unknown>) ?? {};
    const store = state.store as Database;
    const deleted = await store.memory_item_repo.clearItems(whereFilters);
    return { ...state, deleted_items: deleted };
  }

  private async _crud_clear_memory_resources(state: WorkflowState): Promise<WorkflowState> {
    const whereFilters = (state.where as Record<string, unknown>) ?? {};
    const store = state.store as Database;
    const deleted = await store.resource_repo.clearResources(whereFilters);
    return { ...state, deleted_resources: deleted };
  }

  private _crud_build_clear_memory_response(state: WorkflowState): WorkflowState {
    const deletedCategories = state.deleted_categories as Record<string, any>;
    const deletedItems = state.deleted_items as Record<string, any>;
    const deletedResources = state.deleted_resources as Record<string, any>;
    const response = {
      deleted_categories: Object.values(deletedCategories ?? {}).map((cat) => this._model_dump_without_embeddings(cat)),
      deleted_items: Object.values(deletedItems ?? {}).map((item) => this._model_dump_without_embeddings(item)),
      deleted_resources: Object.values(deletedResources ?? {}).map((res) => this._model_dump_without_embeddings(res))
    };
    return { ...state, response };
  }

  async create_memory_item(params: {
    memory_type: MemoryType;
    memory_content: string;
    memory_categories: string[];
    user?: Record<string, unknown> | null;
  }): Promise<Record<string, unknown>> {
    const ctx = this._get_context();
    const store = await this._get_database();
    const userScope = this._require_user_scope(params.user ? this.user_model.parse(params.user) : null);
    const scopeCtx = await (this as any)._ensure_categories_ready(ctx, store, userScope);
    const state: WorkflowState = {
      memory_payload: {
        type: params.memory_type,
        content: params.memory_content,
        categories: params.memory_categories
      },
      ctx,
      store,
      category_ids: [...scopeCtx.category_ids],
      user: userScope
    };
    const result = await this._run_workflow("patch_create", state);
    const response = result.response as Record<string, unknown> | undefined;
    if (!response) {
      throw new Error("Create memory item workflow failed to produce a response");
    }
    return response;
  }

  async update_memory_item(params: {
    memory_id: string;
    memory_type?: MemoryType | null;
    memory_content?: string | null;
    memory_categories?: string[] | null;
    user?: Record<string, unknown> | null;
  }): Promise<Record<string, unknown>> {
    if (params.memory_type == null && params.memory_content == null && params.memory_categories == null) {
      throw new Error("At least one of memory type, memory content, or memory categories is required for UPDATE operation");
    }
    const ctx = this._get_context();
    const store = await this._get_database();
    const userScope = this._require_user_scope(params.user ? this.user_model.parse(params.user) : null);
    const scopeCtx = await (this as any)._ensure_categories_ready(ctx, store, userScope);
    const state: WorkflowState = {
      memory_id: params.memory_id,
      memory_payload: {
        type: params.memory_type,
        content: params.memory_content,
        categories: params.memory_categories
      },
      ctx,
      store,
      category_ids: [...scopeCtx.category_ids],
      user: userScope
    };
    const result = await this._run_workflow("patch_update", state);
    const response = result.response as Record<string, unknown> | undefined;
    if (!response) {
      throw new Error("Update memory item workflow failed to produce a response");
    }
    return response;
  }

  async delete_memory_item(params: { memory_id: string; user?: Record<string, unknown> | null }): Promise<Record<string, unknown>> {
    const ctx = this._get_context();
    const store = await this._get_database();
    const userScope = this._require_user_scope(params.user ? this.user_model.parse(params.user) : null);
    const scopeCtx = await (this as any)._ensure_categories_ready(ctx, store, userScope);
    const state: WorkflowState = {
      memory_id: params.memory_id,
      ctx,
      store,
      category_ids: [...scopeCtx.category_ids],
      user: userScope
    };
    const result = await this._run_workflow("patch_delete", state);
    const response = result.response as Record<string, unknown> | undefined;
    if (!response) {
      throw new Error("Delete memory item workflow failed to produce a response");
    }
    return response;
  }

  _build_create_memory_item_workflow(): WorkflowStep[] {
    return [
      new WorkflowStep({
        step_id: "create_memory_item",
        role: "patch",
        handler: this._patch_create_memory_item.bind(this),
        requires: new Set(["memory_payload", "ctx", "store", "user"]),
        produces: new Set(["memory_item", "category_updates"]),
        capabilities: new Set(["db", "llm"]),
        config: { embed_llm_profile: "embedding" }
      }),
      new WorkflowStep({
        step_id: "persist_index",
        role: "persist",
        handler: this._patch_persist_and_index.bind(this),
        requires: new Set(["category_updates", "ctx", "store"]),
        produces: new Set(["categories"]),
        capabilities: new Set(["db", "llm"]),
        config: { chat_llm_profile: "default" }
      }),
      new WorkflowStep({
        step_id: "build_response",
        role: "emit",
        handler: this._patch_build_response.bind(this),
        requires: new Set(["memory_item", "category_updates", "ctx", "store"]),
        produces: new Set(["response"]),
        capabilities: new Set()
      })
    ];
  }

  static _list_create_memory_item_initial_keys(): Set<string> {
    return new Set(["memory_payload", "ctx", "store", "user"]);
  }

  _build_update_memory_item_workflow(): WorkflowStep[] {
    return [
      new WorkflowStep({
        step_id: "update_memory_item",
        role: "patch",
        handler: this._patch_update_memory_item.bind(this),
        requires: new Set(["memory_id", "memory_payload", "ctx", "store", "user"]),
        produces: new Set(["memory_item", "category_updates"]),
        capabilities: new Set(["db", "llm"]),
        config: { embed_llm_profile: "embedding" }
      }),
      new WorkflowStep({
        step_id: "persist_index",
        role: "persist",
        handler: this._patch_persist_and_index.bind(this),
        requires: new Set(["category_updates", "ctx", "store"]),
        produces: new Set(["categories"]),
        capabilities: new Set(["db", "llm"]),
        config: { chat_llm_profile: "default" }
      }),
      new WorkflowStep({
        step_id: "build_response",
        role: "emit",
        handler: this._patch_build_response.bind(this),
        requires: new Set(["memory_item", "category_updates", "ctx", "store"]),
        produces: new Set(["response"]),
        capabilities: new Set()
      })
    ];
  }

  static _list_update_memory_item_initial_keys(): Set<string> {
    return new Set(["memory_id", "memory_payload", "ctx", "store", "user"]);
  }

  _build_delete_memory_item_workflow(): WorkflowStep[] {
    return [
      new WorkflowStep({
        step_id: "delete_memory_item",
        role: "patch",
        handler: this._patch_delete_memory_item.bind(this),
        requires: new Set(["memory_id", "ctx", "store", "user"]),
        produces: new Set(["memory_item", "category_updates"]),
        capabilities: new Set(["db"])
      }),
      new WorkflowStep({
        step_id: "persist_index",
        role: "persist",
        handler: this._patch_persist_and_index.bind(this),
        requires: new Set(["category_updates", "ctx", "store"]),
        produces: new Set(["categories"]),
        capabilities: new Set(["db", "llm"]),
        config: { chat_llm_profile: "default" }
      }),
      new WorkflowStep({
        step_id: "build_response",
        role: "emit",
        handler: this._patch_build_response.bind(this),
        requires: new Set(["memory_item", "category_updates", "ctx", "store"]),
        produces: new Set(["response"]),
        capabilities: new Set()
      })
    ];
  }

  static _list_delete_memory_item_initial_keys(): Set<string> {
    return new Set(["memory_id", "ctx", "store", "user"]);
  }

  private async _patch_create_memory_item(state: WorkflowState, stepContext: any): Promise<WorkflowState> {
    const memoryPayload = state.memory_payload as any;
    const ctx = state.ctx as Context;
    const store = state.store as Database;
    const user = state.user as Record<string, unknown> | null;
    const categoryUpdates: Record<string, [string | null, string | null]> = {};
    const contentEmbedding = (await this._get_step_embedding_client(stepContext).embed([memoryPayload.content]))[0];
    const item = await store.memory_item_repo.createItem({
      memory_type: memoryPayload.type,
      summary: memoryPayload.content,
      embedding: contentEmbedding,
      user_data: { ...(user ?? {}) }
    });
    const mappedCatIds = (this as any)._map_category_names_to_ids(memoryPayload.categories ?? [], ctx);
    for (const cid of mappedCatIds) {
      await store.category_item_repo.linkItemCategory(item.id, cid, { ...(user ?? {}) });
      categoryUpdates[cid] = [null, memoryPayload.content];
    }
    return { ...state, memory_item: item, category_updates: categoryUpdates };
  }

  private async _patch_update_memory_item(state: WorkflowState, stepContext: any): Promise<WorkflowState> {
    const memoryId = state.memory_id as string;
    const payload = state.memory_payload as any;
    const ctx = state.ctx as Context;
    const store = state.store as Database;
    const user = state.user as Record<string, unknown> | null;
    const categoryUpdates: Record<string, [string | null, string | null]> = {};
    const item = await store.memory_item_repo.getItem(memoryId);
    if (!item) throw new Error(`Memory item with id ${memoryId} not found`);
    const userScope = this._require_user_scope(user);
    this._assert_item_scope_matches(item as Record<string, unknown>, userScope);
    const oldContent = item.summary;
    const oldItemCategories = await store.category_item_repo.getItemCategories(memoryId);
    const mappedOldCatIds = oldItemCategories.map((cat) => cat.category_id);
    let contentEmbedding: number[] | null = null;
    if (payload.content) {
      contentEmbedding = (await this._get_step_embedding_client(stepContext).embed([payload.content]))[0];
    }
    let updatedItem = item;
    if (payload.type || payload.content) {
      updatedItem = await store.memory_item_repo.updateItem({
        item_id: memoryId,
        memory_type: payload.type ?? undefined,
        summary: payload.content ?? undefined,
        embedding: contentEmbedding ?? undefined
      });
    }
    const mappedNewCatIds = (this as any)._map_category_names_to_ids(payload.categories ?? [], ctx) as string[];
    const catsToRemove = new Set<string>(mappedOldCatIds.filter((id) => !mappedNewCatIds.includes(id)));
    const catsToAdd = new Set<string>(mappedNewCatIds.filter((id) => !mappedOldCatIds.includes(id)));
    for (const cid of catsToRemove) {
      await store.category_item_repo.unlinkItemCategory(memoryId, cid);
      categoryUpdates[cid] = [oldContent, null];
    }
    for (const cid of catsToAdd) {
      await store.category_item_repo.linkItemCategory(memoryId, cid, { ...(user ?? {}) });
      categoryUpdates[cid] = [null, updatedItem.summary];
    }
    if (payload.content) {
      for (const cid of mappedOldCatIds.filter((id) => mappedNewCatIds.includes(id))) {
        categoryUpdates[cid] = [oldContent, updatedItem.summary];
      }
    }
    return { ...state, memory_item: updatedItem, category_updates: categoryUpdates };
  }

  private async _patch_delete_memory_item(state: WorkflowState): Promise<WorkflowState> {
    const memoryId = state.memory_id as string;
    const store = state.store as Database;
    const categoryUpdates: Record<string, [string | null, string | null]> = {};
    const item = await store.memory_item_repo.getItem(memoryId);
    if (!item) throw new Error(`Memory item with id ${memoryId} not found`);
    const user = state.user as Record<string, unknown> | null;
    const userScope = this._require_user_scope(user);
    this._assert_item_scope_matches(item as Record<string, unknown>, userScope);
    const itemCategories = await store.category_item_repo.getItemCategories(memoryId);
    for (const cat of itemCategories) {
      categoryUpdates[cat.category_id] = [item.summary, null];
    }
    await store.memory_item_repo.deleteItem(memoryId);
    return { ...state, memory_item: item, category_updates: categoryUpdates };
  }

  private async _patch_persist_and_index(state: WorkflowState, stepContext: any): Promise<WorkflowState> {
    const llmClient = this._get_step_llm_client(stepContext);
    await this._patch_category_summaries(state.category_updates as any, state.ctx as Context, state.store as Database, llmClient);
    return state;
  }

  private _patch_build_response(state: WorkflowState): WorkflowState {
    const store = state.store as Database;
    const item = this._model_dump_without_embeddings(state.memory_item as any);
    const categoryUpdateIds = Object.keys(state.category_updates as any ?? {});
    const categoryUpdates = categoryUpdateIds
      .map((cid) => (store.memory_category_repo as any).categories?.[cid])
      .filter(Boolean)
      .map((cat: any) => this._model_dump_without_embeddings(cat));
    const response = { memory_item: item, category_updates: categoryUpdates };
    return { ...state, response };
  }

  private async _patch_category_summaries(
    updates: Record<string, [string | null, string | null]>,
    ctx: Context,
    store: Database,
    llmClient?: any
  ): Promise<void> {
    if (!updates || Object.keys(updates).length === 0) return;
    const tasks: Array<Promise<string>> = [];
    const targetIds: string[] = [];
    const client = llmClient ?? this._get_llm_client();
    for (const [cid, [contentBefore, contentAfter]] of Object.entries(updates)) {
      const cat = (store.memory_category_repo as any).categories?.[cid];
      if (!cat || (!contentBefore && !contentAfter)) continue;
      const prompt = this._build_category_patch_prompt({ category: cat, content_before: contentBefore, content_after: contentAfter });
      tasks.push(client.summarize(prompt, { system_prompt: null }));
      targetIds.push(cid);
    }
    const patches = await Promise.all(tasks);
    for (let idx = 0; idx < targetIds.length; idx += 1) {
      const cid = targetIds[idx];
      const patch = patches[idx];
      const [needUpdate, summary] = this._parse_category_patch_response(patch);
      if (!needUpdate) continue;
      await store.memory_category_repo.updateCategory({ category_id: cid, summary: summary.trim() });
    }
  }

  private _build_category_patch_prompt(params: { category: any; content_before?: string | null; content_after?: string | null }): string {
    let updateContent = "";
    if (params.content_before && params.content_after) {
      updateContent = ["The memory content before:", params.content_before, "The memory content after:", params.content_after].join("\n");
    } else if (params.content_before) {
      updateContent = ["This memory content is discarded:", params.content_before].join("\n");
    } else if (params.content_after) {
      updateContent = ["This memory content is newly added:", params.content_after].join("\n");
    }
    const originalContent = params.category.summary ?? "";
    return CATEGORY_PATCH_PROMPT
      .replaceAll("{category}", this._escape_prompt_value(params.category.name))
      .replaceAll("{original_content}", this._escape_prompt_value(originalContent))
      .replaceAll("{update_content}", this._escape_prompt_value(updateContent));
  }

  private _parse_category_patch_response(response: string): [boolean, string] {
    try {
      const data = JSON.parse(response);
      if (!data || typeof data !== "object") return [false, ""];
      if (!data.updated_content) return [false, ""];
      const needUpdate = Boolean(data.need_update);
      let updatedContent = String(data.updated_content ?? "").trim();
      if (updatedContent === "empty") updatedContent = "";
      return [needUpdate, updatedContent];
    } catch {
      return [false, ""];
    }
  }
}
