import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { createBaseRecord, type CategoryItem } from "../../models.js";
import { matchesWhereCached, putItem, deleteItemById, scanAll, queryByIndex, buildDynamoItem } from "../base.js";
import type { CategoryItemRepo } from "../../interfaces.js";
import type { DatabaseState } from "../../state.js";

const KNOWN_FIELDS = new Set(["id", "item_id", "category_id", "created_at", "updated_at"]);

const rowToRelation = (row: Record<string, unknown>): CategoryItem => ({
  id: row.id as string,
  item_id: row.item_id as string,
  category_id: row.category_id as string,
  created_at: new Date(row.created_at as string),
  updated_at: new Date(row.updated_at as string),
  ...Object.fromEntries(
    Object.entries(row).filter(([k]) => !KNOWN_FIELDS.has(k))
  )
});

export class DynamoDBCategoryItemRepository implements CategoryItemRepo {
  relations: CategoryItem[];

  constructor(
    private readonly client: DynamoDBDocumentClient,
    private readonly tableName: string,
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

  async linkItemCategory(
    item_id: string,
    cat_id: string,
    user_data?: Record<string, unknown>
  ): Promise<CategoryItem> {
    const existing = this.relations.find((rel) => rel.item_id === item_id && rel.category_id === cat_id);
    if (existing) return existing;

    const base = createBaseRecord();
    const record: CategoryItem = {
      ...base,
      item_id,
      category_id: cat_id,
      ...(user_data ?? {})
    };

    const item = buildDynamoItem(
      {
        id: record.id,
        created_at: record.created_at.toISOString(),
        updated_at: record.updated_at.toISOString(),
        item_id: record.item_id,
        category_id: record.category_id
      },
      this.scopeFields,
      record as Record<string, unknown>
    );
    await putItem(this.client, this.tableName, item);

    this.relations.push(record);
    return record;
  }

  async unlinkItemCategory(item_id: string, cat_id: string): Promise<void> {
    const rel = this.relations.find((r) => r.item_id === item_id && r.category_id === cat_id);
    this.relations = this.relations.filter((r) => !(r.item_id === item_id && r.category_id === cat_id));
    this.state.relations = this.relations;
    if (rel) {
      await deleteItemById(this.client, this.tableName, rel.id);
    }
  }

  getItemCategories(item_id: string): CategoryItem[] {
    return this.relations.filter((rel) => rel.item_id === item_id);
  }

  async loadExisting(): Promise<void> {
    const rows = await scanAll(this.client, this.tableName);
    this.relations = rows.map((row) => rowToRelation(row as Record<string, unknown>));
    this.state.relations = this.relations;
  }
}
