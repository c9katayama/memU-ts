import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { createBaseRecord, type Resource } from "../../models.js";
import { matchesWhereCached, putItem, deleteItemById, deleteWhere, scanAll, buildDynamoItem } from "../base.js";
import { putVector, deleteVectors, queryVectors, buildWorkspaceIndexName, buildVectorMetadata, buildVectorWhere, extractWorkspaceId, type S3VectorsConfig } from "../s3vectors.js";
import type { ResourceRepo } from "../../interfaces.js";
import type { DatabaseState } from "../../state.js";

const ENTITY_TYPE = "resources";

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
    Object.entries(row).filter(
      ([k]) =>
        !["id", "url", "modality", "local_path", "preprocessed_path", "caption", "created_at", "updated_at"].includes(k)
    )
  )
});

export class DynamoDBResourceRepository implements ResourceRepo {
  resources: Record<string, Resource>;

  constructor(
    private readonly client: DynamoDBDocumentClient,
    private readonly tableName: string,
    private readonly state: DatabaseState,
    private readonly scopeFields: string[],
    private readonly vectorsConfig: S3VectorsConfig | null
  ) {
    this.resources = state.resources;
  }

  getResource(id: string): Resource | null {
    return this.resources[id] ?? null;
  }

  listResources(where?: Record<string, unknown>): Record<string, Resource> {
    if (!where || Object.keys(where).length === 0) {
      return { ...this.resources };
    }
    const out: Record<string, Resource> = {};
    for (const [id, res] of Object.entries(this.resources)) {
      if (matchesWhereCached(res as Record<string, unknown>, where)) {
        out[id] = res;
      }
    }
    return out;
  }

  async clearResources(where?: Record<string, unknown>): Promise<Record<string, Resource>> {
    const deleted: Record<string, Resource> = {};
    for (const [id, res] of Object.entries(this.resources)) {
      if (!where || matchesWhereCached(res as Record<string, unknown>, where)) {
        deleted[id] = res;
        delete this.resources[id];
      }
    }
    const deletedIds = await deleteWhere(this.client, this.tableName, where);
    if (this.vectorsConfig && deletedIds.length) {
      const wsId = extractWorkspaceId(where);
      const indexName = buildWorkspaceIndexName(ENTITY_TYPE, wsId);
      await deleteVectors(this.vectorsConfig, indexName, deletedIds);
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

    this.resources[record.id] = record;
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
    const existing = this.resources[params.resource_id];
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
    this.resources[params.resource_id] = updated;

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
    const existing = this.resources[resource_id];
    const wsId = existing ? extractWorkspaceId(existing as Record<string, unknown>) : undefined;
    delete this.resources[resource_id];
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
    const rows = await scanAll(this.client, this.tableName);
    for (const row of rows) {
      const record = rowToResource(row as Record<string, unknown>);
      this.resources[record.id] = record;
    }
  }
}
