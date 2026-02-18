import { PROMPT as CATEGORY_SUMMARY_PROMPT } from "../prompts/category_summary/category.js";
import { DEFAULT_CATEGORY_SUMMARY_PROMPT_ORDINAL } from "../prompts/category_summary/index.js";
import { DEFAULT_MEMORY_CUSTOM_PROMPT_ORDINAL } from "../prompts/memory_type/index.js";

export type MemoryType = "profile" | "event" | "knowledge" | "behavior" | "skill";

export interface PromptBlock {
  label?: string | null;
  ordinal?: number;
  prompt?: string | null;
}

export type CustomPrompt = Record<string, PromptBlock>;

const completePromptBlocks = (prompt: CustomPrompt, defaults: Record<string, number>): CustomPrompt => {
  const completed: CustomPrompt = { ...prompt };
  for (const [key, ordinal] of Object.entries(defaults)) {
    if (!completed[key]) {
      completed[key] = { ordinal };
    }
  }
  return completed;
};

export interface CategoryConfig {
  name: string;
  description?: string;
  target_length?: number | null;
  summary_prompt?: string | CustomPrompt | null;
}

export interface LazyLLMSource {
  source?: string | null;
  llm_source?: string | null;
  embed_source?: string | null;
  vlm_source?: string | null;
  stt_source?: string | null;
  vlm_model?: string;
  stt_model?: string;
}

export interface LLMConfig {
  provider: string;
  base_url: string;
  api_key: string;
  chat_model: string;
  client_backend: string;
  lazyllm_source: LazyLLMSource;
  endpoint_overrides: Record<string, string>;
  embed_model: string;
  embed_batch_size: number;
}

export interface BlobConfig {
  provider: string;
  resources_dir: string;
  preprocessed_dir: string;
  keep_imported_resource_after_memorize: boolean;
  keep_preprocessed_data_after_memorize: boolean;
}

export interface RetrieveCategoryConfig {
  enabled: boolean;
  top_k: number;
}

export interface RetrieveItemConfig {
  enabled: boolean;
  top_k: number;
}

export interface RetrieveResourceConfig {
  enabled: boolean;
  top_k: number;
}

export interface RetrieveConfig {
  method: "rag" | "llm";
  route_intention: boolean;
  category: RetrieveCategoryConfig;
  item: RetrieveItemConfig;
  resource: RetrieveResourceConfig;
  sufficiency_check: boolean;
  sufficiency_check_prompt: string;
  sufficiency_check_llm_profile: string;
  llm_ranking_llm_profile: string;
}

export interface MemorizeConfig {
  category_assign_threshold: number;
  multimodal_preprocess_prompts: Record<string, string | CustomPrompt>;
  preprocess_llm_profile: string;
  memory_types: string[];
  memory_type_prompts: Record<string, string | CustomPrompt>;
  memory_extract_llm_profile: string;
  memory_categories: CategoryConfig[];
  default_category_summary_prompt: string | CustomPrompt;
  default_category_summary_target_length: number;
  category_update_llm_profile: string;
}

export interface PatchConfig {}

export interface UserModel {
  fields: string[];
  parse(input?: Record<string, unknown> | null): Record<string, unknown>;
}

const requireWorkspaceId = (input?: Record<string, unknown> | null): string => {
  const value = input?.workspace_id;
  if (typeof value !== "string" || !value.trim()) {
    throw new Error("workspace_id_required");
  }
  return value.trim();
};

export const DefaultUserModel: UserModel = {
  fields: ["workspace_id", "user_id"],
  parse(input?: Record<string, unknown> | null): Record<string, unknown> {
    const workspaceId = requireWorkspaceId(input);
    const parsed: Record<string, unknown> = { workspace_id: workspaceId };
    if (typeof input?.user_id === "string" && input.user_id.trim()) {
      parsed.user_id = input.user_id.trim();
    }
    return parsed;
  }
};

/**
 * Multi-agent user model for scenarios where multiple AI agents
 * share a single data store with isolated memories.
 *
 * Scoping fields:
 *  - workspace_id: Tenant/workspace boundary (required)
 *  - agent_id: Identifies the AI agent
 *  - channel_id: Identifies the communication channel (e.g. Slack channel)
 *  - user_id: Identifies the end user interacting with the agent
 *  - memory_purpose: Classifies the kind of memory (e.g. "role", "knowledge", "channel", "user_understanding")
 */
export const MultiAgentUserModel: UserModel = {
  fields: ["workspace_id", "agent_id", "channel_id", "user_id", "memory_purpose"],
  parse(input?: Record<string, unknown> | null): Record<string, unknown> {
    const workspaceId = requireWorkspaceId(input);
    const parsed: Record<string, unknown> = { workspace_id: workspaceId };
    for (const field of ["agent_id", "channel_id", "user_id", "memory_purpose"]) {
      const value = input?.[field];
      if (typeof value === "string" && value.trim()) {
        parsed[field] = value.trim();
      }
    }
    return parsed;
  }
};

export interface UserConfig {
  model: UserModel;
}

export interface MetadataStoreConfig {
  provider: "inmemory" | "postgres" | "sqlite" | "dynamodb";
  ddl_mode: "create" | "validate";
  dsn?: string | null;
  region?: string | null;
  table_prefix?: string | null;
  endpoint?: string | null;
}

export interface VectorIndexConfig {
  provider: "bruteforce" | "pgvector" | "s3vectors" | "none";
  dsn?: string | null;
  vector_bucket_name?: string | null;
  index_prefix?: string | null;
  region?: string | null;
  dimension?: number | null;
}

export interface DatabaseConfig {
  metadata_store: MetadataStoreConfig;
  vector_index?: VectorIndexConfig | null;
}

export class LLMProfilesConfig {
  private readonly root: Record<string, LLMConfig>;

  constructor(data?: Record<string, Partial<LLMConfig>>) {
    const normalized: Record<string, LLMConfig> = {};
    if (data) {
      for (const [key, value] of Object.entries(data)) {
        normalized[key] = normalizeLLMConfig(value);
      }
    }
    if (!normalized.default) {
      normalized.default = normalizeLLMConfig();
    }
    if (!normalized.embedding) {
      normalized.embedding = normalized.default;
    }
    this.root = normalized;
  }

  get profiles(): Record<string, LLMConfig> {
    return this.root;
  }

  get default(): LLMConfig {
    return this.root.default ?? normalizeLLMConfig();
  }

  get(key: string, fallback?: LLMConfig): LLMConfig | undefined {
    return this.root[key] ?? fallback;
  }
}

export const normalizeLLMConfig = (input?: Partial<LLMConfig>): LLMConfig => {
  const cfg: LLMConfig = {
    provider: input?.provider ?? "openai",
    base_url: input?.base_url ?? "https://api.openai.com/v1",
    api_key: input?.api_key ?? "OPENAI_API_KEY",
    chat_model: input?.chat_model ?? "gpt-4o-mini",
    client_backend: input?.client_backend ?? "sdk",
    lazyllm_source: {
      source: input?.lazyllm_source?.source ?? null,
      llm_source: input?.lazyllm_source?.llm_source ?? null,
      embed_source: input?.lazyllm_source?.embed_source ?? null,
      vlm_source: input?.lazyllm_source?.vlm_source ?? null,
      stt_source: input?.lazyllm_source?.stt_source ?? null,
      vlm_model: input?.lazyllm_source?.vlm_model ?? "qwen-vl-plus",
      stt_model: input?.lazyllm_source?.stt_model ?? "qwen-audio-turbo"
    },
    endpoint_overrides: { ...(input?.endpoint_overrides ?? {}) },
    embed_model: input?.embed_model ?? "text-embedding-3-small",
    embed_batch_size: input?.embed_batch_size ?? 1
  };

  if (cfg.provider === "grok") {
    if (cfg.base_url === "https://api.openai.com/v1") {
      cfg.base_url = "https://api.x.ai/v1";
    }
    if (cfg.api_key === "OPENAI_API_KEY") {
      cfg.api_key = "XAI_API_KEY";
    }
    if (cfg.chat_model === "gpt-4o-mini") {
      cfg.chat_model = "grok-2-latest";
    }
  }

  return cfg;
};

export const normalizeBlobConfig = (input?: Partial<BlobConfig>): BlobConfig => {
  const resourcesDir = input?.resources_dir ?? "./data/resources";
  return {
    provider: input?.provider ?? "local",
    resources_dir: resourcesDir,
    preprocessed_dir: input?.preprocessed_dir ?? `${resourcesDir}/preprocessed`,
    keep_imported_resource_after_memorize: input?.keep_imported_resource_after_memorize ?? true,
    keep_preprocessed_data_after_memorize: input?.keep_preprocessed_data_after_memorize ?? false
  };
};

export const normalizeRetrieveConfig = (input?: Partial<RetrieveConfig>): RetrieveConfig => ({
  method: (input?.method ?? "rag") as "rag" | "llm",
  route_intention: input?.route_intention ?? true,
  category: {
    enabled: input?.category?.enabled ?? true,
    top_k: input?.category?.top_k ?? 5
  },
  item: {
    enabled: input?.item?.enabled ?? true,
    top_k: input?.item?.top_k ?? 5
  },
  resource: {
    enabled: input?.resource?.enabled ?? true,
    top_k: input?.resource?.top_k ?? 5
  },
  sufficiency_check: input?.sufficiency_check ?? true,
  sufficiency_check_prompt: input?.sufficiency_check_prompt ?? "",
  sufficiency_check_llm_profile: input?.sufficiency_check_llm_profile ?? "default",
  llm_ranking_llm_profile: input?.llm_ranking_llm_profile ?? "default"
});

const defaultCategories: CategoryConfig[] = [
  { name: "personal_info", description: "Personal information about the user" },
  { name: "preferences", description: "User preferences, likes and dislikes" },
  { name: "relationships", description: "Information about relationships with others" },
  { name: "activities", description: "Activities, hobbies, and interests" },
  { name: "goals", description: "Goals, aspirations, and objectives" },
  { name: "experiences", description: "Past experiences and events" },
  { name: "knowledge", description: "Knowledge, facts, and learned information" },
  { name: "opinions", description: "Opinions, viewpoints, and perspectives" },
  { name: "habits", description: "Habits, routines, and patterns" },
  { name: "work_life", description: "Work-related information and professional life" }
];

export const normalizeMemorizeConfig = (input?: Partial<MemorizeConfig>): MemorizeConfig => {
  const multimodal_prompts = { ...(input?.multimodal_preprocess_prompts ?? {}) };
  const memory_type_prompts: Record<string, string | CustomPrompt> = { ...(input?.memory_type_prompts ?? {}) };
  for (const [key, value] of Object.entries(memory_type_prompts)) {
    if (value && typeof value === "object") {
      memory_type_prompts[key] = completePromptBlocks(value as CustomPrompt, DEFAULT_MEMORY_CUSTOM_PROMPT_ORDINAL);
    }
  }
  let default_category_summary_prompt: string | CustomPrompt =
    (input?.default_category_summary_prompt ?? CATEGORY_SUMMARY_PROMPT) as string | CustomPrompt;
  if (default_category_summary_prompt && typeof default_category_summary_prompt === "object") {
    default_category_summary_prompt = completePromptBlocks(
      default_category_summary_prompt as CustomPrompt,
      DEFAULT_CATEGORY_SUMMARY_PROMPT_ORDINAL
    );
  }

  return {
    category_assign_threshold: input?.category_assign_threshold ?? 0.25,
    multimodal_preprocess_prompts: multimodal_prompts,
    preprocess_llm_profile: input?.preprocess_llm_profile ?? "default",
    memory_types: input?.memory_types ?? ["profile", "event"],
    memory_type_prompts,
    memory_extract_llm_profile: input?.memory_extract_llm_profile ?? "default",
    memory_categories: input?.memory_categories ?? defaultCategories,
    default_category_summary_prompt,
    default_category_summary_target_length: input?.default_category_summary_target_length ?? 400,
    category_update_llm_profile: input?.category_update_llm_profile ?? "default"
  };
};

export const normalizeUserConfig = (input?: Partial<UserConfig>): UserConfig => ({
  model: input?.model ?? DefaultUserModel
});

export const normalizeDatabaseConfig = (input?: Partial<DatabaseConfig>): DatabaseConfig => {
  const metadata_store: MetadataStoreConfig = {
    provider: (input?.metadata_store?.provider ?? "inmemory") as MetadataStoreConfig["provider"],
    ddl_mode: (input?.metadata_store?.ddl_mode ?? "create") as "create" | "validate",
    dsn: input?.metadata_store?.dsn ?? null,
    region: input?.metadata_store?.region ?? null,
    table_prefix: input?.metadata_store?.table_prefix ?? null,
    endpoint: input?.metadata_store?.endpoint ?? null
  };
  let vector_index: VectorIndexConfig | null | undefined = input?.vector_index;
  if (!vector_index) {
    if (metadata_store.provider === "postgres") {
      vector_index = { provider: "pgvector", dsn: metadata_store.dsn ?? null };
    } else if (metadata_store.provider === "dynamodb") {
      vector_index = { provider: "s3vectors", dsn: null };
    } else {
      vector_index = { provider: "bruteforce", dsn: null };
    }
  } else if (vector_index.provider === "pgvector" && !vector_index.dsn) {
    vector_index = { ...vector_index, dsn: metadata_store.dsn ?? null };
  }
  return { metadata_store, vector_index };
};
