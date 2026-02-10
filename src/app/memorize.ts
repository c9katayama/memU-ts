import { promises as fs } from "node:fs";
import path from "node:path";
import type { MemorizeConfig, CategoryConfig, CustomPrompt, MemoryType } from "./settings.js";
import type { Database } from "../database/interfaces.js";
import type { CategoryItem, MemoryCategory, MemoryItem, Resource } from "../database/models.js";
import { DEFAULT_MEMORY_TYPES, CUSTOM_PROMPTS as MEMORY_TYPE_CUSTOM_PROMPTS, CUSTOM_TYPE_CUSTOM_PROMPTS, PROMPTS as MEMORY_TYPE_PROMPTS } from "../prompts/memory_type/index.js";
import { PROMPT as CATEGORY_SUMMARY_PROMPT, CUSTOM_PROMPT as CATEGORY_SUMMARY_CUSTOM_PROMPT } from "../prompts/category_summary/category.js";
import { PROMPTS as PREPROCESS_PROMPTS } from "../prompts/preprocess/index.js";
import { formatConversationForPreprocess } from "../utils/conversation.js";
import { VideoFrameExtractor } from "../utils/video.js";
import { WorkflowStep, type WorkflowState } from "../workflow/step.js";

export interface Context {
  categories_ready: boolean;
  category_ids: string[];
  category_name_to_id: Record<string, string>;
  category_init_task?: Promise<void> | null;
  categories_by_scope?: Record<string, ScopeCategoryContext>;
}

export interface ScopeCategoryContext {
  categories_ready: boolean;
  category_ids: string[];
  category_name_to_id: Record<string, string>;
  category_init_task?: Promise<void> | null;
}

export class MemorizeMixin {
  declare memorize_config: MemorizeConfig;
  declare blob_config: {
    resources_dir: string;
    preprocessed_dir: string;
    keep_imported_resource_after_memorize: boolean;
    keep_preprocessed_data_after_memorize: boolean;
  };
  declare category_configs: CategoryConfig[];
  declare category_config_map: Record<string, CategoryConfig>;
  declare _category_prompt_str: string;
  declare fs: { fetch(url: string, modality: string): Promise<[string, string | null]> };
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

  private _require_workspace_scope(user: Record<string, unknown> | null | undefined): Record<string, unknown> {
    if (!user) {
      throw new Error("user_scope_required");
    }
    if (typeof user.workspace_id !== "string" || !user.workspace_id.trim()) {
      throw new Error("workspace_id_required");
    }
    return user;
  }

  async memorize(params: { resource_url: string; modality: string; user?: Record<string, unknown> | null }): Promise<Record<string, unknown>> {
    const ctx = this._get_context();
    const store = await this._get_database();
    const userScope = this._require_workspace_scope(params.user ? this.user_model.parse(params.user) : null);
    const scopeCtx = await this._ensure_categories_ready(ctx, store, userScope ?? undefined);

    const memoryTypes = this._resolve_memory_types();

    const state: WorkflowState = {
      resource_url: params.resource_url,
      modality: params.modality,
      memory_types: memoryTypes,
      categories_prompt_str: this._category_prompt_str,
      ctx,
      store,
      category_ids: [...scopeCtx.category_ids],
      user: userScope
    };

    const result = await this._run_workflow("memorize", state);
    const response = result.response as Record<string, unknown> | undefined;
    if (!response) {
      throw new Error("Memorize workflow failed to produce a response");
    }
    return response;
  }

  _build_memorize_workflow(): WorkflowStep[] {
    return [
      new WorkflowStep({
        step_id: "ingest_resource",
        role: "ingest",
        handler: this._memorize_ingest_resource.bind(this),
        requires: new Set(["resource_url", "modality"]),
        produces: new Set(["local_path", "raw_text"]),
        capabilities: new Set(["io"])
      }),
      new WorkflowStep({
        step_id: "preprocess_multimodal",
        role: "preprocess",
        handler: this._memorize_preprocess_multimodal.bind(this),
        requires: new Set(["local_path", "modality", "raw_text"]),
        produces: new Set(["preprocessed_resources"]),
        capabilities: new Set(["llm"]),
        config: { chat_llm_profile: this.memorize_config.preprocess_llm_profile }
      }),
      new WorkflowStep({
        step_id: "extract_items",
        role: "extract",
        handler: this._memorize_extract_items.bind(this),
        requires: new Set(["preprocessed_resources", "memory_types", "categories_prompt_str", "modality", "resource_url"]),
        produces: new Set(["resource_plans"]),
        capabilities: new Set(["llm"]),
        config: { chat_llm_profile: this.memorize_config.memory_extract_llm_profile }
      }),
      new WorkflowStep({
        step_id: "dedupe_merge",
        role: "dedupe_merge",
        handler: this._memorize_dedupe_merge.bind(this),
        requires: new Set(["resource_plans"]),
        produces: new Set(["resource_plans"]),
        capabilities: new Set()
      }),
      new WorkflowStep({
        step_id: "categorize_items",
        role: "categorize",
        handler: this._memorize_categorize_items.bind(this),
        requires: new Set(["resource_plans", "ctx", "store", "local_path", "modality", "user"]),
        produces: new Set(["resources", "items", "relations", "category_updates"]),
        capabilities: new Set(["db", "vector"]),
        config: { embed_llm_profile: "embedding" }
      }),
      new WorkflowStep({
        step_id: "persist_index",
        role: "persist",
        handler: this._memorize_persist_and_index.bind(this),
        requires: new Set(["category_updates", "ctx", "store"]),
        produces: new Set(["categories"]),
        capabilities: new Set(["db", "llm"]),
        config: { chat_llm_profile: this.memorize_config.category_update_llm_profile }
      }),
      new WorkflowStep({
        step_id: "build_response",
        role: "emit",
        handler: this._memorize_build_response.bind(this),
        requires: new Set(["resources", "items", "relations", "ctx", "store", "category_ids"]),
        produces: new Set(["response"]),
        capabilities: new Set()
      }),
      new WorkflowStep({
        step_id: "cleanup_artifacts",
        role: "cleanup",
        handler: this._memorize_cleanup_artifacts.bind(this),
        requires: new Set(["local_path"]),
        produces: new Set(),
        capabilities: new Set(["io"])
      })
    ];
  }

  _list_memorize_initial_keys(): Set<string> {
    return new Set([
      "resource_url",
      "modality",
      "memory_types",
      "categories_prompt_str",
      "ctx",
      "store",
      "category_ids",
      "user"
    ]);
  }

  private async _memorize_ingest_resource(state: WorkflowState): Promise<WorkflowState> {
    const [localPath, rawText] = await this.fs.fetch(state.resource_url as string, state.modality as string);
    return { ...state, local_path: localPath, raw_text: rawText };
  }

  private async _memorize_preprocess_multimodal(state: WorkflowState, stepContext: any): Promise<WorkflowState> {
    const llmClient = this._get_step_llm_client(stepContext);
    const preprocessed = await this._preprocess_resource_url({
      local_path: state.local_path as string,
      text: state.raw_text as string | null,
      modality: state.modality as string,
      llm_client: llmClient
    });
    const preprocessedResources = preprocessed.length
      ? preprocessed
      : [{ text: (state.raw_text as string | null) ?? null, caption: null }];
    let preprocessedPath: string | null = null;
    if (this.blob_config.keep_preprocessed_data_after_memorize) {
      preprocessedPath = await this._persist_preprocessed_data({
        localPath: state.local_path as string,
        sourceUrl: state.resource_url as string,
        modality: state.modality as string,
        preprocessedResources,
        user: (state.user as Record<string, unknown>) ?? {}
      });
    }
    return {
      ...state,
      preprocessed_resources: preprocessedResources,
      preprocessed_path: preprocessedPath
    };
  }

  private async _memorize_extract_items(state: WorkflowState, stepContext: any): Promise<WorkflowState> {
    const llmClient = this._get_step_llm_client(stepContext);
    const preprocessedResources = (state.preprocessed_resources as Array<Record<string, string | null>>) ?? [];
    const resourcePlans: Array<Record<string, unknown>> = [];
    const totalSegments = preprocessedResources.length || 1;

    for (let idx = 0; idx < preprocessedResources.length; idx += 1) {
      const prep = preprocessedResources[idx];
      const resUrl = this._segment_resource_url(state.resource_url as string, idx, totalSegments);
      const text = prep.text as string | null;
      const caption = prep.caption as string | null;

      const structuredEntries = await this._generate_structured_entries({
        resource_url: resUrl,
        modality: state.modality as string,
        memory_types: state.memory_types as MemoryType[],
        text,
        categories_prompt_str: state.categories_prompt_str as string,
        llm_client: llmClient
      });

      resourcePlans.push({ resource_url: resUrl, text, caption, entries: structuredEntries });
    }

    return { ...state, resource_plans: resourcePlans };
  }

  private _memorize_dedupe_merge(state: WorkflowState): WorkflowState {
    return { ...state, resource_plans: state.resource_plans ?? [] };
  }

  private async _memorize_categorize_items(state: WorkflowState, stepContext: any): Promise<WorkflowState> {
    const embedClient = this._get_step_embedding_client(stepContext);
    const ctx = state.ctx as Context;
    const store = state.store as Database;
    const modality = state.modality as string;
    const localPath = state.local_path as string;
    const resources: Resource[] = [];
    const items: MemoryItem[] = [];
    const relations: CategoryItem[] = [];
    const categoryUpdates: Record<string, string[]> = {};
    const userScope = (state.user as Record<string, unknown>) ?? {};

    for (const plan of (state.resource_plans as Array<Record<string, any>>) ?? []) {
      const res = await this._create_resource_with_caption({
        resource_url: plan.resource_url,
        modality,
        local_path: localPath,
        preprocessed_path: state.preprocessed_path as string | null,
        caption: plan.caption,
        store,
        embed_client: embedClient,
        user: userScope
      });
      resources.push(res);

      const entries = plan.entries ?? [];
      if (!entries.length) continue;

      const [memItems, rels, catUpdates] = await this._persist_memory_items({
        resource_id: res.id,
        structured_entries: entries,
        ctx,
        store,
        embed_client: embedClient,
        user: userScope
      });
      items.push(...memItems);
      relations.push(...rels);
      for (const [catId, mems] of Object.entries(catUpdates)) {
        if (!categoryUpdates[catId]) categoryUpdates[catId] = [];
        categoryUpdates[catId].push(...mems);
      }
    }

    return { ...state, resources, items, relations, category_updates: categoryUpdates };
  }

  private async _memorize_persist_and_index(state: WorkflowState, stepContext: any): Promise<WorkflowState> {
    const llmClient = this._get_step_llm_client(stepContext);
    await this._update_category_summaries(state.category_updates as Record<string, string[]>, state.ctx as Context, state.store as Database, llmClient);
    return state;
  }

  private _memorize_build_response(state: WorkflowState): WorkflowState {
    const ctx = state.ctx as Context;
    const store = state.store as Database;
    const resources = (state.resources as Resource[] ?? []).map((r) => this._model_dump_without_embeddings(r));
    const items = (state.items as MemoryItem[] ?? []).map((item) => this._model_dump_without_embeddings(item));
    const relations = (state.relations as CategoryItem[] ?? []).map((rel) => ({ ...rel }));
    const categoryIds = (state.category_ids as string[]) ?? ctx.category_ids;
    const categories = categoryIds
      .map((cid) => (store.memory_category_repo as any).categories?.[cid])
      .filter(Boolean)
      .map((cat: MemoryCategory) => this._model_dump_without_embeddings(cat));

    const response = resources.length === 1
      ? { resource: resources[0], items, categories, relations }
      : { resources, items, categories, relations };

    return { ...state, response };
  }

  private async _memorize_cleanup_artifacts(state: WorkflowState): Promise<WorkflowState> {
    const localPath = state.local_path as string | null;
    if (!this.blob_config.keep_imported_resource_after_memorize && localPath) {
      try {
        await fs.unlink(localPath);
      } catch (error: any) {
        if (error?.code !== "ENOENT") {
          console.error("[Memorize] Failed to cleanup imported resource", { localPath, error });
          throw error;
        }
      }
    }
    return state;
  }

  private _segment_resource_url(baseUrl: string, idx: number, totalSegments: number): string {
    if (totalSegments <= 1) return baseUrl;
    const parsed = path.parse(baseUrl);
    return `${parsed.name}_#segment_${idx}${parsed.ext}`;
  }

  async _fetch_and_preprocess_resource(resource_url: string, modality: string, llm_client?: any): Promise<[string, Array<Record<string, string | null>>]> {
    const [localPath, text] = await this.fs.fetch(resource_url, modality);
    const preprocessed = await this._preprocess_resource_url({ local_path: localPath, text, modality, llm_client });
    return [localPath, preprocessed];
  }

  private async _create_resource_with_caption(params: {
    resource_url: string;
    modality: string;
    local_path: string;
    preprocessed_path?: string | null;
    caption?: string | null;
    store: Database;
    embed_client?: any;
    user?: Record<string, unknown> | null;
  }): Promise<Resource> {
    const captionText = params.caption ? params.caption.trim() : null;
    let captionEmbedding: number[] | null = null;
    if (captionText) {
      const client = params.embed_client ?? this._get_llm_client();
      const embeddings = await client.embed([captionText]);
      captionEmbedding = embeddings[0];
    }
    const res = await params.store.resource_repo.createResource({
      url: params.resource_url,
      modality: params.modality,
      local_path: params.local_path,
      preprocessed_path: params.preprocessed_path ?? null,
      caption: captionText,
      embedding: captionEmbedding,
      user_data: { ...(params.user ?? {}) }
    });
    return res as Resource;
  }

  private _scope_path_fragment(user: Record<string, unknown>): string {
    const fields = this.user_model.fields ?? [];
    const parts = fields.map((field) => {
      const raw = user[field];
      const value = (typeof raw === "string" && raw.trim()) ? raw.trim() : "_";
      const safe = value.replace(/[^a-zA-Z0-9._-]/g, "_");
      return `${field}=${safe}`;
    });
    return parts.join("/");
  }

  private _preprocessed_filename(localPath: string): string {
    const base = path.basename(localPath);
    return `${base}.md`;
  }

  private _to_preprocessed_markdown(params: {
    sourceUrl: string;
    localPath: string;
    modality: string;
    preprocessedResources: Array<Record<string, string | null>>;
  }): string {
    const lines: string[] = [
      "# Preprocessed Resource",
      "",
      `- source_url: ${params.sourceUrl}`,
      `- local_path: ${params.localPath}`,
      `- modality: ${params.modality}`,
      `- created_at: ${new Date().toISOString()}`,
      "",
      "## Segments",
      ""
    ];
    params.preprocessedResources.forEach((segment, idx) => {
      lines.push(`### Segment ${idx + 1}`);
      lines.push("");
      lines.push("#### Caption");
      lines.push(segment.caption ?? "");
      lines.push("");
      lines.push("#### Text");
      lines.push(segment.text ?? "");
      lines.push("");
    });
    return lines.join("\n");
  }

  private async _persist_preprocessed_data(params: {
    localPath: string;
    sourceUrl: string;
    modality: string;
    preprocessedResources: Array<Record<string, string | null>>;
    user: Record<string, unknown>;
  }): Promise<string> {
    const scopeFragment = this._scope_path_fragment(params.user);
    const dir = path.join(this.blob_config.preprocessed_dir, scopeFragment);
    await fs.mkdir(dir, { recursive: true });
    const dst = path.join(dir, this._preprocessed_filename(params.localPath));
    const markdown = this._to_preprocessed_markdown(params);
    await fs.writeFile(dst, markdown, "utf-8");
    return dst;
  }

  private _resolve_memory_types(): MemoryType[] {
    const configured = this.memorize_config.memory_types ?? DEFAULT_MEMORY_TYPES;
    return configured as MemoryType[];
  }

  private _resolve_custom_prompt(prompt: string | CustomPrompt, templates: Record<string, string>): string {
    if (typeof prompt === "string") return prompt;
    const blocks = Object.entries(prompt)
      .map(([name, block]) => ({
        ordinal: block.ordinal ?? 0,
        name,
        prompt: block.prompt ?? templates[name]
      }))
      .filter((entry) => entry.ordinal >= 0 && entry.prompt);
    if (!blocks.length) return "";
    blocks.sort((a, b) => a.ordinal - b.ordinal);
    return blocks.map((entry) => entry.prompt).filter(Boolean).join("\n\n");
  }

  private async _generate_structured_entries(params: {
    resource_url: string;
    modality: string;
    memory_types: MemoryType[];
    text?: string | null;
    categories_prompt_str: string;
    segments?: Array<Record<string, number | string>> | null;
    llm_client?: any;
  }): Promise<Array<[MemoryType, string, string[]]>> {
    if (!params.memory_types.length) return [];
    const client = params.llm_client ?? this._get_llm_client();
    if (params.text) {
      return this._generate_text_entries({
        resource_text: params.text,
        modality: params.modality,
        memory_types: params.memory_types,
        categories_prompt_str: params.categories_prompt_str,
        segments: params.segments ?? null,
        llm_client: client
      });
    }
    return [];
  }

  private async _generate_text_entries(params: {
    resource_text: string;
    modality: string;
    memory_types: MemoryType[];
    categories_prompt_str: string;
    segments?: Array<Record<string, number | string>> | null;
    llm_client?: any;
  }): Promise<Array<[MemoryType, string, string[]]>> {
    if (params.modality === "conversation" && params.segments) {
      const segmentEntries = await this._generate_entries_for_segments({
        resource_text: params.resource_text,
        segments: params.segments,
        memory_types: params.memory_types,
        categories_prompt_str: params.categories_prompt_str,
        llm_client: params.llm_client
      });
      if (segmentEntries.length) return segmentEntries;
    }
    return this._generate_entries_from_text({
      resource_text: params.resource_text,
      memory_types: params.memory_types,
      categories_prompt_str: params.categories_prompt_str,
      llm_client: params.llm_client
    });
  }

  private async _generate_entries_for_segments(params: {
    resource_text: string;
    segments: Array<Record<string, number | string>>;
    memory_types: MemoryType[];
    categories_prompt_str: string;
    llm_client?: any;
  }): Promise<Array<[MemoryType, string, string[]]>> {
    const entries: Array<[MemoryType, string, string[]]> = [];
    const lines = params.resource_text.split("\n");
    const maxIdx = lines.length - 1;
    for (const segment of params.segments) {
      const startIdx = Number(segment.start ?? 0);
      const endIdx = Number(segment.end ?? maxIdx);
      const segmentText = this._extract_segment_text(lines, startIdx, endIdx);
      if (!segmentText) continue;
      const segmentEntries = await this._generate_entries_from_text({
        resource_text: segmentText,
        memory_types: params.memory_types,
        categories_prompt_str: params.categories_prompt_str,
        llm_client: params.llm_client
      });
      entries.push(...segmentEntries);
    }
    return entries;
  }

  private async _generate_entries_from_text(params: {
    resource_text: string;
    memory_types: MemoryType[];
    categories_prompt_str: string;
    llm_client?: any;
  }): Promise<Array<[MemoryType, string, string[]]>> {
    if (!params.memory_types.length) return [];
    const client = params.llm_client ?? this._get_llm_client();
    const prompts = params.memory_types
      .map((mtype) => this._build_memory_type_prompt({
        memory_type: mtype,
        resource_text: params.resource_text,
        categories_str: params.categories_prompt_str
      }))
      .filter((prompt) => prompt.trim());
    const tasks = prompts.map((promptText) => client.summarize(promptText));
    const responses = await Promise.all(tasks);
    return this._parse_structured_entries(params.memory_types, responses);
  }

  private _parse_structured_entries(memoryTypes: MemoryType[], responses: string[]): Array<[MemoryType, string, string[]]> {
    const entries: Array<[MemoryType, string, string[]]> = [];
    memoryTypes.forEach((mtype, idx) => {
      const response = responses[idx] ?? "";
      const parsed = this._parse_memory_type_response_xml(response);
      for (const entry of parsed) {
        const content = (entry.content ?? "").trim();
        if (!content) continue;
        const catNames = (entry.categories ?? []).filter((c: any) => typeof c === "string" && c.trim()).map((c: string) => c.trim());
        entries.push([mtype, content, catNames]);
      }
    });
    return entries;
  }

  private _extract_segment_text(lines: string[], startIdx: number, endIdx: number): string | null {
    const segmentLines: string[] = [];
    for (const line of lines) {
      const match = line.match(/\[(\d+)\]/);
      if (!match) continue;
      const idx = Number(match[1]);
      if (idx >= startIdx && idx <= endIdx) {
        segmentLines.push(line);
      }
    }
    return segmentLines.length ? segmentLines.join("\n") : null;
  }

  private async _persist_memory_items(params: {
    resource_id: string;
    structured_entries: Array<[MemoryType, string, string[]]>;
    ctx: Context;
    store: Database;
    embed_client?: any;
    user?: Record<string, unknown> | null;
  }): Promise<[MemoryItem[], CategoryItem[], Record<string, string[]>]> {
    const summaryPayloads = params.structured_entries.map(([, content]) => content);
    const client = params.embed_client ?? this._get_llm_client();
    const itemEmbeddings = summaryPayloads.length ? await client.embed(summaryPayloads) : [];
    const items: MemoryItem[] = [];
    const rels: CategoryItem[] = [];
    const categoryUpdates: Record<string, string[]> = {};

    for (let idx = 0; idx < params.structured_entries.length; idx += 1) {
      const [memoryType, summaryText, catNames] = params.structured_entries[idx];
      const emb = itemEmbeddings[idx];
      const item = await params.store.memory_item_repo.createItem({
        resource_id: params.resource_id,
        memory_type: memoryType,
        summary: summaryText,
        embedding: emb,
        user_data: { ...(params.user ?? {}) }
      });
      items.push(item as MemoryItem);
      const mappedCatIds = this._map_category_names_to_ids(catNames, params.ctx);
      for (const cid of mappedCatIds) {
        const rel = await params.store.category_item_repo.linkItemCategory(item.id, cid, { ...(params.user ?? {}) });
        rels.push(rel as CategoryItem);
        if (!categoryUpdates[cid]) categoryUpdates[cid] = [];
        categoryUpdates[cid].push(summaryText);
      }
    }

    return [items, rels, categoryUpdates];
  }

  private _start_category_initialization(ctx: Context, store: Database): void {
    const defaultScope = this._get_scope_context(ctx, null);
    if (defaultScope.categories_ready) return;
    defaultScope.category_init_task = this._initialize_categories(defaultScope, store);
  }

  private _scope_key(user?: Record<string, unknown> | null): string {
    const fields = this.user_model.fields ?? [];
    const normalized: Record<string, unknown> = {};
    for (const field of fields) {
      if (user && Object.prototype.hasOwnProperty.call(user, field)) {
        const value = user[field];
        if (value != null) {
          normalized[field] = value;
        }
      }
    }
    const ordered = Object.keys(normalized)
      .sort()
      .reduce<Record<string, unknown>>((acc, key) => {
        acc[key] = normalized[key];
        return acc;
      }, {});
    return JSON.stringify(ordered);
  }

  private _get_scope_context(ctx: Context, user?: Record<string, unknown> | null): ScopeCategoryContext {
    const key = this._scope_key(user ?? undefined);
    if (!ctx.categories_by_scope) {
      ctx.categories_by_scope = {};
    }
    const existing = ctx.categories_by_scope[key];
    if (existing) {
      return existing;
    }
    const created: ScopeCategoryContext = {
      categories_ready: false,
      category_ids: [],
      category_name_to_id: {},
      category_init_task: null
    };
    ctx.categories_by_scope[key] = created;
    return created;
  }

  protected async _ensure_categories_ready(
    ctx: Context,
    store: Database,
    userScope?: Record<string, unknown> | null
  ): Promise<ScopeCategoryContext> {
    const scopeCtx = this._get_scope_context(ctx, userScope ?? undefined);
    if (scopeCtx.categories_ready) return scopeCtx;
    if (scopeCtx.category_init_task) {
      await scopeCtx.category_init_task;
      scopeCtx.category_init_task = null;
      return scopeCtx;
    }
    await this._initialize_categories(scopeCtx, store, userScope ?? undefined);
    return scopeCtx;
  }

  private async _initialize_categories(
    scopeCtx: ScopeCategoryContext,
    store: Database,
    user?: Record<string, unknown> | null
  ): Promise<void> {
    if (scopeCtx.categories_ready) return;
    if (!this.category_configs.length) {
      scopeCtx.categories_ready = true;
      return;
    }
    const catTexts = this.category_configs.map((cfg) => this._category_embedding_text(cfg));
    const catVecs = await this._get_llm_client("embedding").embed(catTexts);
    scopeCtx.category_ids = [];
    scopeCtx.category_name_to_id = {};
    for (let idx = 0; idx < this.category_configs.length; idx += 1) {
      const cfg = this.category_configs[idx];
      const vec = catVecs[idx];
      const name = cfg.name.trim() || "Untitled";
      const description = (cfg.description ?? "").trim();
      const cat = await store.memory_category_repo.getOrCreateCategory({
        name,
        description,
        embedding: vec,
        user_data: { ...(user ?? {}) }
      });
      scopeCtx.category_ids.push(cat.id);
      scopeCtx.category_name_to_id[name.toLowerCase()] = cat.id;
    }
    scopeCtx.categories_ready = true;
  }

  private _category_embedding_text(cat: CategoryConfig): string {
    const name = cat.name.trim() || "Untitled";
    const desc = (cat.description ?? "").trim();
    return desc ? `${name}: ${desc}` : name;
  }

  private _map_category_names_to_ids(names: string[], ctx: Context): string[] {
    if (!names.length) return [];
    const mapped: string[] = [];
    const seen = new Set<string>();
    for (const name of names) {
      const key = name.trim().toLowerCase();
      const cid = ctx.category_name_to_id[key];
      if (cid && !seen.has(cid)) {
        mapped.push(cid);
        seen.add(cid);
      }
    }
    return mapped;
  }

  private async _preprocess_resource_url(params: {
    local_path: string;
    text?: string | null;
    modality: string;
    llm_client?: any;
  }): Promise<Array<Record<string, string | null>>> {
    const configuredPrompt = this.memorize_config.multimodal_preprocess_prompts[params.modality];
    let template: string | null = null;
    if (configuredPrompt === undefined) {
      template = PREPROCESS_PROMPTS[params.modality];
    } else if (typeof configuredPrompt === "string") {
      template = configuredPrompt;
    } else {
      template = this._resolve_custom_prompt(configuredPrompt, {});
    }

    if (!template) {
      return [{ text: params.text ?? null, caption: null }];
    }

    if (params.modality === "audio") {
      const audioText = await this._prepare_audio_text(params.local_path, params.text ?? null, params.llm_client);
      if (audioText == null) {
        return [{ text: null, caption: null }];
      }
      params = { ...params, text: audioText };
    }

    if (this._modality_requires_text(params.modality) && !params.text) {
      return [{ text: params.text ?? null, caption: null }];
    }

    return this._dispatch_preprocessor({
      modality: params.modality,
      local_path: params.local_path,
      text: params.text ?? null,
      template,
      llm_client: params.llm_client
    });
  }

  private async _prepare_audio_text(localPath: string, text: string | null, llm_client?: any): Promise<string | null> {
    if (text) return text;
    const audioExts = new Set([".mp3", ".mp4", ".mpeg", ".mpga", ".m4a", ".wav", ".webm"]);
    const textExts = new Set([".txt", ".text"]);
    const fileExt = path.extname(localPath).toLowerCase();

    if (audioExts.has(fileExt)) {
      try {
        const client = llm_client ?? this._get_llm_client();
        const [transcribed] = await client.transcribe(localPath);
        return typeof transcribed === "string" ? transcribed : String(transcribed ?? "");
      } catch (error) {
        console.error("[Memorize] Failed to transcribe audio resource", { localPath, error });
        throw error;
      }
    }

    if (textExts.has(fileExt)) {
      try {
        return await fs.readFile(localPath, "utf-8");
      } catch (error) {
        console.error("[Memorize] Failed to read text transcription resource", { localPath, error });
        throw error;
      }
    }

    throw new Error(`Unsupported audio source extension '${fileExt}' for '${localPath}'`);
  }

  private _modality_requires_text(modality: string): boolean {
    return modality === "conversation" || modality === "document";
  }

  private async _dispatch_preprocessor(params: {
    modality: string;
    local_path: string;
    text: string | null;
    template: string;
    llm_client?: any;
  }): Promise<Array<Record<string, string | null>>> {
    if (params.modality === "conversation" && params.text != null) {
      return this._preprocess_conversation(params.text, params.template, params.llm_client);
    }
    if (params.modality === "video") {
      return this._preprocess_video(params.local_path, params.template, params.llm_client);
    }
    if (params.modality === "image") {
      return this._preprocess_image(params.local_path, params.template, params.llm_client);
    }
    if (params.modality === "document" && params.text != null) {
      return this._preprocess_document(params.text, params.template, params.llm_client);
    }
    if (params.modality === "audio" && params.text != null) {
      return this._preprocess_audio(params.text, params.template, params.llm_client);
    }
    return [{ text: params.text, caption: null }];
  }

  private async _preprocess_conversation(text: string, template: string, llm_client?: any): Promise<Array<Record<string, string | null>>> {
    const preprocessedText = formatConversationForPreprocess(text);
    const prompt = template.replaceAll("{conversation}", this._escape_prompt_value(preprocessedText));
    const client = llm_client ?? this._get_llm_client();
    const processed = await client.summarize(prompt, { system_prompt: null });
    const [, segments] = this._parse_conversation_preprocess_with_segments(processed, preprocessedText);
    const conversationText = preprocessedText;
    if (!segments || !segments.length) {
      return [{ text: conversationText, caption: null }];
    }
    const lines = conversationText.split("\n");
    const maxIdx = lines.length - 1;
    const resources: Array<Record<string, string | null>> = [];
    for (const segment of segments) {
      const start = Math.max(0, Math.min(Number(segment.start ?? 0), maxIdx));
      const end = Math.max(0, Math.min(Number(segment.end ?? maxIdx), maxIdx));
      const segmentText = lines.slice(start, end + 1).join("\n");
      if (segmentText.trim()) {
        const caption = await this._summarize_segment(segmentText, client);
        resources.push({ text: segmentText, caption: caption ?? null });
      }
    }
    return resources.length ? resources : [{ text: conversationText, caption: null }];
  }

  private async _summarize_segment(segmentText: string, llm_client?: any): Promise<string | null> {
    const prompt = `Summarize the following conversation segment in 1-2 concise sentences.\nFocus on the main topic or theme discussed.\n\nConversation:\n${segmentText}\n\nSummary:`;
    try {
      const client = llm_client ?? this._get_llm_client();
      const response = await client.summarize(prompt, { system_prompt: null });
      return response?.trim?.() ?? null;
    } catch (error) {
      console.error("[Memorize] Failed to summarize conversation segment", { error });
      throw error;
    }
  }

  private async _preprocess_video(localPath: string, template: string, llm_client?: any): Promise<Array<Record<string, string | null>>> {
    try {
      if (!VideoFrameExtractor.isFfmpegAvailable()) {
        throw new Error("ffmpeg_not_available");
      }
      const framePath = await VideoFrameExtractor.extractMiddleFrame(localPath);
      try {
        const client = llm_client ?? this._get_llm_client();
        const processed = await client.vision(template, framePath, { system_prompt: null });
        const [description, caption] = this._parse_multimodal_response(processed, "detailed_description", "caption");
        return [{ text: description, caption }];
      } finally {
        try {
          await fs.unlink(framePath);
        } catch {
          // ignore
        }
      }
    } catch (error) {
      console.error("[Memorize] Failed to preprocess video resource", { localPath, error });
      throw error;
    }
  }

  private async _preprocess_image(localPath: string, template: string, llm_client?: any): Promise<Array<Record<string, string | null>>> {
    const client = llm_client ?? this._get_llm_client();
    const processed = await client.vision(template, localPath, { system_prompt: null });
    const [description, caption] = this._parse_multimodal_response(processed, "detailed_description", "caption");
    return [{ text: description, caption }];
  }

  private async _preprocess_document(text: string, template: string, llm_client?: any): Promise<Array<Record<string, string | null>>> {
    const prompt = template.replaceAll("{document_text}", this._escape_prompt_value(text));
    const client = llm_client ?? this._get_llm_client();
    const processed = await client.summarize(prompt, { system_prompt: null });
    const [processedContent, caption] = this._parse_multimodal_response(processed, "processed_content", "caption");
    return [{ text: processedContent || text, caption }];
  }

  private async _preprocess_audio(text: string, template: string, llm_client?: any): Promise<Array<Record<string, string | null>>> {
    const prompt = template.replaceAll("{transcription}", this._escape_prompt_value(text));
    const client = llm_client ?? this._get_llm_client();
    const processed = await client.summarize(prompt, { system_prompt: null });
    const [processedContent, caption] = this._parse_multimodal_response(processed, "processed_content", "caption");
    return [{ text: processedContent || text, caption }];
  }

  _format_categories_for_prompt(categories: CategoryConfig[]): string {
    if (!categories.length) return "No categories provided.";
    return categories
      .map((cat) => {
        const name = cat.name.trim() || "Untitled";
        const desc = (cat.description ?? "").trim();
        return desc ? `- ${name}: ${desc}` : `- ${name}`;
      })
      .join("\n");
  }

  private _build_memory_type_prompt(params: { memory_type: MemoryType; resource_text: string; categories_str: string }): string {
    const configured = this.memorize_config.memory_type_prompts[params.memory_type];
    let template: string | null = null;
    if (configured === undefined) {
      template = MEMORY_TYPE_PROMPTS[params.memory_type];
    } else if (typeof configured === "string") {
      template = configured;
    } else {
      template = this._resolve_custom_prompt(
        configured,
        MEMORY_TYPE_CUSTOM_PROMPTS[params.memory_type] ?? CUSTOM_TYPE_CUSTOM_PROMPTS
      );
    }
    if (!template) return params.resource_text;
    const safeResource = this._escape_prompt_value(params.resource_text);
    const safeCategories = this._escape_prompt_value(params.categories_str);
    return template.replaceAll("{resource}", safeResource).replaceAll("{categories_str}", safeCategories);
  }

  private _build_category_summary_prompt(params: { category: MemoryCategory; new_memories: string[] }): string {
    const newItemsText = params.new_memories.filter((m) => m.trim()).map((m) => `- ${m}`).join("\n");
    const original = params.category.summary ?? "";
    const categoryConfig = this.category_config_map[params.category.name];
    const configuredPrompt = categoryConfig?.summary_prompt ?? this.memorize_config.default_category_summary_prompt;
    let prompt: string;
    if (configuredPrompt == null) {
      prompt = CATEGORY_SUMMARY_PROMPT;
    } else if (typeof configuredPrompt === "string") {
      prompt = configuredPrompt;
    } else {
      prompt = this._resolve_custom_prompt(configuredPrompt, CATEGORY_SUMMARY_CUSTOM_PROMPT);
    }
    const targetLength = categoryConfig?.target_length ?? this.memorize_config.default_category_summary_target_length;
    return prompt
      .replaceAll("{category}", this._escape_prompt_value(params.category.name))
      .replaceAll("{original_content}", this._escape_prompt_value(original))
      .replaceAll("{new_memory_items_text}", this._escape_prompt_value(newItemsText || "No new memory items."))
      .replaceAll("{target_length}", String(targetLength));
  }

  private async _update_category_summaries(
    updates: Record<string, string[]>,
    ctx: Context,
    store: Database,
    llm_client?: any
  ): Promise<void> {
    if (!updates || Object.keys(updates).length === 0) return;
    const tasks: Array<Promise<string>> = [];
    const targetIds: string[] = [];
    const client = llm_client ?? this._get_llm_client();
    for (const [cid, memories] of Object.entries(updates)) {
      const cat = (store.memory_category_repo as any).categories?.[cid] as MemoryCategory | undefined;
      if (!cat || !memories.length) continue;
      const prompt = this._build_category_summary_prompt({ category: cat, new_memories: memories });
      tasks.push(client.summarize(prompt, { system_prompt: null }));
      targetIds.push(cid);
    }
    const summaries = await Promise.all(tasks);
    for (let idx = 0; idx < targetIds.length; idx += 1) {
      const cid = targetIds[idx];
      const summary = summaries[idx];
      const cat = (store.memory_category_repo as any).categories?.[cid] as MemoryCategory | undefined;
      if (!cat) continue;
      await store.memory_category_repo.updateCategory({
        category_id: cid,
        summary: summary.replace(/```markdown/g, "").replace(/```/g, "").trim()
      });
    }
  }

  private _parse_conversation_preprocess_with_segments(raw: string, originalText: string): [string | null, Array<Record<string, number | string>> | null] {
    const conversation = this._extract_tag_content(raw, "conversation");
    const segments = this._extract_segments_with_fallback(raw);
    return [conversation, segments];
  }

  private _extract_segments_with_fallback(raw: string): Array<Record<string, number | string>> | null {
    const segments = this._segments_from_json_payload(raw);
    if (segments) return segments;
    try {
      const blob = this._extract_json_blob(raw);
      return this._segments_from_json_payload(blob);
    } catch {
      return null;
    }
  }

  private _segments_from_json_payload(payload: string): Array<Record<string, number | string>> | null {
    try {
      const parsed = JSON.parse(payload);
      return this._segments_from_parsed_data(parsed);
    } catch {
      return null;
    }
  }

  private _segments_from_parsed_data(parsed: any): Array<Record<string, number | string>> | null {
    if (!parsed || typeof parsed !== "object") return null;
    const segmentsData = parsed.segments;
    if (!Array.isArray(segmentsData)) return null;
    const segments: Array<Record<string, number | string>> = [];
    for (const seg of segmentsData) {
      if (seg && typeof seg === "object" && seg.start != null && seg.end != null) {
        const segment: Record<string, number | string> = { start: Number(seg.start), end: Number(seg.end) };
        if (typeof seg.caption === "string") {
          segment.caption = seg.caption;
        }
        segments.push(segment);
      }
    }
    return segments.length ? segments : null;
  }

  private _extract_tag_content(raw: string, tag: string): string | null {
    const regex = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, "i");
    const match = raw.match(regex);
    if (!match) return null;
    const content = match[1].trim();
    return content || null;
  }

  private _parse_multimodal_response(raw: string, contentTag: string, captionTag: string): [string | null, string | null] {
    let content = this._extract_tag_content(raw, contentTag);
    let caption = this._extract_tag_content(raw, captionTag);
    if (!content) {
      content = raw.trim();
    }
    if (!caption && content) {
      const firstSentence = content.split(".")[0];
      caption = firstSentence.length <= 200 ? firstSentence : firstSentence.slice(0, 200);
    }
    return [content, caption];
  }

  private _parse_memory_type_response(raw: string): Array<Record<string, unknown>> {
    if (!raw || !raw.trim()) return [];
    let payload: any = null;
    try {
      payload = JSON.parse(raw);
    } catch {
      try {
        const blob = this._extract_json_blob(raw);
        payload = JSON.parse(blob);
      } catch {
        return [];
      }
    }
    if (!payload || typeof payload !== "object") return [];
    const items = payload.memories_items;
    if (!Array.isArray(items)) return [];
    return items.filter((entry) => entry && typeof entry === "object");
  }

  private _parse_memory_type_response_xml(raw: string): Array<{ content?: string; categories?: string[] }> {
    if (!raw || !raw.trim()) return [];
    const memoryBlocks = raw.match(/<memory>[\s\S]*?<\/memory>/gi) ?? [];
    const results: Array<{ content?: string; categories?: string[] }> = [];
    for (const block of memoryBlocks) {
      const contentMatch = block.match(/<content>([\s\S]*?)<\/content>/i);
      const categories = [...block.matchAll(/<category>([\s\S]*?)<\/category>/gi)].map((m) => m[1].trim());
      const content = contentMatch ? contentMatch[1].trim() : "";
      if (content && categories.length) {
        results.push({ content, categories });
      }
    }
    return results;
  }
}
