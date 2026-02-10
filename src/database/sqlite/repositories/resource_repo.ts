import type { Database } from "better-sqlite3";
import { createBaseRecord, type Resource } from "../../models.js";
import { matchesWhereCached, buildWhereClause, runQuery, runGet } from "../base.js";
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
  embedding_json: string | null;
  [key: string]: unknown;
}

const parseEmbedding = (value: string | null): number[] | null => {
  if (!value) return null;
  try {
    return JSON.parse(value) as number[];
  } catch {
    return null;
  }
};

const serializeEmbedding = (value?: number[] | null): string | null => {
  if (!value) return null;
  return JSON.stringify(value);
};

const rowToResource = (row: ResourceRow): Resource => {
  const { embedding_json, created_at, updated_at, ...rest } = row;
  const extras = rest as Record<string, unknown>;
  return {
    ...extras,
    id: row.id,
    url: row.url,
    modality: row.modality,
    local_path: row.local_path,
    preprocessed_path: row.preprocessed_path,
    caption: row.caption,
    embedding: parseEmbedding(embedding_json),
    created_at: new Date(created_at),
    updated_at: new Date(updated_at)
  };
};

export class SQLiteResourceRepository implements ResourceRepo {
  resources: Record<string, Resource>;

  constructor(
    private readonly db: Database,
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

  clearResources(where?: Record<string, unknown>): Record<string, Resource> {
    const deleted: Record<string, Resource> = {};
    for (const [id, res] of Object.entries(this.resources)) {
      if (!where || matchesWhereCached(res as Record<string, unknown>, where)) {
        deleted[id] = res;
        delete this.resources[id];
      }
    }
    const { clause, values } = buildWhereClause(where);
    this.db.prepare(`DELETE FROM resources ${clause}`).run(values);
    return deleted;
  }

  createResource(params: {
    url: string;
    modality: string;
    local_path: string;
    preprocessed_path?: string | null;
    caption?: string | null;
    embedding?: number[] | null;
    user_data?: Record<string, unknown>;
  }): Resource {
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
      "embedding_json",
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
      serializeEmbedding(record.embedding),
      ...scopeValues
    ];
    const placeholders = columns.map(() => "?").join(", ");
    this.db.prepare(`INSERT INTO resources (${columns.join(", ")}) VALUES (${placeholders})`).run(values);
    this.resources[record.id] = record;
    return record;
  }

  updateResource(params: {
    resource_id: string;
    url?: string;
    modality?: string;
    local_path?: string;
    preprocessed_path?: string | null;
    caption?: string | null;
    embedding?: number[] | null;
  }): Resource {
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
    this.db
      .prepare(
        `UPDATE resources SET url = ?, modality = ?, local_path = ?, preprocessed_path = ?, caption = ?, embedding_json = ?, updated_at = ? WHERE id = ?`
      )
      .run(
        updated.url,
        updated.modality,
        updated.local_path,
        updated.preprocessed_path ?? null,
        updated.caption ?? null,
        serializeEmbedding(updated.embedding),
        updated.updated_at.toISOString(),
        params.resource_id
      );
    return updated;
  }

  deleteResource(resource_id: string): void {
    delete this.resources[resource_id];
    this.db.prepare("DELETE FROM resources WHERE id = ?").run(resource_id);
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

  loadExisting(): void {
    const rows = runQuery<ResourceRow>(this.db, "SELECT * FROM resources");
    for (const row of rows) {
      const record = rowToResource(row);
      this.resources[record.id] = record;
    }
  }
}
