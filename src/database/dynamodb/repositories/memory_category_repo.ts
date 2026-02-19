import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { createBaseRecord, type MemoryCategory } from "../../models.js";
import { matchesWhereCached, putItem, deleteWhere, scanAll, buildDynamoItem } from "../base.js";
import { putVector, deleteVectors, queryVectors, buildWorkspaceIndexSuffix, buildVectorMetadata, buildVectorWhere, extractWorkspaceId, type S3VectorsConfig } from "../s3vectors.js";
import type { MemoryCategoryRepo } from "../../interfaces.js";
import type { DatabaseState } from "../../state.js";

const BASE_SUFFIX = "memory_categories";

const KNOWN_FIELDS = new Set([
  "id", "name", "description", "summary", "created_at", "updated_at"
]);

const rowToCategory = (row: Record<string, unknown>): MemoryCategory => ({
  id: row.id as string,
  name: row.name as string,
  description: row.description as string,
  summary: (row.summary as string) ?? null,
  embedding: null, // embeddings are in S3 Vectors
  created_at: new Date(row.created_at as string),
  updated_at: new Date(row.updated_at as string),
  // spread scope fields
  ...Object.fromEntries(
    Object.entries(row).filter(([k]) => !KNOWN_FIELDS.has(k))
  )
});

export class DynamoDBMemoryCategoryRepository implements MemoryCategoryRepo {
  categories: Record<string, MemoryCategory>;

  constructor(
    private readonly client: DynamoDBDocumentClient,
    private readonly tableName: string,
    private readonly state: DatabaseState,
    private readonly scopeFields: string[],
    private readonly vectorsConfig: S3VectorsConfig | null
  ) {
    this.categories = state.categories;
  }

  getCategory(category_id: string): MemoryCategory | null {
    return this.categories[category_id] ?? null;
  }

  async getOrCreateCategory(params: {
    name: string;
    description: string;
    embedding?: number[] | null;
    user_data?: Record<string, unknown>;
  }): Promise<MemoryCategory> {
    const existing = Object.values(this.categories).find(
      (cat) => cat.name === params.name && matchesWhereCached(cat as Record<string, unknown>, params.user_data)
    );
    if (existing) return existing;

    const base = createBaseRecord();
    const record: MemoryCategory = {
      ...base,
      name: params.name,
      description: params.description,
      embedding: params.embedding ?? null,
      summary: null,
      ...(params.user_data ?? {})
    };

    const item = buildDynamoItem(
      {
        id: record.id,
        created_at: record.created_at.toISOString(),
        updated_at: record.updated_at.toISOString(),
        name: record.name,
        description: record.description,
        summary: record.summary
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

    this.categories[record.id] = record;
    return record;
  }

  listCategories(where?: Record<string, unknown>): Record<string, MemoryCategory> {
    if (!where || Object.keys(where).length === 0) {
      return { ...this.categories };
    }
    const out: Record<string, MemoryCategory> = {};
    for (const [id, cat] of Object.entries(this.categories)) {
      if (matchesWhereCached(cat as Record<string, unknown>, where)) {
        out[id] = cat;
      }
    }
    return out;
  }

  async updateCategory(params: {
    category_id: string;
    name?: string;
    description?: string;
    summary?: string | null;
    embedding?: number[] | null;
  }): Promise<MemoryCategory> {
    const existing = this.categories[params.category_id];
    if (!existing) {
      throw new Error(`Category ${params.category_id} not found`);
    }
    const updated: MemoryCategory = {
      ...existing,
      name: params.name ?? existing.name,
      description: params.description ?? existing.description,
      summary: params.summary ?? existing.summary ?? null,
      embedding: params.embedding ?? existing.embedding ?? null,
      updated_at: new Date()
    };
    this.categories[params.category_id] = updated;

    const item = buildDynamoItem(
      {
        id: updated.id,
        created_at: updated.created_at.toISOString(),
        updated_at: updated.updated_at.toISOString(),
        name: updated.name,
        description: updated.description,
        summary: updated.summary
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

  async clearCategories(where?: Record<string, unknown>): Promise<Record<string, MemoryCategory>> {
    const deleted: Record<string, MemoryCategory> = {};
    for (const [id, cat] of Object.entries(this.categories)) {
      if (!where || matchesWhereCached(cat as Record<string, unknown>, where)) {
        deleted[id] = cat;
        delete this.categories[id];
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

  async vectorSearchCategories(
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
      const record = rowToCategory(row as Record<string, unknown>);
      this.categories[record.id] = record;
    }
  }
}
