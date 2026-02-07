import type { Database } from "better-sqlite3";
import { createBaseRecord, type CategoryItem } from "../../models.js";
import { matchesWhereCached, buildWhereClause, runQuery } from "../base.js";
import type { CategoryItemRepo } from "../../interfaces.js";
import type { DatabaseState } from "../../state.js";

interface CategoryItemRow {
  id: string;
  created_at: string;
  updated_at: string;
  item_id: string;
  category_id: string;
  [key: string]: unknown;
}

const rowToRelation = (row: CategoryItemRow): CategoryItem => {
  const { created_at, updated_at, ...rest } = row;
  const extras = rest as Record<string, unknown>;
  return {
    ...extras,
    id: row.id,
    item_id: row.item_id,
    category_id: row.category_id,
    created_at: new Date(created_at),
    updated_at: new Date(updated_at)
  };
};

export class SQLiteCategoryItemRepository implements CategoryItemRepo {
  relations: CategoryItem[];

  constructor(
    private readonly db: Database,
    private readonly state: DatabaseState,
    private readonly scopeFields: string[]
  ) {
    this.relations = state.relations;
  }

  listRelations(where?: Record<string, unknown>): CategoryItem[] {
    if (!where || Object.keys(where).length === 0) {
      return [...this.relations];
    }
    return this.relations.filter((rel) => matchesWhereCached(rel as Record<string, unknown>, where));
  }

  linkItemCategory(item_id: string, cat_id: string, user_data?: Record<string, unknown>): CategoryItem {
    const existing = this.relations.find((rel) => rel.item_id === item_id && rel.category_id === cat_id);
    if (existing) {
      return existing;
    }
    const base = createBaseRecord();
    const record: CategoryItem = {
      ...base,
      item_id,
      category_id: cat_id,
      ...(user_data ?? {})
    };
    const scopeValues = this.scopeFields.map((field) => (record as Record<string, unknown>)[field] ?? null);
    const columns = ["id", "created_at", "updated_at", "item_id", "category_id", ...this.scopeFields];
    const values = [
      record.id,
      record.created_at.toISOString(),
      record.updated_at.toISOString(),
      record.item_id,
      record.category_id,
      ...scopeValues
    ];
    const placeholders = columns.map(() => "?").join(", ");
    this.db
      .prepare(`INSERT OR IGNORE INTO category_items (${columns.join(", ")}) VALUES (${placeholders})`)
      .run(values);
    this.relations.push(record);
    return record;
  }

  unlinkItemCategory(item_id: string, cat_id: string): void {
    this.relations = this.relations.filter((rel) => !(rel.item_id === item_id && rel.category_id === cat_id));
    this.state.relations = this.relations;
    this.db.prepare("DELETE FROM category_items WHERE item_id = ? AND category_id = ?").run(item_id, cat_id);
  }

  getItemCategories(item_id: string): CategoryItem[] {
    return this.relations.filter((rel) => rel.item_id === item_id);
  }

  loadExisting(): void {
    const rows = runQuery<CategoryItemRow>(this.db, "SELECT * FROM category_items");
    this.relations = rows.map(rowToRelation);
    this.state.relations = this.relations;
  }
}
