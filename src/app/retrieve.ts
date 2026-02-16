import type { RetrieveConfig } from "./settings.js";
import type { Database } from "../database/interfaces.js";
import { cosineTopK } from "../database/inmemory/vector.js";
import {
  LLM_CATEGORY_RANKER_PROMPT,
  LLM_ITEM_RANKER_PROMPT,
  LLM_RESOURCE_RANKER_PROMPT,
  PRE_RETRIEVAL_SYSTEM_PROMPT,
  PRE_RETRIEVAL_USER_PROMPT
} from "../prompts/retrieve/index.js";
import { WorkflowStep, type WorkflowState } from "../workflow/step.js";
import type { Context } from "./memorize.js";
import type { LexicalBackendScopeConfig } from "../lexical/types.js";
import { HttpLexicalClient } from "../lexical/http_client.js";
import type { ILexicalClient } from "../lexical/types.js";

/* ------------------------------------------------------------------ */
/*  retrieveMulti types                                                */
/* ------------------------------------------------------------------ */

export interface RetrieveMultiScope {
  /** Optional label for this scope (used as key in by_scope). Defaults to "scope_<index>". */
  label?: string;
  /** Where filter for this scope (ignored when lexical_backend is set). */
  where: Record<string, unknown>;
  /** Score weight multiplier applied to all hits from this scope (default: 1.0) */
  weight?: number;
  /**
   * When set, this scope uses an external lexical (soft pattern) search service
   * instead of the normal memU-ts retrieve. Results are merged with other scopes.
   */
  lexical_backend?: LexicalBackendScopeConfig;
}

export interface RetrieveMultiResult {
  /** The original query text extracted from the last query message */
  original_query: string;
  /** Number of scopes that were executed */
  scopes_executed: number;
  /** Merged and ranked categories from all scopes */
  categories: Array<Record<string, unknown>>;
  /** Merged and ranked memory items from all scopes */
  items: Array<Record<string, unknown>>;
  /** Merged and ranked resources from all scopes */
  resources: Array<Record<string, unknown>>;
  /** Raw retrieve results keyed by scope label */
  by_scope: Record<string, Record<string, unknown>>;
}

export class RetrieveMixin {
  declare retrieve_config: RetrieveConfig;
  declare _run_workflow: (name: string, state: WorkflowState) => Promise<WorkflowState>;
  declare _get_context: () => Context;
  declare _get_database: () => Promise<Database>;
  declare _get_step_llm_client: (stepContext: Record<string, unknown> | null) => any;
  declare _get_step_embedding_client: (stepContext: Record<string, unknown> | null) => any;
  declare _get_llm_client: (profile?: string | null, stepContext?: Record<string, unknown> | null) => any;
  declare _model_dump_without_embeddings: (obj: any) => Record<string, unknown>;
  declare _extract_json_blob: (raw: string) => string;
  declare _escape_prompt_value: (value: string) => string;
  declare user_model: { fields: string[] };
  /** Optional lexical client (e.g. MockLexicalClient in tests). If unset, HttpLexicalClient is used per scope. */
  declare lexical_client?: ILexicalClient | null;

  async retrieve(params: { queries: Array<Record<string, unknown>>; where?: Record<string, unknown> | null }): Promise<Record<string, unknown>> {
    if (!params.queries.length) {
      throw new Error("empty_queries");
    }
    const ctx = this._get_context();
    const store = await this._get_database();
    const originalQuery = this._extract_query_text(params.queries[params.queries.length - 1]);
    const whereFilters = this._normalize_where(params.where ?? undefined);
    const contextQueries = params.queries.length > 1 ? params.queries.slice(0, -1) : [];

    const state: WorkflowState = {
      method: this.retrieve_config.method,
      original_query: originalQuery,
      context_queries: contextQueries,
      route_intention: this.retrieve_config.route_intention,
      skip_rewrite: params.queries.length === 1,
      retrieve_category: this.retrieve_config.category.enabled,
      retrieve_item: this.retrieve_config.item.enabled,
      retrieve_resource: this.retrieve_config.resource.enabled,
      sufficiency_check: this.retrieve_config.sufficiency_check,
      ctx,
      store,
      where: whereFilters
    };

    const workflowName = this.retrieve_config.method === "llm" ? "retrieve_llm" : "retrieve_rag";
    const result = await this._run_workflow(workflowName, state);
    const response = result.response as Record<string, unknown> | undefined;
    if (!response) {
      throw new Error("Retrieve workflow failed to produce a response");
    }
    return response;
  }

  async retrieveMulti(params: {
    queries: Array<Record<string, unknown>>;
    scopes: Array<RetrieveMultiScope>;
    top_k?: number;
  }): Promise<RetrieveMultiResult> {
    if (!params.queries.length) {
      throw new Error("empty_queries");
    }
    if (!params.scopes.length) {
      throw new Error("empty_scopes");
    }

    const lastQuery = params.queries[params.queries.length - 1];
    const originalQueryText = this._extract_query_text(lastQuery);

    const scopeResults = await Promise.all(
      params.scopes.map(async (scope, idx) => {
        const label = scope.label ?? `scope_${idx}`;
        const weight = scope.weight ?? 1.0;
        if (scope.lexical_backend) {
          const client: ILexicalClient =
            this.lexical_client ?? new HttpLexicalClient(scope.lexical_backend.base_url);
          const hits = await client.search(originalQueryText, {
            top_k: scope.lexical_backend.top_k,
            index_id: scope.lexical_backend.index_id,
            min_similarity: scope.lexical_backend.min_similarity,
            max_runtime_sec: scope.lexical_backend.max_runtime_sec
          });
          const result: Record<string, unknown> = {
            categories: [],
            items: hits.map((h) => ({ id: h.id, summary: h.summary, score: h.score, match_count: h.match_count })),
            resources: []
          };
          return { label, weight, result };
        }
        const result = await this.retrieve({
          queries: params.queries,
          where: scope.where
        });
        return { label, weight, result };
      })
    );

    const topK = params.top_k ?? 10;
    const merged = mergeRetrieveResults(scopeResults, topK);

    const byScope: Record<string, Record<string, unknown>> = {};
    for (const { label, result } of scopeResults) {
      byScope[label] = result;
    }

    return {
      original_query: originalQueryText,
      scopes_executed: scopeResults.length,
      ...merged,
      by_scope: byScope
    };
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

  _build_rag_retrieve_workflow(): WorkflowStep[] {
    return [
      new WorkflowStep({
        step_id: "route_intention",
        role: "route_intention",
        handler: this._rag_route_intention.bind(this),
        requires: new Set(["route_intention", "original_query", "context_queries", "skip_rewrite"]),
        produces: new Set(["needs_retrieval", "rewritten_query", "active_query", "next_step_query"]),
        capabilities: new Set(["llm"]),
        config: { chat_llm_profile: this.retrieve_config.sufficiency_check_llm_profile }
      }),
      new WorkflowStep({
        step_id: "route_category",
        role: "route_category",
        handler: this._rag_route_category.bind(this),
        requires: new Set(["retrieve_category", "needs_retrieval", "active_query", "ctx", "store", "where"]),
        produces: new Set(["category_hits", "category_summary_lookup", "query_vector"]),
        capabilities: new Set(["vector"]),
        config: { embed_llm_profile: "embedding" }
      }),
      new WorkflowStep({
        step_id: "sufficiency_after_category",
        role: "sufficiency_check",
        handler: this._rag_category_sufficiency.bind(this),
        requires: new Set(["retrieve_category", "needs_retrieval", "active_query", "context_queries", "category_hits", "ctx", "store", "where"]),
        produces: new Set(["next_step_query", "proceed_to_items", "query_vector"]),
        capabilities: new Set(["llm"]),
        config: { chat_llm_profile: this.retrieve_config.sufficiency_check_llm_profile, embed_llm_profile: "embedding" }
      }),
      new WorkflowStep({
        step_id: "recall_items",
        role: "recall_items",
        handler: this._rag_recall_items.bind(this),
        requires: new Set(["needs_retrieval", "proceed_to_items", "ctx", "store", "where", "active_query", "query_vector"]),
        produces: new Set(["item_hits", "query_vector"]),
        capabilities: new Set(["vector"]),
        config: { embed_llm_profile: "embedding" }
      }),
      new WorkflowStep({
        step_id: "sufficiency_after_items",
        role: "sufficiency_check",
        handler: this._rag_item_sufficiency.bind(this),
        requires: new Set(["needs_retrieval", "active_query", "context_queries", "item_hits", "ctx", "store", "where"]),
        produces: new Set(["next_step_query", "proceed_to_resources", "query_vector"]),
        capabilities: new Set(["llm"]),
        config: { chat_llm_profile: this.retrieve_config.sufficiency_check_llm_profile, embed_llm_profile: "embedding" }
      }),
      new WorkflowStep({
        step_id: "recall_resources",
        role: "recall_resources",
        handler: this._rag_recall_resources.bind(this),
        requires: new Set(["needs_retrieval", "proceed_to_resources", "ctx", "store", "where", "active_query", "query_vector"]),
        produces: new Set(["resource_hits", "query_vector"]),
        capabilities: new Set(["vector"]),
        config: { embed_llm_profile: "embedding" }
      }),
      new WorkflowStep({
        step_id: "build_context",
        role: "build_context",
        handler: this._rag_build_context.bind(this),
        requires: new Set(["needs_retrieval", "original_query", "rewritten_query", "ctx", "store", "where"]),
        produces: new Set(["response"]),
        capabilities: new Set()
      })
    ];
  }

  _list_retrieve_initial_keys(): Set<string> {
    return new Set([
      "method",
      "original_query",
      "context_queries",
      "route_intention",
      "skip_rewrite",
      "retrieve_category",
      "retrieve_item",
      "retrieve_resource",
      "sufficiency_check",
      "ctx",
      "store",
      "where"
    ]);
  }

  private async _rag_route_intention(state: WorkflowState, stepContext: any): Promise<WorkflowState> {
    if (!state.route_intention) {
      return {
        ...state,
        needs_retrieval: true,
        rewritten_query: state.original_query,
        active_query: state.original_query,
        next_step_query: null,
        proceed_to_items: false,
        proceed_to_resources: false
      };
    }

    const llmClient = this._get_step_llm_client(stepContext);
    let [needsRetrieval, rewrittenQuery] = await this._decide_if_retrieval_needed(
      state.original_query as string,
      state.context_queries as Array<Record<string, unknown>>,
      null,
      undefined,
      llmClient
    );
    if (state.skip_rewrite) {
      rewrittenQuery = state.original_query as string;
    }
    return {
      ...state,
      needs_retrieval: needsRetrieval,
      rewritten_query: rewrittenQuery,
      active_query: rewrittenQuery,
      next_step_query: null,
      proceed_to_items: false,
      proceed_to_resources: false
    };
  }

  private async _rag_route_category(state: WorkflowState, stepContext: any): Promise<WorkflowState> {
    if (!state.retrieve_category || !state.needs_retrieval) {
      return { ...state, category_hits: [], category_summary_lookup: {}, query_vector: null };
    }
    const embedClient = this._get_step_embedding_client(stepContext);
    const store = state.store as Database;
    const whereFilters = (state.where as Record<string, unknown>) ?? {};
    const categoryPool = await store.memory_category_repo.listCategories(whereFilters);
    const qvec = (await embedClient.embed([state.active_query as string]))[0];
    const [hits, summaryLookup] = await this._rank_categories_by_summary(
      qvec,
      this.retrieve_config.category.top_k,
      state.ctx as Context,
      store,
      embedClient,
      categoryPool
    );
    return { ...state, query_vector: qvec, category_hits: hits, category_summary_lookup: summaryLookup, category_pool: categoryPool };
  }

  private async _rag_category_sufficiency(state: WorkflowState, stepContext: any): Promise<WorkflowState> {
    if (!state.needs_retrieval) {
      return { ...state, proceed_to_items: false };
    }
    if (!state.retrieve_category || !state.sufficiency_check) {
      return { ...state, proceed_to_items: true };
    }

    let retrievedContent = "";
    const store = state.store as Database;
    const whereFilters = (state.where as Record<string, unknown>) ?? {};
    const categoryPool = (state.category_pool as Record<string, any>) ?? (await store.memory_category_repo.listCategories(whereFilters));
    const hits = (state.category_hits as Array<[string, number]>) ?? [];
    if (hits.length) {
      retrievedContent = this._format_category_content(hits, state.category_summary_lookup as Record<string, string>, store, categoryPool);
    }

    const llmClient = this._get_step_llm_client(stepContext);
    let [needsMore, rewrittenQuery] = await this._decide_if_retrieval_needed(
      state.active_query as string,
      state.context_queries as Array<Record<string, unknown>>,
      retrievedContent || "No content retrieved yet.",
      undefined,
      llmClient
    );
    const nextState: WorkflowState = {
      ...state,
      next_step_query: rewrittenQuery,
      active_query: rewrittenQuery,
      proceed_to_items: needsMore
    };
    if (needsMore) {
      const embedClient = this._get_step_embedding_client(stepContext);
      nextState.query_vector = (await embedClient.embed([nextState.active_query as string]))[0];
    }
    return nextState;
  }

  private async _rag_recall_items(state: WorkflowState, stepContext: any): Promise<WorkflowState> {
    if (!state.retrieve_item || !state.needs_retrieval || !state.proceed_to_items) {
      return { ...state, item_hits: [] };
    }
    const store = state.store as Database;
    const whereFilters = (state.where as Record<string, unknown>) ?? {};
    const itemsPool = await store.memory_item_repo.listItems(whereFilters);
    let qvec = state.query_vector as number[] | null;
    if (!qvec) {
      const embedClient = this._get_step_embedding_client(stepContext);
      const embedded = (await embedClient.embed([state.active_query as string]))[0] as number[] | null | undefined;
      if (!embedded) {
        return { ...state, item_hits: [], item_pool: itemsPool, query_vector: null };
      }
      qvec = embedded;
    }
    const hits = await store.memory_item_repo.vectorSearchItems(qvec, this.retrieve_config.item.top_k, whereFilters);
    return { ...state, item_hits: hits, item_pool: itemsPool, query_vector: qvec };
  }

  private async _rag_item_sufficiency(state: WorkflowState, stepContext: any): Promise<WorkflowState> {
    if (!state.needs_retrieval) {
      return { ...state, proceed_to_resources: false };
    }
    if (!state.retrieve_item || !state.sufficiency_check) {
      return { ...state, proceed_to_resources: true };
    }
    const store = state.store as Database;
    const whereFilters = (state.where as Record<string, unknown>) ?? {};
    const itemsPool = (state.item_pool as Record<string, any>) ?? (await store.memory_item_repo.listItems(whereFilters));
    let retrievedContent = "";
    const hits = (state.item_hits as Array<[string, number]>) ?? [];
    if (hits.length) {
      retrievedContent = this._format_item_content(hits, store, itemsPool);
    }
    const llmClient = this._get_step_llm_client(stepContext);
    let [needsMore, rewrittenQuery] = await this._decide_if_retrieval_needed(
      state.active_query as string,
      state.context_queries as Array<Record<string, unknown>>,
      retrievedContent || "No content retrieved yet.",
      undefined,
      llmClient
    );
    const nextState: WorkflowState = {
      ...state,
      next_step_query: rewrittenQuery,
      active_query: rewrittenQuery,
      proceed_to_resources: needsMore
    };
    if (needsMore) {
      const embedClient = this._get_step_embedding_client(stepContext);
      nextState.query_vector = (await embedClient.embed([nextState.active_query as string]))[0];
    }
    return nextState;
  }

  private async _rag_recall_resources(state: WorkflowState, stepContext: any): Promise<WorkflowState> {
    if (!state.needs_retrieval || !state.retrieve_resource || !state.proceed_to_resources) {
      return { ...state, resource_hits: [] };
    }
    const store = state.store as Database;
    const whereFilters = (state.where as Record<string, unknown>) ?? {};
    const resourcePool = await store.resource_repo.listResources(whereFilters);
    const corpus = this._resource_caption_corpus(store, resourcePool);
    if (!corpus.length) {
      return { ...state, resource_hits: [], resource_pool: resourcePool };
    }
    let qvec = state.query_vector as number[] | null;
    if (!qvec) {
      const embedClient = this._get_step_embedding_client(stepContext);
      const embedded = (await embedClient.embed([state.active_query as string]))[0] as number[] | null | undefined;
      if (!embedded) {
        return { ...state, resource_hits: [], resource_pool: resourcePool, query_vector: null };
      }
      qvec = embedded;
    }
    const hits = cosineTopK(qvec, corpus, this.retrieve_config.resource.top_k);
    return { ...state, resource_hits: hits, resource_pool: resourcePool, query_vector: qvec };
  }

  private _rag_build_context(state: WorkflowState): WorkflowState {
    const response: Record<string, unknown> = {
      needs_retrieval: Boolean(state.needs_retrieval),
      original_query: state.original_query,
      rewritten_query: state.rewritten_query ?? state.original_query,
      next_step_query: state.next_step_query,
      categories: [],
      items: [],
      resources: []
    };
    if (state.needs_retrieval) {
      const store = state.store as Database;
      const whereFilters = (state.where as Record<string, unknown>) ?? {};
      const categoriesPool = (state.category_pool as Record<string, any>) ?? (store.memory_category_repo as any).categories;
      const itemsPool = (state.item_pool as Record<string, any>) ?? (store.memory_item_repo as any).items;
      const resourcesPool = (state.resource_pool as Record<string, any>) ?? (store.resource_repo as any).resources;
      response.categories = this._materialize_hits(state.category_hits as Array<[string, number]>, categoriesPool);
      response.items = this._materialize_hits(state.item_hits as Array<[string, number]>, itemsPool);
      response.resources = this._materialize_hits(state.resource_hits as Array<[string, number]>, resourcesPool);
    }
    return { ...state, response };
  }

  _build_llm_retrieve_workflow(): WorkflowStep[] {
    return [
      new WorkflowStep({
        step_id: "route_intention",
        role: "route_intention",
        handler: this._llm_route_intention.bind(this),
        requires: new Set(["original_query", "context_queries", "skip_rewrite"]),
        produces: new Set(["needs_retrieval", "rewritten_query", "active_query", "next_step_query"]),
        capabilities: new Set(["llm"]),
        config: { llm_profile: this.retrieve_config.sufficiency_check_llm_profile }
      }),
      new WorkflowStep({
        step_id: "route_category",
        role: "route_category",
        handler: this._llm_route_category.bind(this),
        requires: new Set(["needs_retrieval", "active_query", "ctx", "store", "where"]),
        produces: new Set(["category_hits"]),
        capabilities: new Set(["llm"]),
        config: { llm_profile: this.retrieve_config.llm_ranking_llm_profile }
      }),
      new WorkflowStep({
        step_id: "sufficiency_after_category",
        role: "sufficiency_check",
        handler: this._llm_category_sufficiency.bind(this),
        requires: new Set(["needs_retrieval", "active_query", "context_queries", "category_hits"]),
        produces: new Set(["next_step_query", "proceed_to_items"]),
        capabilities: new Set(["llm"]),
        config: { llm_profile: this.retrieve_config.sufficiency_check_llm_profile }
      }),
      new WorkflowStep({
        step_id: "recall_items",
        role: "recall_items",
        handler: this._llm_recall_items.bind(this),
        requires: new Set(["needs_retrieval", "proceed_to_items", "ctx", "store", "where", "active_query", "category_hits"]),
        produces: new Set(["item_hits"]),
        capabilities: new Set(["llm"]),
        config: { llm_profile: this.retrieve_config.llm_ranking_llm_profile }
      }),
      new WorkflowStep({
        step_id: "sufficiency_after_items",
        role: "sufficiency_check",
        handler: this._llm_item_sufficiency.bind(this),
        requires: new Set(["needs_retrieval", "active_query", "context_queries", "item_hits"]),
        produces: new Set(["next_step_query", "proceed_to_resources"]),
        capabilities: new Set(["llm"]),
        config: { llm_profile: this.retrieve_config.sufficiency_check_llm_profile }
      }),
      new WorkflowStep({
        step_id: "recall_resources",
        role: "recall_resources",
        handler: this._llm_recall_resources.bind(this),
        requires: new Set(["needs_retrieval", "proceed_to_resources", "active_query", "ctx", "store", "where", "item_hits", "category_hits"]),
        produces: new Set(["resource_hits"]),
        capabilities: new Set(["llm"]),
        config: { llm_profile: this.retrieve_config.llm_ranking_llm_profile }
      }),
      new WorkflowStep({
        step_id: "build_context",
        role: "build_context",
        handler: this._llm_build_context.bind(this),
        requires: new Set(["needs_retrieval", "original_query", "rewritten_query"]),
        produces: new Set(["response"]),
        capabilities: new Set()
      })
    ];
  }

  private async _llm_route_intention(state: WorkflowState, stepContext: any): Promise<WorkflowState> {
    if (!state.route_intention) {
      return {
        ...state,
        needs_retrieval: true,
        rewritten_query: state.original_query,
        active_query: state.original_query,
        next_step_query: null,
        proceed_to_items: false,
        proceed_to_resources: false
      };
    }
    const llmClient = this._get_step_llm_client(stepContext);
    let [needsRetrieval, rewrittenQuery] = await this._decide_if_retrieval_needed(
      state.original_query as string,
      state.context_queries as Array<Record<string, unknown>>,
      null,
      undefined,
      llmClient
    );
    if (state.skip_rewrite) {
      rewrittenQuery = state.original_query as string;
    }
    return {
      ...state,
      needs_retrieval: needsRetrieval,
      rewritten_query: rewrittenQuery,
      active_query: rewrittenQuery,
      next_step_query: null,
      proceed_to_items: false,
      proceed_to_resources: false
    };
  }

  private async _llm_route_category(state: WorkflowState, stepContext: any): Promise<WorkflowState> {
    if (!state.needs_retrieval) {
      return { ...state, category_hits: [] };
    }
    const llmClient = this._get_step_llm_client(stepContext);
    const store = state.store as Database;
    const whereFilters = (state.where as Record<string, unknown>) ?? {};
    const categoryPool = await store.memory_category_repo.listCategories(whereFilters);
    const hits = await this._llm_rank_categories(state.active_query as string, this.retrieve_config.category.top_k, state.ctx as Context, store, llmClient, categoryPool);
    return { ...state, category_hits: hits, category_pool: categoryPool };
  }

  private async _llm_category_sufficiency(state: WorkflowState, stepContext: any): Promise<WorkflowState> {
    if (!state.needs_retrieval) {
      return { ...state, proceed_to_items: false };
    }
    if (!state.retrieve_category || !state.sufficiency_check) {
      return { ...state, proceed_to_items: true };
    }
    let retrievedContent = "";
    const hits = (state.category_hits as Array<Record<string, unknown>>) ?? [];
    if (hits.length) {
      retrievedContent = this._format_llm_category_content(hits);
    }
    const llmClient = this._get_step_llm_client(stepContext);
    const [needsMore, rewrittenQuery] = await this._decide_if_retrieval_needed(
      state.active_query as string,
      state.context_queries as Array<Record<string, unknown>>,
      retrievedContent || "No content retrieved yet.",
      undefined,
      llmClient
    );
    return { ...state, next_step_query: rewrittenQuery, active_query: rewrittenQuery, proceed_to_items: needsMore };
  }

  private async _llm_recall_items(state: WorkflowState, stepContext: any): Promise<WorkflowState> {
    if (!state.needs_retrieval || !state.proceed_to_items) {
      return { ...state, item_hits: [] };
    }
    const whereFilters = (state.where as Record<string, unknown>) ?? {};
    const categoryIds = (state.category_hits as Array<Record<string, any>>).map((cat) => cat.id);
    const llmClient = this._get_step_llm_client(stepContext);
    const store = state.store as Database;
    const itemsPool = await store.memory_item_repo.listItems(whereFilters);
    const relations = await store.category_item_repo.listRelations(whereFilters);
    const categoryPool = (state.category_pool as Record<string, any>) ?? (await store.memory_category_repo.listCategories(whereFilters));
    const itemHits = await this._llm_rank_items(
      state.active_query as string,
      this.retrieve_config.item.top_k,
      categoryIds,
      state.category_hits as Array<Record<string, any>>,
      state.ctx as Context,
      store,
      llmClient,
      categoryPool,
      itemsPool,
      relations
    );
    return { ...state, item_hits: itemHits, item_pool: itemsPool, relation_pool: relations };
  }

  private async _llm_item_sufficiency(state: WorkflowState, stepContext: any): Promise<WorkflowState> {
    if (!state.needs_retrieval) {
      return { ...state, proceed_to_resources: false };
    }
    if (!state.retrieve_item || !state.sufficiency_check) {
      return { ...state, proceed_to_resources: true };
    }
    let retrievedContent = "";
    const hits = (state.item_hits as Array<Record<string, any>>) ?? [];
    if (hits.length) {
      retrievedContent = this._format_llm_item_content(hits);
    }
    const llmClient = this._get_step_llm_client(stepContext);
    const [needsMore, rewrittenQuery] = await this._decide_if_retrieval_needed(
      state.active_query as string,
      state.context_queries as Array<Record<string, unknown>>,
      retrievedContent || "No content retrieved yet.",
      undefined,
      llmClient
    );
    return { ...state, next_step_query: rewrittenQuery, active_query: rewrittenQuery, proceed_to_resources: needsMore };
  }

  private async _llm_recall_resources(state: WorkflowState, stepContext: any): Promise<WorkflowState> {
    if (!state.needs_retrieval || !state.proceed_to_resources) {
      return { ...state, resource_hits: [] };
    }
    const llmClient = this._get_step_llm_client(stepContext);
    const store = state.store as Database;
    const whereFilters = (state.where as Record<string, unknown>) ?? {};
    const resourcePool = await store.resource_repo.listResources(whereFilters);
    const itemsPool = (state.item_pool as Record<string, any>) ?? (await store.memory_item_repo.listItems(whereFilters));
    const resourceHits = await this._llm_rank_resources(
      state.active_query as string,
      this.retrieve_config.resource.top_k,
      state.category_hits as Array<Record<string, any>>,
      state.item_hits as Array<Record<string, any>>,
      state.ctx as Context,
      store,
      llmClient,
      itemsPool,
      resourcePool
    );
    return { ...state, resource_hits: resourceHits, resource_pool: resourcePool };
  }

  private _llm_build_context(state: WorkflowState): WorkflowState {
    const response: Record<string, unknown> = {
      needs_retrieval: Boolean(state.needs_retrieval),
      original_query: state.original_query,
      rewritten_query: state.rewritten_query ?? state.original_query,
      next_step_query: state.next_step_query,
      categories: [],
      items: [],
      resources: []
    };
    if (state.needs_retrieval) {
      response.categories = [...((state.category_hits as any[]) ?? [])];
      response.items = [...((state.item_hits as any[]) ?? [])];
      response.resources = [...((state.resource_hits as any[]) ?? [])];
    }
    return { ...state, response };
  }

  private async _rank_categories_by_summary(
    queryVec: number[],
    topK: number,
    ctx: Context,
    store: Database,
    embedClient?: any,
    categories?: Record<string, any>
  ): Promise<[Array<[string, number]>, Record<string, string>]> {
    const categoryPool = categories ?? (store.memory_category_repo as any).categories;
    const entries = Object.entries(categoryPool as Record<string, { summary?: string }>)
      .filter(([, cat]) => Boolean(cat.summary))
      .map(([cid, cat]) => [cid, cat.summary as string]);
    if (!entries.length) return [[], {}];
    const summaryTexts = entries.map(([, summary]) => summary);
    const client = embedClient ?? this._get_llm_client();
    const summaryEmbeddings = await client.embed(summaryTexts);
    const corpus = entries.map(([cid], idx) => [cid, summaryEmbeddings[idx]] as [string, number[]]);
    const hits = cosineTopK(queryVec, corpus, topK);
    const summaryLookup: Record<string, string> = Object.fromEntries(entries as Array<[string, string]>);
    return [hits, summaryLookup];
  }

  private async _decide_if_retrieval_needed(
    query: string,
    contextQueries: Array<Record<string, unknown>> | null,
    retrievedContent?: string | null,
    systemPrompt?: string | null,
    llmClient?: any
  ): Promise<[boolean, string]> {
    const historyText = this._format_query_context(contextQueries ?? []);
    const contentText = retrievedContent ?? "No content retrieved yet.";
    const prompt = this.retrieve_config.sufficiency_check_prompt || PRE_RETRIEVAL_USER_PROMPT;
    const userPrompt = prompt
      .replaceAll("{query}", this._escape_prompt_value(query))
      .replaceAll("{conversation_history}", this._escape_prompt_value(historyText))
      .replaceAll("{retrieved_content}", this._escape_prompt_value(contentText));
    const sysPrompt = systemPrompt ?? PRE_RETRIEVAL_SYSTEM_PROMPT;
    const client = llmClient ?? this._get_llm_client();
    const response = await client.summarize(userPrompt, { system_prompt: sysPrompt });
    const decision = this._extract_decision(response);
    const rewritten = this._extract_rewritten_query(response) ?? query;
    return [decision === "RETRIEVE", rewritten];
  }

  private _format_query_context(queries: Array<Record<string, unknown>> | null): string {
    if (!queries || !queries.length) return "No query context.";
    const lines: string[] = [];
    for (const q of queries) {
      if (typeof q === "string") {
        lines.push(`- ${q}`);
      } else if (q && typeof q === "object") {
        const role = (q as any).role ?? "user";
        const content = (q as any).content;
        let text = "";
        if (content && typeof content === "object") {
          text = (content as any).text ?? "";
        } else if (typeof content === "string") {
          text = content;
        } else {
          text = String(content ?? "");
        }
        lines.push(`- [${role}]: ${text}`);
      } else {
        lines.push(`- ${String(q)}`);
      }
    }
    return lines.join("\n");
  }

  private _extract_query_text(query: Record<string, any> | string): string {
    if (typeof query === "string") return query;
    if (!query || typeof query !== "object") throw new TypeError("INVALID");
    const content = query.content;
    if (content && typeof content === "object") {
      const text = (content as any).text ?? "";
      if (!text) throw new Error("EMPTY");
      return String(text);
    }
    if (typeof content === "string") {
      return content;
    }
    throw new TypeError("INVALID");
  }

  private _extract_decision(raw: string): string {
    if (!raw) return "RETRIEVE";
    const match = raw.match(/<decision>([\s\S]*?)<\/decision>/i);
    if (match) {
      const decision = match[1].trim().toUpperCase();
      if (decision.includes("NO_RETRIEVE") || decision.includes("NO RETRIEVE")) return "NO_RETRIEVE";
      if (decision.includes("RETRIEVE")) return "RETRIEVE";
    }
    const upper = raw.trim().toUpperCase();
    if (upper.includes("NO_RETRIEVE") || upper.includes("NO RETRIEVE")) return "NO_RETRIEVE";
    return "RETRIEVE";
  }

  private _extract_rewritten_query(raw: string): string | null {
    const match = raw.match(/<rewritten_query>([\s\S]*?)<\/rewritten_query>/i);
    return match ? match[1].trim() : null;
  }

  private _materialize_hits(hits: Array<[string, number]>, pool: Record<string, any>): Array<Record<string, unknown>> {
    const out: Array<Record<string, unknown>> = [];
    for (const [id, score] of hits) {
      const obj = pool[id];
      if (!obj) continue;
      const data = this._model_dump_without_embeddings(obj);
      data.score = score;
      out.push(data);
    }
    return out;
  }

  private _format_category_content(hits: Array<[string, number]>, summaries: Record<string, string>, store: Database, categories?: Record<string, any>): string {
    const categoryPool = categories ?? (store.memory_category_repo as any).categories;
    const lines: string[] = [];
    for (const [cid, score] of hits) {
      const cat = categoryPool[cid];
      if (!cat) continue;
      const summary = summaries[cid] || cat.summary || "";
      lines.push(`Category: ${cat.name}\nSummary: ${summary}\nScore: ${score.toFixed(3)}`);
    }
    return lines.join("\n\n").trim();
  }

  private _format_item_content(hits: Array<[string, number]>, store: Database, items?: Record<string, any>): string {
    const itemPool = items ?? (store.memory_item_repo as any).items;
    const lines: string[] = [];
    for (const [iid, score] of hits) {
      const item = itemPool[iid];
      if (!item) continue;
      lines.push(`Memory Item (${item.memory_type}): ${item.summary}\nScore: ${score.toFixed(3)}`);
    }
    return lines.join("\n\n").trim();
  }

  private _format_resource_content(hits: Array<[string, number]>, store: Database, resources?: Record<string, any>): string {
    const resourcePool = resources ?? (store.resource_repo as any).resources;
    const lines: string[] = [];
    for (const [rid, score] of hits) {
      const res = resourcePool[rid];
      if (!res) continue;
      const caption = res.caption || `Resource ${res.url}`;
      lines.push(`Resource: ${caption}\nScore: ${score.toFixed(3)}`);
    }
    return lines.join("\n\n").trim();
  }

  private _resource_caption_corpus(store: Database, resources?: Record<string, any>): Array<[string, number[]]> {
    const resourcePool = resources ?? (store.resource_repo as any).resources;
    const corpus: Array<[string, number[]]> = [];
    for (const [rid, res] of Object.entries(resourcePool)) {
      if ((res as any).embedding) {
        corpus.push([rid, (res as any).embedding]);
      }
    }
    return corpus;
  }

  private _format_categories_for_llm(store: Database, categoryIds?: string[] | null, categories?: Record<string, any>): string {
    let categoriesToFormat = categories ?? (store.memory_category_repo as any).categories;
    if (categoryIds && categoryIds.length) {
      categoriesToFormat = Object.fromEntries(Object.entries(categoriesToFormat).filter(([cid]) => categoryIds.includes(cid)));
    }
    if (!Object.keys(categoriesToFormat).length) return "No categories available.";
    const lines: string[] = [];
    for (const [cid, cat] of Object.entries(categoriesToFormat)) {
      lines.push(`ID: ${cid}`);
      lines.push(`Name: ${(cat as any).name}`);
      if ((cat as any).description) lines.push(`Description: ${(cat as any).description}`);
      if ((cat as any).summary) lines.push(`Summary: ${(cat as any).summary}`);
      lines.push("---");
    }
    return lines.join("\n");
  }

  private _format_items_for_llm(store: Database, categoryIds?: string[] | null, items?: Record<string, any>, relations?: any[]): string {
    const itemPool = items ?? (store.memory_item_repo as any).items;
    const relationPool = relations ?? (store.category_item_repo as any).relations;
    let itemsToFormat: any[] = [];
    const seen = new Set<string>();
    if (categoryIds && categoryIds.length) {
      for (const rel of relationPool) {
        if (categoryIds.includes(rel.category_id)) {
          const item = itemPool[rel.item_id];
          if (item && !seen.has(item.id)) {
            itemsToFormat.push(item);
            seen.add(item.id);
          }
        }
      }
    } else {
      itemsToFormat = Object.values(itemPool);
    }
    if (!itemsToFormat.length) return "No memory items available.";
    const lines: string[] = [];
    for (const item of itemsToFormat) {
      lines.push(`ID: ${item.id}`);
      lines.push(`Type: ${item.memory_type}`);
      lines.push(`Summary: ${item.summary}`);
      lines.push("---");
    }
    return lines.join("\n");
  }

  private _format_resources_for_llm(store: Database, itemIds?: string[] | null, items?: Record<string, any>, resources?: Record<string, any>): string {
    const resourcePool = resources ?? (store.resource_repo as any).resources;
    const itemPool = items ?? (store.memory_item_repo as any).items;
    let resourcesToFormat: any[] = [];
    if (itemIds && itemIds.length) {
      const resourceIds = new Set(itemIds.map((id) => itemPool[id]?.resource_id).filter(Boolean));
      resourcesToFormat = [...resourceIds].map((rid) => resourcePool[rid]).filter(Boolean);
    } else {
      resourcesToFormat = Object.values(resourcePool);
    }
    if (!resourcesToFormat.length) return "No resources available.";
    const lines: string[] = [];
    for (const res of resourcesToFormat) {
      lines.push(`ID: ${res.id}`);
      lines.push(`URL: ${res.url}`);
      lines.push(`Modality: ${res.modality}`);
      if (res.caption) lines.push(`Caption: ${res.caption}`);
      lines.push("---");
    }
    return lines.join("\n");
  }

  private async _llm_rank_categories(
    query: string,
    topK: number,
    ctx: Context,
    store: Database,
    llmClient?: any,
    categories?: Record<string, any>
  ): Promise<Array<Record<string, unknown>>> {
    const categoryPool = categories ?? (store.memory_category_repo as any).categories;
    if (!Object.keys(categoryPool).length) return [];
    const categoriesData = this._format_categories_for_llm(store, null, categoryPool);
    const prompt = LLM_CATEGORY_RANKER_PROMPT
      .replaceAll("{query}", this._escape_prompt_value(query))
      .replaceAll("{top_k}", String(topK))
      .replaceAll("{categories_data}", this._escape_prompt_value(categoriesData));
    const client = llmClient ?? this._get_llm_client();
    const response = await client.summarize(prompt, { system_prompt: null });
    return this._parse_llm_category_response(response, store, categoryPool);
  }

  private async _llm_rank_items(
    query: string,
    topK: number,
    categoryIds: string[],
    categoryHits: Array<Record<string, any>>,
    ctx: Context,
    store: Database,
    llmClient?: any,
    categories?: Record<string, any>,
    items?: Record<string, any>,
    relations?: any[]
  ): Promise<Array<Record<string, unknown>>> {
    if (!categoryIds.length) return [];
    const itemPool = items ?? (store.memory_item_repo as any).items;
    const itemsData = this._format_items_for_llm(store, categoryIds, itemPool, relations);
    if (itemsData === "No memory items available.") return [];
    const relevantCategoriesInfo = categoryHits.map((cat) => `- ${cat.name}: ${cat.summary ?? cat.description ?? ""}`).join("\n");
    const prompt = LLM_ITEM_RANKER_PROMPT
      .replaceAll("{query}", this._escape_prompt_value(query))
      .replaceAll("{top_k}", String(topK))
      .replaceAll("{relevant_categories}", this._escape_prompt_value(relevantCategoriesInfo))
      .replaceAll("{items_data}", this._escape_prompt_value(itemsData));
    const client = llmClient ?? this._get_llm_client();
    const response = await client.summarize(prompt, { system_prompt: null });
    return this._parse_llm_item_response(response, store, itemPool);
  }

  private async _llm_rank_resources(
    query: string,
    topK: number,
    categoryHits: Array<Record<string, any>>,
    itemHits: Array<Record<string, any>>,
    ctx: Context,
    store: Database,
    llmClient?: any,
    items?: Record<string, any>,
    resources?: Record<string, any>
  ): Promise<Array<Record<string, unknown>>> {
    const itemIds = itemHits.map((item) => item.id);
    if (!itemIds.length) return [];
    const itemPool = items ?? (store.memory_item_repo as any).items;
    const resourcePool = resources ?? (store.resource_repo as any).resources;
    const resourcesData = this._format_resources_for_llm(store, itemIds, itemPool, resourcePool);
    if (resourcesData === "No resources available.") return [];
    const contextParts: string[] = [];
    if (categoryHits.length) {
      contextParts.push("Relevant Categories:");
      contextParts.push(...categoryHits.map((cat) => `- ${cat.name}`));
    }
    if (itemHits.length) {
      contextParts.push("\nRelevant Memory Items:");
      contextParts.push(...itemHits.slice(0, 3).map((item) => `- ${String(item.summary ?? "").slice(0, 100)}...`));
    }
    const contextInfo = contextParts.join("\n");
    const prompt = LLM_RESOURCE_RANKER_PROMPT
      .replaceAll("{query}", this._escape_prompt_value(query))
      .replaceAll("{top_k}", String(topK))
      .replaceAll("{context_info}", this._escape_prompt_value(contextInfo))
      .replaceAll("{resources_data}", this._escape_prompt_value(resourcesData));
    const client = llmClient ?? this._get_llm_client();
    const response = await client.summarize(prompt, { system_prompt: null });
    return this._parse_llm_resource_response(response, store, resourcePool);
  }

  private _parse_llm_category_response(raw: string, store: Database, categories?: Record<string, any>): Array<Record<string, unknown>> {
    const categoryPool = categories ?? (store.memory_category_repo as any).categories;
    const results: Array<Record<string, unknown>> = [];
    try {
      const jsonBlob = this._extract_json_blob(raw);
      const parsed = JSON.parse(jsonBlob);
      if (Array.isArray(parsed.categories)) {
        for (const catId of parsed.categories) {
          if (typeof catId === "string" && categoryPool[catId]) {
            results.push(this._model_dump_without_embeddings(categoryPool[catId]));
          }
        }
      }
    } catch {
      return results;
    }
    return results;
  }

  private _parse_llm_item_response(raw: string, store: Database, items?: Record<string, any>): Array<Record<string, unknown>> {
    const itemPool = items ?? (store.memory_item_repo as any).items;
    const results: Array<Record<string, unknown>> = [];
    try {
      const jsonBlob = this._extract_json_blob(raw);
      const parsed = JSON.parse(jsonBlob);
      if (Array.isArray(parsed.items)) {
        for (const itemId of parsed.items) {
          if (typeof itemId === "string" && itemPool[itemId]) {
            results.push(this._model_dump_without_embeddings(itemPool[itemId]));
          }
        }
      }
    } catch {
      return results;
    }
    return results;
  }

  private _parse_llm_resource_response(raw: string, store: Database, resources?: Record<string, any>): Array<Record<string, unknown>> {
    const resourcePool = resources ?? (store.resource_repo as any).resources;
    const results: Array<Record<string, unknown>> = [];
    try {
      const jsonBlob = this._extract_json_blob(raw);
      const parsed = JSON.parse(jsonBlob);
      if (Array.isArray(parsed.resources)) {
        for (const resId of parsed.resources) {
          if (typeof resId === "string" && resourcePool[resId]) {
            results.push(this._model_dump_without_embeddings(resourcePool[resId]));
          }
        }
      }
    } catch {
      return results;
    }
    return results;
  }

  private _format_llm_category_content(hits: Array<Record<string, any>>): string {
    return hits
      .map((cat) => {
        const summary = cat.summary ?? cat.description ?? "";
        return `Category: ${cat.name}\nSummary: ${summary}`;
      })
      .join("\n\n")
      .trim();
  }

  private _format_llm_item_content(hits: Array<Record<string, any>>): string {
    return hits
      .map((item) => `Memory Item (${item.memory_type}): ${item.summary}`)
      .join("\n\n")
      .trim();
  }

  private _format_llm_resource_content(hits: Array<Record<string, any>>): string {
    return hits
      .map((res) => {
        const caption = res.caption ?? `Resource ${res.url}`;
        return `Resource: ${caption}`;
      })
      .join("\n\n")
      .trim();
  }
}

/* ------------------------------------------------------------------ */
/*  Merge helpers (exported for unit testing)                          */
/* ------------------------------------------------------------------ */

/**
 * Merge retrieve results from multiple scopes into a single ranked list.
 *
 * - Applies weight multiplier to each hit's score
 * - Deduplicates by `id`, keeping the highest weighted score
 * - Sorts descending by weighted score
 * - Limits to `topK` results
 */
export function mergeRetrieveResults(
  scopeResults: Array<{ label: string; weight: number; result: Record<string, unknown> }>,
  topK: number
): { categories: Array<Record<string, unknown>>; items: Array<Record<string, unknown>>; resources: Array<Record<string, unknown>> } {
  return {
    categories: mergeHits(scopeResults, "categories", topK),
    items: mergeHits(scopeResults, "items", topK),
    resources: mergeHits(scopeResults, "resources", topK)
  };
}

function mergeHits(
  scopeResults: Array<{ label: string; weight: number; result: Record<string, unknown> }>,
  field: string,
  topK: number
): Array<Record<string, unknown>> {
  const best = new Map<string, { item: Record<string, unknown>; weightedScore: number; sourceScope: string }>();

  for (const { label, weight, result } of scopeResults) {
    const hits = (result as Record<string, unknown>)[field] as Array<Record<string, unknown>> | undefined;
    if (!hits || !Array.isArray(hits)) continue;

    for (const hit of hits) {
      const id = hit.id as string | undefined;
      if (!id) continue;

      const rawScore = typeof hit.score === "number" ? hit.score : 0;
      const weightedScore = rawScore * weight;

      const existing = best.get(id);
      if (!existing || existing.weightedScore < weightedScore) {
        best.set(id, { item: hit, weightedScore, sourceScope: label });
      }
    }
  }

  const merged = [...best.values()];
  merged.sort((a, b) => b.weightedScore - a.weightedScore);

  return merged.slice(0, topK).map(({ item, weightedScore, sourceScope }) => ({
    ...item,
    score: weightedScore,
    _source_scope: sourceScope
  }));
}
