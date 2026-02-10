import type { Pool } from "pg";
import { createBaseRecord, type Resource } from "../../models.js";
import { matchesWhereCached, buildWhereClause, runQuery, normalizeEmbedding, prepareEmbedding } from "../base.js";
import { cosineTopK } from "../../inmemory/vector.js";
import type { ResourceRepo } from "../../interfaces.js";
import type { DatabaseState } from "../../state.js";

interface ResourceRow {
  id: string;
  created_at: string;
  updated_at: string;
  url: string;
  modality: string;
  local_path: string;
  preprocessed_path: string | null;
  caption: string | null;
  embedding: unknown | null;
  [key: string]: unknown;
}

const rowToResource = (row: ResourceRow): Resource => {
  const { embedding, created_at, updated_at, ...rest } = row;
  const extras = rest as Record<string, unknown>;
  return {
    ...extras,
    id: row.id,
    url: row.url,
    modality: row.modality,
    local_path: row.local_path,
    preprocessed_path: row.preprocessed_path,
    caption: row.caption,
    embedding: normalizeEmbedding(embedding),
    created_at: new Date(created_at),
    updated_at: new Date(updated_at)
  };
};

export class PostgresResourceRepository implements ResourceRepo {
  resources: Record<string, Resource>;

  constructor(
    private readonly pool: Pool,
    private readonly state: DatabaseState,
    private readonly scopeFields: string[]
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
    const { clause, values } = buildWhereClause(where);
    await this.pool.query(`DELETE FROM resources ${clause}`, values);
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
    const scopeValues = this.scopeFields.map((field) => (record as Record<string, unknown>)[field] ?? null);
    const columns = [
      "id",
      "created_at",
      "updated_at",
      "url",
      "modality",
      "local_path",
      "preprocessed_path",
      "caption",
      "embedding",
      ...this.scopeFields
    ];
    const values = [
      record.id,
      record.created_at.toISOString(),
      record.updated_at.toISOString(),
      record.url,
      record.modality,
      record.local_path,
      record.preprocessed_path ?? null,
      record.caption ?? null,
      prepareEmbedding(record.embedding),
      ...scopeValues
    ];
    const placeholders = columns
      .map((col, idx) => (col === "embedding" ? `$${idx + 1}::vector` : `$${idx + 1}`))
      .join(", ");
    await this.pool.query(`INSERT INTO resources (${columns.join(", ")}) VALUES (${placeholders})`, values);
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
    await this.pool.query(
      `UPDATE resources SET url = $1, modality = $2, local_path = $3, preprocessed_path = $4, caption = $5, embedding = $6::vector, updated_at = $7 WHERE id = $8`,
      [
        updated.url,
        updated.modality,
        updated.local_path,
        updated.preprocessed_path ?? null,
        updated.caption ?? null,
        prepareEmbedding(updated.embedding),
        updated.updated_at.toISOString(),
        params.resource_id
      ]
    );
    return updated;
  }

  async deleteResource(resource_id: string): Promise<void> {
    delete this.resources[resource_id];
    await this.pool.query("DELETE FROM resources WHERE id = $1", [resource_id]);
  }

  vectorSearchResources(query_vec: number[], top_k: number, where?: Record<string, unknown>): Array<[string, number]> {
    const corpus: Array<[string, number[] | null | undefined]> = [];
    for (const [id, res] of Object.entries(this.resources)) {
      if (!where || matchesWhereCached(res as Record<string, unknown>, where)) {
        corpus.push([id, res.embedding]);
      }
    }
    return cosineTopK(query_vec, corpus, top_k);
  }

  async loadExisting(): Promise<void> {
    const rows = await runQuery<ResourceRow>(this.pool, "SELECT * FROM resources");
    for (const row of rows) {
      const record = rowToResource(row);
      this.resources[record.id] = record;
    }
  }
}
