import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { createBaseRecord, type MemoryItem } from "../../models.js";
import { matchesWhereCached, parseExtra, putItem, deleteItemById, deleteWhere, scanAll, buildDynamoItem } from "../base.js";
import { putVector, deleteVectors, queryVectors, buildWorkspaceIndexSuffix, buildVectorMetadata, buildVectorWhere, extractWorkspaceId, type S3VectorsConfig } from "../s3vectors.js";
import type { MemoryItemRepo } from "../../interfaces.js";
import type { DatabaseState } from "../../state.js";

const BASE_SUFFIX = "memory_items";

const KNOWN_FIELDS = new Set([
  "id", "resource_id", "memory_type", "summary", "created_at", "updated_at",
  "happened_at", "extra_json"
]);

const rowToItem = (row: Record<string, unknown>): MemoryItem => ({
  id: row.id as string,
  resource_id: (row.resource_id as string) ?? null,
  memory_type: row.memory_type as string,
  summary: row.summary as string,
  embedding: null, // embeddings are in S3 Vectors
  created_at: new Date(row.created_at as string),
  updated_at: new Date(row.updated_at as string),
  extra: parseExtra(row.extra_json),
  happened_at: row.happened_at ? new Date(row.happened_at as string) : null,
  // spread scope fields
  ...Object.fromEntries(
    Object.entries(row).filter(([k]) => !KNOWN_FIELDS.has(k))
  )
});

export class DynamoDBMemoryItemRepository implements MemoryItemRepo {
  items: Record<string, MemoryItem>;

  constructor(
    private readonly client: DynamoDBDocumentClient,
    private readonly tableName: string,
    private readonly state: DatabaseState,
    private readonly scopeFields: string[],
    private readonly vectorsConfig: S3VectorsConfig | null
  ) {
    this.items = state.items;
  }

  getItem(item_id: string): MemoryItem | null {
    return this.items[item_id] ?? null;
  }

  listItems(where?: Record<string, unknown>): Record<string, MemoryItem> {
    if (!where || Object.keys(where).length === 0) {
      return { ...this.items };
    }
    const out: Record<string, MemoryItem> = {};
    for (const [id, item] of Object.entries(this.items)) {
      if (matchesWhereCached(item as Record<string, unknown>, where)) {
        out[id] = item;
      }
    }
    return out;
  }

  async clearItems(where?: Record<string, unknown>): Promise<Record<string, MemoryItem>> {
    const deleted: Record<string, MemoryItem> = {};
    for (const [id, item] of Object.entries(this.items)) {
      if (!where || matchesWhereCached(item as Record<string, unknown>, where)) {
        deleted[id] = item;
        delete this.items[id];
      }
    }
    const deletedIds = await deleteWhere(this.client, this.tableName, where);
    if (this.vectorsConfig && deletedIds.length) {
      const wsId = extractWorkspaceId(where);
      const indexSuffix = buildWorkspaceIndexSuffix(BASE_SUFFIX, wsId);
      await deleteVectors(this.vectorsConfig, indexSuffix, deletedIds);
    }
    return deleted;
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
      const indexSuffix = buildWorkspaceIndexSuffix(BASE_SUFFIX, wsId);
      const meta = buildVectorMetadata(this.scopeFields, record as Record<string, unknown>);
      await putVector(this.vectorsConfig, indexSuffix, record.id, record.embedding, meta);
    }

    this.items[record.id] = record;
    return record;
  }

  async updateItem(params: {
    item_id: string;
    memory_type?: string | null;
    summary?: string | null;
    embedding?: number[] | null;
  }): Promise<MemoryItem> {
    const existing = this.items[params.item_id];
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
    this.items[params.item_id] = updated;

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
      const indexSuffix = buildWorkspaceIndexSuffix(BASE_SUFFIX, wsId);
      const meta = buildVectorMetadata(this.scopeFields, updated as Record<string, unknown>);
      await putVector(this.vectorsConfig, indexSuffix, updated.id, updated.embedding, meta);
    }
    return updated;
  }

  async deleteItem(item_id: string): Promise<void> {
    const existing = this.items[item_id];
    delete this.items[item_id];
    await deleteItemById(this.client, this.tableName, item_id);
    if (this.vectorsConfig) {
      const wsId = extractWorkspaceId(existing as Record<string, unknown> | undefined);
      const indexSuffix = buildWorkspaceIndexSuffix(BASE_SUFFIX, wsId);
      await deleteVectors(this.vectorsConfig, indexSuffix, [item_id]);
    }
  }

  async vectorSearchItems(
    query_vec: number[],
    top_k: number,
    where?: Record<string, unknown>
  ): Promise<Array<[string, number]>> {
    if (!this.vectorsConfig) return [];
    const wsId = extractWorkspaceId(where);
    const indexSuffix = buildWorkspaceIndexSuffix(BASE_SUFFIX, wsId);
    const vectorWhere = buildVectorWhere(where);
    return queryVectors(this.vectorsConfig, indexSuffix, query_vec, top_k, vectorWhere);
  }

  async loadExisting(): Promise<void> {
    const rows = await scanAll(this.client, this.tableName);
    for (const row of rows) {
      const record = rowToItem(row as Record<string, unknown>);
      this.items[record.id] = record;
    }
  }
}
