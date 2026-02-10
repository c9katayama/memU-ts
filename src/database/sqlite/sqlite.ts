import Database, { type Database as DatabaseInstance } from "better-sqlite3";
import type { Database as DatabaseInterface } from "../interfaces.js";
import { DatabaseState } from "../state.js";
import { SQLiteCategoryItemRepository } from "./repositories/category_item_repo.js";
import { SQLiteMemoryCategoryRepository } from "./repositories/memory_category_repo.js";
import { SQLiteMemoryItemRepository } from "./repositories/memory_item_repo.js";
import { SQLiteResourceRepository } from "./repositories/resource_repo.js";

export interface SQLiteConfig {
  dsn?: string | null;
  ddl_mode?: "create" | "validate";
  scopeFields: string[];
}

const normalizePath = (dsn?: string | null): string => {
  if (!dsn) {
    return ":memory:";
  }
  if (dsn.startsWith("sqlite://")) {
    return dsn.replace("sqlite://", "");
  }
  return dsn;
};

export class SQLiteStore implements DatabaseInterface {
  resources: DatabaseInterface["resources"];
  items: DatabaseInterface["items"];
  categories: DatabaseInterface["categories"];
  relations: DatabaseInterface["relations"];

  resource_repo: DatabaseInterface["resource_repo"];
  memory_category_repo: DatabaseInterface["memory_category_repo"];
  memory_item_repo: DatabaseInterface["memory_item_repo"];
  category_item_repo: DatabaseInterface["category_item_repo"];

  private readonly db: DatabaseInstance;
  private readonly state: DatabaseState;

  constructor(config: SQLiteConfig) {
    const path = normalizePath(config.dsn);
    this.db = new Database(path);
    this.state = new DatabaseState();
    this.resources = this.state.resources;
    this.items = this.state.items;
    this.categories = this.state.categories;
    this.relations = this.state.relations;

    this.ensureSchema(config.scopeFields, config.ddl_mode ?? "create");

    this.resource_repo = new SQLiteResourceRepository(this.db, this.state, config.scopeFields);
    this.memory_category_repo = new SQLiteMemoryCategoryRepository(this.db, this.state, config.scopeFields);
    this.memory_item_repo = new SQLiteMemoryItemRepository(this.db, this.state, config.scopeFields);
    this.category_item_repo = new SQLiteCategoryItemRepository(this.db, this.state, config.scopeFields);

    this.resource_repo.loadExisting();
    this.memory_category_repo.loadExisting();
    this.memory_item_repo.loadExisting();
    this.category_item_repo.loadExisting();
  }

  private ensureSchema(scopeFields: string[], ddlMode: "create" | "validate"): void {
    if (ddlMode === "create") {
      this.migrateLegacyTables();
    }
    const scopeColumns = scopeFields.map((field) => `${field} TEXT`).join(", ");
    const scopeSegment = scopeColumns ? `, ${scopeColumns}` : "";
    const createStatements = [
      `CREATE TABLE IF NOT EXISTS resources (
        id TEXT PRIMARY KEY,
        created_at TEXT,
        updated_at TEXT,
        url TEXT NOT NULL,
        modality TEXT NOT NULL,
        local_path TEXT NOT NULL,
        preprocessed_path TEXT,
        caption TEXT,
        embedding_json TEXT${scopeSegment}
      )`,
      `CREATE TABLE IF NOT EXISTS memory_items (
        id TEXT PRIMARY KEY,
        created_at TEXT,
        updated_at TEXT,
        resource_id TEXT,
        memory_type TEXT NOT NULL,
        summary TEXT NOT NULL,
        embedding_json TEXT,
        happened_at TEXT,
        extra_json TEXT${scopeSegment}
      )`,
      `CREATE TABLE IF NOT EXISTS memory_categories (
        id TEXT PRIMARY KEY,
        created_at TEXT,
        updated_at TEXT,
        name TEXT NOT NULL,
        description TEXT NOT NULL,
        embedding_json TEXT,
        summary TEXT${scopeSegment}
      )`,
      `CREATE TABLE IF NOT EXISTS category_items (
        id TEXT PRIMARY KEY,
        created_at TEXT,
        updated_at TEXT,
        item_id TEXT NOT NULL,
        category_id TEXT NOT NULL${scopeSegment}
      )`,
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_category_items_unique ON category_items (item_id, category_id)`
    ];

    if (ddlMode === "create") {
      for (const statement of createStatements) {
        this.db.prepare(statement).run();
      }
      return;
    }

    // validate mode: check required tables exist
    const tables = this.db
      .prepare("SELECT name FROM sqlite_master WHERE type='table'")
      .all()
      .map((row: { name: string }) => row.name);
    const required = ["resources", "memory_items", "memory_categories", "category_items"];
    for (const table of required) {
      if (!tables.includes(table)) {
        throw new Error(`SQLite schema validation failed: missing table ${table}`);
      }
    }
  }

  private migrateLegacyTables(): void {
    const legacyTables: Array<[string, string]> = [
      ["sqlite_resources", "resources"],
      ["sqlite_memory_items", "memory_items"],
      ["sqlite_memory_categories", "memory_categories"],
      ["sqlite_category_items", "category_items"]
    ];

    for (const [legacy, target] of legacyTables) {
      const hasLegacy = this.db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name = ?")
        .get(legacy);
      const hasTarget = this.db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name = ?")
        .get(target);
      if (hasLegacy && !hasTarget) {
        this.db.prepare(`ALTER TABLE ${legacy} RENAME TO ${target}`).run();
      }
    }

    const legacyIndex = this.db
      .prepare("SELECT name FROM sqlite_master WHERE type='index' AND name = ?")
      .get("idx_sqlite_category_items_unique");
    if (legacyIndex) {
      this.db.prepare("DROP INDEX IF EXISTS idx_sqlite_category_items_unique").run();
    }
    const hasTarget = this.db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name = ?")
      .get("category_items");
    if (hasTarget) {
      this.db
        .prepare(
          "CREATE UNIQUE INDEX IF NOT EXISTS idx_category_items_unique ON category_items (item_id, category_id)"
        )
        .run();
    }

    this.ensureColumnExists("resources", "preprocessed_path", "TEXT");
  }

  private ensureColumnExists(table: string, column: string, typeDef: string): void {
    const columns = this.db
      .prepare(`PRAGMA table_info(${table})`)
      .all() as Array<{ name: string }>;
    const exists = columns.some((col) => col.name === column);
    if (!exists) {
      this.db.prepare(`ALTER TABLE ${table} ADD COLUMN ${column} ${typeDef}`).run();
    }
  }

  close(): void {
    this.db.close();
  }
}
