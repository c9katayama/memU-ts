import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { createBaseRecord, type MemoryItem } from "../../models.js";
import { parseExtra, getItemById, putItem, deleteItemById, deleteWhere, queryByGSI, scanAll, buildDynamoItem } from "../base.js";
import { putVector, deleteVectors, queryVectors, buildWorkspaceIndexName, buildVectorMetadata, buildVectorWhere, extractWorkspaceId, type S3VectorsConfig } from "../s3vectors.js";
import type { MemoryItemRepo } from "../../interfaces.js";

const ENTITY_TYPE = "memory_items";

const KNOWN_FIELDS = new Set([
  "id", "resource_id", "memory_type", "summary", "created_at", "updated_at",
  "happened_at", "extra_json"
]);

const rowToItem = (row: Record<string, unknown>): MemoryItem => ({
  id: row.id as string,
  resource_id: (row.resource_id as string) ?? null,
  memory_type: row.memory_type as string,
  summary: row.summary as string,
  embedding: null,
  created_at: new Date(row.created_at as string),
  updated_at: new Date(row.updated_at as string),
  extra: parseExtra(row.extra_json),
  happened_at: row.happened_at ? new Date(row.happened_at as string) : null,
  ...Object.fromEntries(
    Object.entries(row).filter(([k]) => !KNOWN_FIELDS.has(k))
  )
});

export class DynamoDBMemoryItemRepository implements MemoryItemRepo {
  get items(): Record<string, MemoryItem> { return {}; }

  constructor(
    private readonly client: DynamoDBDocumentClient,
    private readonly tableName: string,
    private readonly scopeFields: string[],
    private readonly vectorsConfig: S3VectorsConfig | null
  ) {}

  async getItem(item_id: string): Promise<MemoryItem | null> {
    const row = await getItemById(this.client, this.tableName, item_id);
    return row ? rowToItem(row as Record<string, unknown>) : null;
  }

  async listItems(where?: Record<string, unknown>): Promise<Record<string, MemoryItem>> {
    const rows = await this._queryRows(where);
    const out: Record<string, MemoryItem> = {};
    for (const row of rows) {
      const item = rowToItem(row);
      out[item.id] = item;
    }
    return out;
  }

  async clearItems(where?: Record<string, unknown>): Promise<Record<string, MemoryItem>> {
    const items = await this.listItems(where);
    const deletedIds = await deleteWhere(this.client, this.tableName, where);
    if (this.vectorsConfig && deletedIds.length) {
      const wsId = extractWorkspaceId(where);
      const indexName = buildWorkspaceIndexName(ENTITY_TYPE, wsId);
      await deleteVectors(this.vectorsConfig, indexName, deletedIds);
    }
    return items;
  }

  async createItem(params: {
    resource_id?: string | null;
    memory_type: string;
    summary: string;
    embedding?: number[] | null;
    user_data?: Record<string, unknown>;
  }): Promise<MemoryItem> {
    const base = createBaseRecord();
    const record: MemoryItem = {
      ...base,
      resource_id: params.resource_id ?? null,
      memory_type: params.memory_type,
      summary: params.summary,
      embedding: params.embedding ?? null,
      extra: {},
      ...(params.user_data ?? {})
    };

    const item = buildDynamoItem(
      {
        id: record.id,
        created_at: record.created_at.toISOString(),
        updated_at: record.updated_at.toISOString(),
        resource_id: record.resource_id,
        memory_type: record.memory_type,
        summary: record.summary,
        happened_at: record.happened_at ? record.happened_at.toISOString() : null,
        extra_json: JSON.stringify(record.extra ?? {})
      },
      this.scopeFields,
      record as Record<string, unknown>
    );
    await putItem(this.client, this.tableName, item);

    if (this.vectorsConfig && record.embedding) {
      const wsId = extractWorkspaceId(record as Record<string, unknown>);
      const indexName = buildWorkspaceIndexName(ENTITY_TYPE, wsId);
      const meta = buildVectorMetadata(this.scopeFields, record as Record<string, unknown>);
      await putVector(this.vectorsConfig, indexName, record.id, record.embedding, meta);
    }

    return record;
  }

  async updateItem(params: {
    item_id: string;
    memory_type?: string | null;
    summary?: string | null;
    embedding?: number[] | null;
  }): Promise<MemoryItem> {
    const existing = await this.getItem(params.item_id);
    if (!existing) {
      throw new Error(`Memory item ${params.item_id} not found`);
    }
    const updated: MemoryItem = {
      ...existing,
      memory_type: params.memory_type ?? existing.memory_type,
      summary: params.summary ?? existing.summary,
      embedding: params.embedding ?? existing.embedding ?? null,
      updated_at: new Date()
    };

    const item = buildDynamoItem(
      {
        id: updated.id,
        created_at: updated.created_at.toISOString(),
        updated_at: updated.updated_at.toISOString(),
        resource_id: updated.resource_id,
        memory_type: updated.memory_type,
        summary: updated.summary,
        happened_at: updated.happened_at ? updated.happened_at.toISOString() : null,
        extra_json: JSON.stringify(updated.extra ?? {})
      },
      this.scopeFields,
      updated as Record<string, unknown>
    );
    await putItem(this.client, this.tableName, item);

    if (this.vectorsConfig && updated.embedding) {
      const wsId = extractWorkspaceId(updated as Record<string, unknown>);
      const indexName = buildWorkspaceIndexName(ENTITY_TYPE, wsId);
      const meta = buildVectorMetadata(this.scopeFields, updated as Record<string, unknown>);
      await putVector(this.vectorsConfig, indexName, updated.id, updated.embedding, meta);
    }
    return updated;
  }

  async deleteItem(item_id: string): Promise<void> {
    const existing = await this.getItem(item_id);
    await deleteItemById(this.client, this.tableName, item_id);
    if (this.vectorsConfig) {
      const wsId = existing ? extractWorkspaceId(existing as Record<string, unknown>) : undefined;
      const indexName = buildWorkspaceIndexName(ENTITY_TYPE, wsId);
      await deleteVectors(this.vectorsConfig, indexName, [item_id]);
    }
  }

  async vectorSearchItems(
    query_vec: number[],
    top_k: number,
    where?: Record<string, unknown>
  ): Promise<Array<[string, number]>> {
    if (!this.vectorsConfig) return [];
    const wsId = extractWorkspaceId(where);
    const indexName = buildWorkspaceIndexName(ENTITY_TYPE, wsId);
    const vectorWhere = buildVectorWhere(where);
    return queryVectors(this.vectorsConfig, indexName, query_vec, top_k, vectorWhere);
  }

  async loadExisting(): Promise<void> {}

  private async _queryRows(where?: Record<string, unknown>): Promise<Record<string, unknown>[]> {
    const wsId = extractWorkspaceId(where);
    if (wsId) {
      const { workspace_id, ...rest } = where!;
      const additionalFilters = Object.keys(rest).length > 0 ? rest : undefined;
      return queryByGSI(this.client, this.tableName, "gsi_workspace_id", "workspace_id", wsId, additionalFilters as Record<string, unknown> | undefined);
    }
    const rows = await scanAll(this.client, this.tableName);
    if (!where || Object.keys(where).length === 0) return rows as Record<string, unknown>[];
    return (rows as Record<string, unknown>[]).filter((row) => {
      for (const [k, v] of Object.entries(where)) {
        if (v !== undefined && v !== null && row[k] !== v) return false;
      }
      return true;
    });
  }
}
