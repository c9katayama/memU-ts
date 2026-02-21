import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { createBaseRecord, type CategoryItem } from "../../models.js";
import { putItem, deleteItemById, getItemById, queryByGSI, queryByIndex, buildDynamoItem } from "../base.js";
import { extractWorkspaceId } from "../s3vectors.js";
import type { CategoryItemRepo } from "../../interfaces.js";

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
  /** Interface compliance — always empty for DynamoDB (not used by app code) */
  relations: CategoryItem[] = [];

  constructor(
    private readonly client: DynamoDBDocumentClient,
    private readonly tableName: string,
    private readonly scopeFields: string[]
  ) {}

  async listRelations(where?: Record<string, unknown>): Promise<CategoryItem[]> {
    const wsId = extractWorkspaceId(where);
    let rows: Record<string, unknown>[];
    if (wsId) {
      rows = await queryByGSI(
        this.client, this.tableName, "gsi_workspace_id",
        "workspace_id", wsId, where
      );
    } else {
      const { scanAll } = await import("../base.js");
      const allRows = await scanAll(this.client, this.tableName);
      if (where && Object.keys(where).length > 0) {
        const { matchesWhere } = await import("../../inmemory/filter.js");
        rows = allRows.filter((r) => matchesWhere(r as Record<string, unknown>, where));
      } else {
        rows = allRows;
      }
    }
    return rows.map((row) => rowToRelation(row as Record<string, unknown>));
  }

  async linkItemCategory(
    item_id: string,
    cat_id: string,
    user_data?: Record<string, unknown>
  ): Promise<CategoryItem> {
    // Check for existing link via gsi_item_id
    const existingRows = await queryByIndex(
      this.client, this.tableName, "gsi_item_id", "item_id", item_id
    );
    const existing = existingRows.find((r) => r.category_id === cat_id);
    if (existing) return rowToRelation(existing as Record<string, unknown>);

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

    return record;
  }

  async unlinkItemCategory(item_id: string, cat_id: string): Promise<void> {
    const rows = await queryByIndex(
      this.client, this.tableName, "gsi_item_id", "item_id", item_id
    );
    const rel = rows.find((r) => r.category_id === cat_id);
    if (rel) {
      await deleteItemById(this.client, this.tableName, rel.id as string);
    }
  }

  async getItemCategories(item_id: string): Promise<CategoryItem[]> {
    const rows = await queryByIndex(
      this.client, this.tableName, "gsi_item_id", "item_id", item_id
    );
    return rows.map((row) => rowToRelation(row as Record<string, unknown>));
  }

  async loadExisting(): Promise<void> {
    // No-op: DynamoDB Plan B queries directly, no cache to populate
  }
}
