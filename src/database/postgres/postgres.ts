import { Pool } from "pg";
import type { Database as DatabaseInterface } from "../interfaces.js";
import { DatabaseState } from "../state.js";
import { PostgresCategoryItemRepository } from "./repositories/category_item_repo.js";
import { PostgresMemoryCategoryRepository } from "./repositories/memory_category_repo.js";
import { PostgresMemoryItemRepository } from "./repositories/memory_item_repo.js";
import { PostgresResourceRepository } from "./repositories/resource_repo.js";

export interface PostgresConfig {
  dsn: string;
  ddl_mode?: "create" | "validate";
  scopeFields: string[];
  vector_provider?: string | null;
}

export class PostgresStore implements DatabaseInterface {
  resources: DatabaseInterface["resources"];
  items: DatabaseInterface["items"];
  categories: DatabaseInterface["categories"];
  relations: DatabaseInterface["relations"];

  resource_repo: DatabaseInterface["resource_repo"];
  memory_category_repo: DatabaseInterface["memory_category_repo"];
  memory_item_repo: DatabaseInterface["memory_item_repo"];
  category_item_repo: DatabaseInterface["category_item_repo"];

  private readonly pool: Pool;
  private readonly state: DatabaseState;
  private readonly useVector: boolean;
  private readonly readyPromise: Promise<void>;

  constructor(config: PostgresConfig) {
    this.pool = new Pool({ connectionString: config.dsn });
    this.state = new DatabaseState();
    this.useVector = config.vector_provider === "pgvector";
    this.resources = this.state.resources;
    this.items = this.state.items;
    this.categories = this.state.categories;
    this.relations = this.state.relations;

    this.readyPromise = this.ensureSchema(config.scopeFields, config.ddl_mode ?? "create").then(async () => {
      await this.resource_repo.loadExisting();
      await this.memory_category_repo.loadExisting();
      await this.memory_item_repo.loadExisting();
      await this.category_item_repo.loadExisting();
    });

    this.resource_repo = new PostgresResourceRepository(this.pool, this.state, config.scopeFields);
    this.memory_category_repo = new PostgresMemoryCategoryRepository(this.pool, this.state, config.scopeFields);
    this.memory_item_repo = new PostgresMemoryItemRepository(this.pool, this.state, config.scopeFields, this.useVector);
    this.category_item_repo = new PostgresCategoryItemRepository(this.pool, this.state, config.scopeFields);

    void this.readyPromise;
  }

  async waitUntilReady(): Promise<void> {
    await this.readyPromise;
  }

  private async ensureSchema(scopeFields: string[], ddlMode: "create" | "validate"): Promise<void> {
    const scopeColumns = scopeFields.map((field) => `${field} TEXT`).join(", ");
    const scopeSegment = scopeColumns ? `, ${scopeColumns}` : "";
    const createStatements = [
      `CREATE TABLE IF NOT EXISTS resources (
        id TEXT PRIMARY KEY,
        created_at TIMESTAMPTZ,
        updated_at TIMESTAMPTZ,
        url TEXT NOT NULL,
        modality TEXT NOT NULL,
        local_path TEXT NOT NULL,
        preprocessed_path TEXT,
        caption TEXT,
        embedding VECTOR${scopeSegment}
      )`,
      `CREATE TABLE IF NOT EXISTS memory_items (
        id TEXT PRIMARY KEY,
        created_at TIMESTAMPTZ,
        updated_at TIMESTAMPTZ,
        resource_id TEXT REFERENCES resources(id) ON DELETE CASCADE,
        memory_type TEXT NOT NULL,
        summary TEXT NOT NULL,
        embedding VECTOR,
        happened_at TIMESTAMPTZ,
        extra JSONB${scopeSegment}
      )`,
      `CREATE TABLE IF NOT EXISTS memory_categories (
        id TEXT PRIMARY KEY,
        created_at TIMESTAMPTZ,
        updated_at TIMESTAMPTZ,
        name TEXT NOT NULL,
        description TEXT NOT NULL,
        embedding VECTOR,
        summary TEXT${scopeSegment}
      )`,
      `CREATE TABLE IF NOT EXISTS category_items (
        id TEXT PRIMARY KEY,
        created_at TIMESTAMPTZ,
        updated_at TIMESTAMPTZ,
        item_id TEXT NOT NULL REFERENCES memory_items(id) ON DELETE CASCADE,
        category_id TEXT NOT NULL REFERENCES memory_categories(id) ON DELETE CASCADE${scopeSegment}
      )`,
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_category_items_unique ON category_items (item_id, category_id)`
    ];

    if (ddlMode === "create") {
      try {
        await this.pool.query("CREATE EXTENSION IF NOT EXISTS vector");
      } catch (err) {
        const check = await this.pool.query("SELECT 1 FROM pg_extension WHERE extname = 'vector'");
        if (!check.rows?.length) {
          throw err;
        }
      }
      await this.migrateLegacySchema();
      for (const statement of createStatements) {
        await this.pool.query(statement);
      }
      return;
    }

    const result = await this.pool.query("SELECT table_name FROM information_schema.tables WHERE table_schema='public'");
    const tables = result.rows.map((row: { table_name: string }) => row.table_name);
    const required = ["resources", "memory_items", "memory_categories", "category_items"];
    for (const table of required) {
      if (!tables.includes(table)) {
        throw new Error(`Postgres schema validation failed: missing table ${table}`);
      }
    }
  }

  private async columnExists(table: string, column: string): Promise<boolean> {
    const result = await this.pool.query(
      "SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name = $1 AND column_name = $2",
      [table, column]
    );
    return Boolean(result.rows?.length);
  }

  private async migrateLegacySchema(): Promise<void> {
    if (!(await this.columnExists("resources", "preprocessed_path"))) {
      await this.pool.query("ALTER TABLE resources ADD COLUMN IF NOT EXISTS preprocessed_path TEXT");
    }

    const resourceHasLegacy = await this.columnExists("resources", "embedding_json");
    if (resourceHasLegacy && !(await this.columnExists("resources", "embedding"))) {
      await this.pool.query("ALTER TABLE resources ADD COLUMN IF NOT EXISTS embedding VECTOR");
      await this.pool.query(
        "UPDATE resources SET embedding = embedding_json::vector WHERE embedding IS NULL AND embedding_json IS NOT NULL"
      );
    }

    const categoryHasLegacy = await this.columnExists("memory_categories", "embedding_json");
    if (categoryHasLegacy && !(await this.columnExists("memory_categories", "embedding"))) {
      await this.pool.query("ALTER TABLE memory_categories ADD COLUMN IF NOT EXISTS embedding VECTOR");
      await this.pool.query(
        "UPDATE memory_categories SET embedding = embedding_json::vector WHERE embedding IS NULL AND embedding_json IS NOT NULL"
      );
    }

    const itemHasLegacyEmbedding = await this.columnExists("memory_items", "embedding_json");
    if (itemHasLegacyEmbedding && !(await this.columnExists("memory_items", "embedding"))) {
      await this.pool.query("ALTER TABLE memory_items ADD COLUMN IF NOT EXISTS embedding VECTOR");
      await this.pool.query(
        "UPDATE memory_items SET embedding = embedding_json::vector WHERE embedding IS NULL AND embedding_json IS NOT NULL"
      );
    }

    const itemHasLegacyExtra = await this.columnExists("memory_items", "extra_json");
    if (itemHasLegacyExtra && !(await this.columnExists("memory_items", "extra"))) {
      await this.pool.query("ALTER TABLE memory_items ADD COLUMN IF NOT EXISTS extra JSONB");
      await this.pool.query(
        "UPDATE memory_items SET extra = extra_json::jsonb WHERE extra IS NULL AND extra_json IS NOT NULL"
      );
    }
  }

  async close(): Promise<void> {
    await this.readyPromise.catch(() => undefined);
    await this.pool.end();
  }
}
