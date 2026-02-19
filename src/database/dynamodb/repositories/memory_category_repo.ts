import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { createBaseRecord, type MemoryCategory } from "../../models.js";
import { putItem, deleteItemById, getItemById, queryByGSI, buildDynamoItem } from "../base.js";
import { putVector, deleteVectors, queryVectors, buildWorkspaceIndexName, buildVectorMetadata, buildVectorWhere, extractWorkspaceId, type S3VectorsConfig } from "../s3vectors.js";
import type { MemoryCategoryRepo } from "../../interfaces.js";

const ENTITY_TYPE = "memory_categories";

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
  /** Interface compliance — always empty for DynamoDB (not used by app code) */
  categories: Record<string, MemoryCategory> = {};

  constructor(
    private readonly client: DynamoDBDocumentClient,
    private readonly tableName: string,
    private readonly scopeFields: string[],
    private readonly vectorsConfig: S3VectorsConfig | null
  ) {}

  async getCategory(category_id: string): Promise<MemoryCategory | null> {
    const row = await getItemById(this.client, this.tableName, category_id);
    if (!row) return null;
    return rowToCategory(row as Record<string, unknown>);
  }

  async getOrCreateCategory(params: {
    name: string;
    description: string;
    embedding?: number[] | null;
    user_data?: Record<string, unknown>;
  }): Promise<MemoryCategory> {
    // Query DynamoDB for existing category with matching name + scope
    const wsId = extractWorkspaceId(params.user_data);
    if (wsId) {
      const rows = await queryByGSI(
        this.client, this.tableName, "gsi_workspace_id",
        "workspace_id", wsId, params.user_data
      );
      const existing = rows.find((r) => r.name === params.name);
      if (existing) return rowToCategory(existing as Record<string, unknown>);
    } else {
      // Fallback: scan for matching name + scope
      const { scanAll } = await import("../base.js");
      const { matchesWhere } = await import("../../inmemory/filter.js");
      const allRows = await scanAll(this.client, this.tableName);
      const existing = allRows.find((r) =>
        r.name === params.name && matchesWhere(r as Record<string, unknown>, params.user_data)
      );
      if (existing) return rowToCategory(existing as Record<string, unknown>);
    }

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
      const wsId2 = extractWorkspaceId(record as Record<string, unknown>);
      const indexName = buildWorkspaceIndexName(ENTITY_TYPE, wsId2);
      const meta = buildVectorMetadata(this.scopeFields, record as Record<string, unknown>);
      await putVector(this.vectorsConfig, indexName, record.id, record.embedding, meta);
    }

    return record;
  }

  async listCategories(where?: Record<string, unknown>): Promise<Record<string, MemoryCategory>> {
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
    const out: Record<string, MemoryCategory> = {};
    for (const row of rows) {
      const cat = rowToCategory(row as Record<string, unknown>);
      out[cat.id] = cat;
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
    const existing = await this.getCategory(params.category_id);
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
      const indexName = buildWorkspaceIndexName(ENTITY_TYPE, wsId);
      const meta = buildVectorMetadata(this.scopeFields, updated as Record<string, unknown>);
      await putVector(this.vectorsConfig, indexName, updated.id, updated.embedding, meta);
    }
    return updated;
  }

  async clearCategories(where?: Record<string, unknown>): Promise<Record<string, MemoryCategory>> {
    const wsId = extractWorkspaceId(where);
    let deletedIds: string[];
    let deletedRows: Record<string, unknown>[];

    if (wsId) {
      deletedRows = await queryByGSI(
        this.client, this.tableName, "gsi_workspace_id",
        "workspace_id", wsId, where
      );
      deletedIds = [];
      for (const row of deletedRows) {
        await deleteItemById(this.client, this.tableName, row.id as string);
        deletedIds.push(row.id as string);
      }
    } else {
      const { scanAll } = await import("../base.js");
      const { matchesWhere } = await import("../../inmemory/filter.js");
      const allRows = await scanAll(this.client, this.tableName);
      deletedRows = [];
      deletedIds = [];
      for (const row of allRows) {
        if (!where || matchesWhere(row as Record<string, unknown>, where)) {
          await deleteItemById(this.client, this.tableName, row.id as string);
          deletedIds.push(row.id as string);
          deletedRows.push(row);
        }
      }
    }

    if (this.vectorsConfig && deletedIds.length) {
      const indexName = buildWorkspaceIndexName(ENTITY_TYPE, wsId);
      await deleteVectors(this.vectorsConfig, indexName, deletedIds);
    }

    const deleted: Record<string, MemoryCategory> = {};
    for (const row of deletedRows) {
      const cat = rowToCategory(row as Record<string, unknown>);
      deleted[cat.id] = cat;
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
    const indexName = buildWorkspaceIndexName(ENTITY_TYPE, wsId);
    const vectorWhere = buildVectorWhere(where);
    return queryVectors(this.vectorsConfig, indexName, query_vec, top_k, vectorWhere);
  }

  async loadExisting(): Promise<void> {
    // No-op: DynamoDB Plan B queries directly, no cache to populate
  }
}
