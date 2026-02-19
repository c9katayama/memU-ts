import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { createBaseRecord, type Resource } from "../../models.js";
import { getItemById, putItem, deleteItemById, deleteWhere, queryByGSI, scanAll, buildDynamoItem } from "../base.js";
import { putVector, deleteVectors, queryVectors, buildWorkspaceIndexName, buildVectorMetadata, buildVectorWhere, extractWorkspaceId, type S3VectorsConfig } from "../s3vectors.js";
import type { ResourceRepo } from "../../interfaces.js";

const ENTITY_TYPE = "resources";

const KNOWN_FIELDS = new Set([
  "id", "url", "modality", "local_path", "preprocessed_path", "caption", "created_at", "updated_at"
]);

const rowToResource = (row: Record<string, unknown>): Resource => ({
  id: row.id as string,
  url: row.url as string,
  modality: row.modality as string,
  local_path: row.local_path as string,
  preprocessed_path: (row.preprocessed_path as string) ?? null,
  caption: (row.caption as string) ?? null,
  embedding: null, // embeddings are in S3 Vectors, not DynamoDB
  created_at: new Date(row.created_at as string),
  updated_at: new Date(row.updated_at as string),
  // spread scope fields
  ...Object.fromEntries(
    Object.entries(row).filter(([k]) => !KNOWN_FIELDS.has(k))
  )
});

export class DynamoDBResourceRepository implements ResourceRepo {
  /** Interface compliance — always empty for DynamoDB (not used by app code) */
  resources: Record<string, Resource> = {};

  constructor(
    private readonly client: DynamoDBDocumentClient,
    private readonly tableName: string,
    private readonly scopeFields: string[],
    private readonly vectorsConfig: S3VectorsConfig | null
  ) {}

  async getResource(id: string): Promise<Resource | null> {
    const row = await getItemById(this.client, this.tableName, id);
    if (!row) return null;
    return rowToResource(row as Record<string, unknown>);
  }

  async listResources(where?: Record<string, unknown>): Promise<Record<string, Resource>> {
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
    const out: Record<string, Resource> = {};
    for (const row of rows) {
      const res = rowToResource(row as Record<string, unknown>);
      out[res.id] = res;
    }
    return out;
  }

  async clearResources(where?: Record<string, unknown>): Promise<Record<string, Resource>> {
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

    const deleted: Record<string, Resource> = {};
    for (const row of deletedRows) {
      const res = rowToResource(row as Record<string, unknown>);
      deleted[res.id] = res;
    }
    return deleted;
  }

  async createResource(params: {
    url: string;
    modality: string;
    local_path: string;
    preprocessed_path?: string | null;
    caption?: string | null;
    embedding?: number[] | null;
    user_data?: Record<string, unknown>;
  }): Promise<Resource> {
    const base = createBaseRecord();
    const record: Resource = {
      ...base,
      url: params.url,
      modality: params.modality,
      local_path: params.local_path,
      preprocessed_path: params.preprocessed_path ?? null,
      caption: params.caption ?? null,
      embedding: params.embedding ?? null,
      ...(params.user_data ?? {})
    };

    const item = buildDynamoItem(
      {
        id: record.id,
        created_at: record.created_at.toISOString(),
        updated_at: record.updated_at.toISOString(),
        url: record.url,
        modality: record.modality,
        local_path: record.local_path,
        preprocessed_path: record.preprocessed_path,
        caption: record.caption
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

  async updateResource(params: {
    resource_id: string;
    url?: string;
    modality?: string;
    local_path?: string;
    preprocessed_path?: string | null;
    caption?: string | null;
    embedding?: number[] | null;
  }): Promise<Resource> {
    const existing = await this.getResource(params.resource_id);
    if (!existing) {
      throw new Error(`Resource ${params.resource_id} not found`);
    }
    const updated: Resource = {
      ...existing,
      url: params.url ?? existing.url,
      modality: params.modality ?? existing.modality,
      local_path: params.local_path ?? existing.local_path,
      preprocessed_path: params.preprocessed_path ?? existing.preprocessed_path ?? null,
      caption: params.caption ?? existing.caption ?? null,
      embedding: params.embedding ?? existing.embedding ?? null,
      updated_at: new Date()
    };

    const item = buildDynamoItem(
      {
        id: updated.id,
        created_at: updated.created_at.toISOString(),
        updated_at: updated.updated_at.toISOString(),
        url: updated.url,
        modality: updated.modality,
        local_path: updated.local_path,
        preprocessed_path: updated.preprocessed_path,
        caption: updated.caption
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

  async deleteResource(resource_id: string): Promise<void> {
    const existing = await getItemById(this.client, this.tableName, resource_id);
    const wsId = existing ? extractWorkspaceId(existing as Record<string, unknown>) : undefined;
    await deleteItemById(this.client, this.tableName, resource_id);
    if (this.vectorsConfig) {
      const indexName = buildWorkspaceIndexName(ENTITY_TYPE, wsId);
      await deleteVectors(this.vectorsConfig, indexName, [resource_id]);
    }
  }

  async vectorSearchResources(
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
