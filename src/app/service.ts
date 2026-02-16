import type { WorkflowStep, WorkflowState } from "../workflow/step.js";
import { PipelineManager } from "../workflow/pipeline.js";
import { WorkflowInterceptorRegistry } from "../workflow/interceptor.js";
import { LLMInterceptorRegistry, LLMClientWrapper, type LLMCallMetadata } from "../llm/wrapper.js";
import { HTTPLLMClient } from "../llm/http_client.js";
import { OpenAISDKClient } from "../llm/openai_sdk.js";
import { LazyLLMClient } from "../llm/lazyllm_client.js";
import { BedrockLLMClient } from "../llm/bedrock_client.js";
import { LocalFS } from "../blob/local_fs.js";
import { buildDatabase } from "../database/factory.js";
import type { Database } from "../database/interfaces.js";
import {
  LLMProfilesConfig,
  normalizeBlobConfig,
  normalizeDatabaseConfig,
  normalizeMemorizeConfig,
  normalizeRetrieveConfig,
  normalizeUserConfig,
  type LLMConfig,
  type BlobConfig,
  type DatabaseConfig,
  type MemorizeConfig,
  type RetrieveConfig,
  type UserConfig
} from "./settings.js";
import { resolveWorkflowRunner, type WorkflowRunner, type WorkflowRunnerSpec } from "../workflow/runner.js";
import { MemorizeMixin, type Context } from "./memorize.js";
import { RetrieveMixin } from "./retrieve.js";
import { CRUDMixin } from "./crud.js";
import type { ILexicalClient } from "../lexical/types.js";

export class MemoryService {
  llm_profiles: LLMProfilesConfig;
  user_config: UserConfig;
  user_model: UserConfig["model"];
  llm_config: LLMConfig;
  blob_config: BlobConfig;
  database_config: DatabaseConfig;
  memorize_config: MemorizeConfig;
  retrieve_config: RetrieveConfig;
  fs: LocalFS;
  category_configs: any[];
  category_config_map: Record<string, any>;
  _category_prompt_str: string;
  _context: Context;
  database!: Database;
  private _databaseInitPromise: Promise<Database> | null = null;
  _llm_clients: Record<string, any> = {};
  _llm_interceptors = new LLMInterceptorRegistry();
  _workflow_interceptors = new WorkflowInterceptorRegistry();
  _workflow_runner: WorkflowRunner;
  _pipelines: PipelineManager;
  /** Optional lexical (soft pattern) search client for retrieveMulti lexical_backend scopes. */
  lexical_client?: ILexicalClient | null;

  constructor(params: {
    llm_profiles?: LLMProfilesConfig | Record<string, Partial<LLMConfig>> | null;
    blob_config?: BlobConfig | Partial<BlobConfig> | null;
    database_config?: DatabaseConfig | Partial<DatabaseConfig> | null;
    memorize_config?: MemorizeConfig | Partial<MemorizeConfig> | null;
    retrieve_config?: RetrieveConfig | Partial<RetrieveConfig> | null;
    workflow_runner?: WorkflowRunnerSpec;
    user_config?: UserConfig | Partial<UserConfig> | null;
    /** Optional lexical client (e.g. MockLexicalClient in tests). Used when a scope has lexical_backend. */
    lexical_client?: ILexicalClient | null;
  }) {
    this.llm_profiles = params.llm_profiles instanceof LLMProfilesConfig ? params.llm_profiles : new LLMProfilesConfig(params.llm_profiles ?? undefined);
    this.user_config = normalizeUserConfig(params.user_config ?? undefined);
    this.user_model = this.user_config.model;
    this.llm_config = this.llm_profiles.default;
    this.blob_config = normalizeBlobConfig(params.blob_config ?? undefined);
    this.database_config = normalizeDatabaseConfig(params.database_config ?? undefined);
    this.memorize_config = normalizeMemorizeConfig(params.memorize_config ?? undefined);
    this.retrieve_config = normalizeRetrieveConfig(params.retrieve_config ?? undefined);

    this.fs = new LocalFS(this.blob_config.resources_dir);
    this.category_configs = [...(this.memorize_config.memory_categories ?? [])];
    this.category_config_map = Object.fromEntries(this.category_configs.map((cfg: any) => [cfg.name, cfg]));
    this._category_prompt_str = this._format_categories_for_prompt(this.category_configs);
    this._context = {
      categories_ready: this.category_configs.length === 0,
      category_ids: [],
      category_name_to_id: {},
      category_init_task: null,
      categories_by_scope: {}
    };

    // データベースの遅延初期化を開始（動的 import により native モジュールの
    // 不要なロードを回避する。初回の _get_database() 呼び出し前に完了する）
    this._databaseInitPromise = buildDatabase(this.database_config, this.user_model).then(db => {
      this.database = db;
      return db;
    });

    this._workflow_runner = resolveWorkflowRunner(params.workflow_runner);
    this._pipelines = new PipelineManager(new Set(["llm", "vector", "db", "io", "vision"]), new Set(Object.keys(this.llm_profiles.profiles)));
    this.lexical_client = params.lexical_client ?? null;
    this._register_pipelines();
  }

  private _init_llm_client(config?: LLMConfig | null): any {
    const cfg = config ?? this.llm_config;
    const backend = cfg.client_backend;
    if (backend === "sdk") {
      return new OpenAISDKClient({
        base_url: cfg.base_url,
        api_key: cfg.api_key,
        chat_model: cfg.chat_model,
        embed_model: cfg.embed_model,
        embed_batch_size: cfg.embed_batch_size
      });
    }
    if (backend === "httpx") {
      return new HTTPLLMClient({
        base_url: cfg.base_url,
        api_key: cfg.api_key,
        chat_model: cfg.chat_model,
        provider: cfg.provider,
        endpoint_overrides: cfg.endpoint_overrides,
        embed_model: cfg.embed_model
      });
    }
    if (backend === "lazyllm_backend") {
      return new LazyLLMClient({
        base_url: cfg.base_url,
        api_key: cfg.api_key,
        chat_model: cfg.chat_model,
        provider: cfg.provider,
        endpoint_overrides: cfg.endpoint_overrides,
        embed_model: cfg.embed_model,
        lazyllm_source: cfg.lazyllm_source
      });
    }
    if (backend === "bedrock") {
      // For Bedrock, base_url is repurposed as AWS region (e.g. "ap-northeast-1").
      // If base_url is the OpenAI default, leave region as undefined (SDK default).
      const isDefaultUrl = !cfg.base_url || cfg.base_url === "https://api.openai.com/v1";
      return new BedrockLLMClient({
        region: isDefaultUrl ? undefined : cfg.base_url,
        chat_model: cfg.chat_model,
        embed_model: cfg.embed_model,
        embed_concurrency: cfg.embed_batch_size
      });
    }
    throw new Error(`Unknown llm_client_backend '${cfg.client_backend}'`);
  }

  private _get_llm_base_client(profile?: string | null): any {
    const name = profile ?? "default";
    if (this._llm_clients[name]) return this._llm_clients[name];
    const cfg = this.llm_profiles.profiles[name];
    if (!cfg) throw new Error(`Unknown llm profile '${name}'`);
    const client = this._init_llm_client(cfg);
    this._llm_clients[name] = client;
    return client;
  }

  private _llm_call_metadata(profile: string, stepContext?: Record<string, unknown> | null): LLMCallMetadata {
    let operation: string | undefined;
    if (stepContext && typeof stepContext === "object") {
      const op = stepContext.operation ?? stepContext.workflow_name;
      if (typeof op === "string" && op.trim()) {
        operation = op.trim();
      }
    }
    const stepId = stepContext?.step_id;
    const traceId = stepContext?.trace_id;
    const tags = (stepContext?.tags && typeof stepContext.tags === "object") ? stepContext.tags as Record<string, unknown> : undefined;
    return { profile, operation, step_id: typeof stepId === "string" ? stepId : undefined, trace_id: typeof traceId === "string" ? traceId : undefined, tags };
  }

  private _wrap_llm_client(client: any, profile?: string | null, stepContext?: Record<string, unknown> | null): any {
    const cfg = this.llm_profiles.profiles[profile ?? "default"];
    const provider = cfg?.provider ?? null;
    const metadata = this._llm_call_metadata(profile ?? "default", stepContext ?? undefined);
    return new LLMClientWrapper(client, this._llm_interceptors, metadata, provider, client.chat_model, client.embed_model);
  }

  _get_llm_client(profile?: string | null, stepContext?: Record<string, unknown> | null): any {
    const base = this._get_llm_base_client(profile);
    return this._wrap_llm_client(base, profile, stepContext);
  }

  get llm_client(): any {
    return this._get_llm_client();
  }

  get workflow_runner(): WorkflowRunner {
    return this._workflow_runner;
  }

  private _llm_profile_from_context(stepContext?: Record<string, unknown> | null, task: "chat" | "embedding" = "chat"): string | null {
    if (!stepContext || typeof stepContext !== "object") return null;
    const stepCfg = stepContext.step_config as Record<string, any> | undefined;
    if (!stepCfg) return null;
    let profile: string | undefined;
    if (task === "chat") {
      profile = stepCfg.chat_llm_profile ?? stepCfg.llm_profile;
    } else {
      profile = stepCfg.embed_llm_profile ?? stepCfg.llm_profile;
    }
    if (typeof profile === "string" && profile.trim()) return profile.trim();
    return null;
  }

  _get_step_llm_client(stepContext?: Record<string, unknown> | null): any {
    const profile = this._llm_profile_from_context(stepContext, "chat") ?? "default";
    return this._get_llm_client(profile, stepContext ?? undefined);
  }

  _get_step_embedding_client(stepContext?: Record<string, unknown> | null): any {
    const profile = this._llm_profile_from_context(stepContext, "embedding") ?? "embedding";
    return this._get_llm_client(profile, stepContext ?? undefined);
  }

  intercept_before_llm_call(fn: (...args: any[]) => any, options?: { name?: string; priority?: number; where?: Record<string, unknown> | ((ctx: any, status?: string | null) => boolean) }): any {
    return this._llm_interceptors.registerBefore(fn, options);
  }

  intercept_after_llm_call(fn: (...args: any[]) => any, options?: { name?: string; priority?: number; where?: Record<string, unknown> | ((ctx: any, status?: string | null) => boolean) }): any {
    return this._llm_interceptors.registerAfter(fn, options);
  }

  intercept_on_llm_error(fn: (...args: any[]) => any, options?: { name?: string; priority?: number; where?: Record<string, unknown> | ((ctx: any, status?: string | null) => boolean) }): any {
    return this._llm_interceptors.registerOnError(fn, options);
  }

  intercept_before_workflow_step(fn: (...args: any[]) => any, name?: string): any {
    return this._workflow_interceptors.registerBefore(fn, name);
  }

  intercept_after_workflow_step(fn: (...args: any[]) => any, name?: string): any {
    return this._workflow_interceptors.registerAfter(fn, name);
  }

  intercept_on_workflow_error(fn: (...args: any[]) => any, name?: string): any {
    return this._workflow_interceptors.registerOnError(fn, name);
  }

  _get_context(): Context {
    return this._context;
  }

  async _get_database(): Promise<Database> {
    if (!this.database && this._databaseInitPromise) {
      await this._databaseInitPromise;
    }
    return this.database;
  }

  _provider_summary(): Record<string, unknown> {
    const vectorProvider = this.database_config.vector_index?.provider ?? null;
    return {
      llm_profiles: Object.keys(this.llm_profiles.profiles),
      storage: {
        metadata_store: this.database_config.metadata_store.provider,
        vector_index: vectorProvider
      }
    };
  }

  _register_pipelines(): void {
    const memoWorkflow = this._build_memorize_workflow();
    const memoInitialKeys = this._list_memorize_initial_keys();
    this._pipelines.register("memorize", memoWorkflow, memoInitialKeys);

    const ragWorkflow = this._build_rag_retrieve_workflow();
    const retrieveInitialKeys = this._list_retrieve_initial_keys();
    this._pipelines.register("retrieve_rag", ragWorkflow, retrieveInitialKeys);

    const llmWorkflow = this._build_llm_retrieve_workflow();
    this._pipelines.register("retrieve_llm", llmWorkflow, retrieveInitialKeys);

    const patchCreateWorkflow = this._build_create_memory_item_workflow();
    const patchCreateInitial = CRUDMixin._list_create_memory_item_initial_keys();
    this._pipelines.register("patch_create", patchCreateWorkflow, patchCreateInitial);

    const patchUpdateWorkflow = this._build_update_memory_item_workflow();
    const patchUpdateInitial = CRUDMixin._list_update_memory_item_initial_keys();
    this._pipelines.register("patch_update", patchUpdateWorkflow, patchUpdateInitial);

    const patchDeleteWorkflow = this._build_delete_memory_item_workflow();
    const patchDeleteInitial = CRUDMixin._list_delete_memory_item_initial_keys();
    this._pipelines.register("patch_delete", patchDeleteWorkflow, patchDeleteInitial);

    const crudListItemsWorkflow = this._build_list_memory_items_workflow();
    const crudListInitial = CRUDMixin._list_list_memories_initial_keys();
    this._pipelines.register("crud_list_memory_items", crudListItemsWorkflow, crudListInitial);

    const crudListCategoriesWorkflow = this._build_list_memory_categories_workflow();
    this._pipelines.register("crud_list_memory_categories", crudListCategoriesWorkflow, crudListInitial);

    const crudClearMemoryWorkflow = this._build_clear_memory_workflow();
    const crudClearInitial = CRUDMixin._list_clear_memories_initial_keys();
    this._pipelines.register("crud_clear_memory", crudClearMemoryWorkflow, crudClearInitial);
  }

  async _run_workflow(workflowName: string, initialState: WorkflowState): Promise<WorkflowState> {
    const steps = this._pipelines.build(workflowName);
    const runnerContext = { workflow_name: workflowName };
    return this._workflow_runner.run(workflowName, steps, initialState, runnerContext, this._workflow_interceptors);
  }

  _extract_json_blob(raw: string): string {
    const start = raw.indexOf("{");
    const end = raw.lastIndexOf("}");
    if (start === -1 || end === -1 || end <= start) {
      throw new Error("No JSON object found");
    }
    return raw.slice(start, end + 1);
  }

  _escape_prompt_value(value: string): string {
    return value.replace(/\{/g, "{{").replace(/\}/g, "}}");
  }

  _model_dump_without_embeddings(obj: any): Record<string, unknown> {
    if (!obj || typeof obj !== "object") return {};
    const { embedding, ...rest } = obj;
    return { ...rest };
  }

  configure_pipeline(params: { step_id: string; configs: Record<string, unknown>; pipeline?: string }): number {
    return this._pipelines.configStep(params.pipeline ?? "memorize", params.step_id, params.configs);
  }

  insert_step_after(params: { target_step_id: string; new_step: WorkflowStep; pipeline?: string }): number {
    return this._pipelines.insertAfter(params.pipeline ?? "memorize", params.target_step_id, params.new_step);
  }

  insert_step_before(params: { target_step_id: string; new_step: WorkflowStep; pipeline?: string }): number {
    return this._pipelines.insertBefore(params.pipeline ?? "memorize", params.target_step_id, params.new_step);
  }

  replace_step(params: { target_step_id: string; new_step: WorkflowStep; pipeline?: string }): number {
    return this._pipelines.replaceStep(params.pipeline ?? "memorize", params.target_step_id, params.new_step);
  }

  remove_step(params: { target_step_id: string; pipeline?: string }): number {
    return this._pipelines.removeStep(params.pipeline ?? "memorize", params.target_step_id);
  }

  async close(): Promise<void> {
    const store = this.database as Database | null;
    if (store && typeof store.close === "function") {
      await store.close();
    }
  }
}

function applyMixins(derivedCtor: any, baseCtors: any[]) {
  for (const baseCtor of baseCtors) {
    Object.getOwnPropertyNames(baseCtor.prototype).forEach((name) => {
      if (name !== "constructor") {
        Object.defineProperty(
          derivedCtor.prototype,
          name,
          Object.getOwnPropertyDescriptor(baseCtor.prototype, name) || Object.create(null)
        );
      }
    });
  }
}

applyMixins(MemoryService, [MemorizeMixin, RetrieveMixin, CRUDMixin]);

export interface MemoryService extends MemorizeMixin, RetrieveMixin, CRUDMixin {}
