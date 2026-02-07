import type { Pool } from "pg";
import { createBaseRecord, type MemoryCategory } from "../../models.js";
import { matchesWhereCached, buildWhereClause, runQuery, normalizeEmbedding, prepareEmbedding } from "../base.js";
import { cosineTopK } from "../../inmemory/vector.js";
import type { MemoryCategoryRepo } from "../../interfaces.js";
import type { DatabaseState } from "../../state.js";

interface MemoryCategoryRow {
  id: string;
  created_at: string;
  updated_at: string;
  name: string;
  description: string;
  embedding: unknown | null;
  summary: string | null;
  [key: string]: unknown;
}

const rowToCategory = (row: MemoryCategoryRow): MemoryCategory => {
  const { embedding, created_at, updated_at, ...rest } = row;
  const extras = rest as Record<string, unknown>;
  return {
    ...extras,
    id: row.id,
    name: row.name,
    description: row.description,
    summary: row.summary,
    embedding: normalizeEmbedding(embedding),
    created_at: new Date(created_at),
    updated_at: new Date(updated_at)
  };
};

export class PostgresMemoryCategoryRepository implements MemoryCategoryRepo {
  categories: Record<string, MemoryCategory>;

  constructor(
    private readonly pool: Pool,
    private readonly state: DatabaseState,
    private readonly scopeFields: string[]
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
    if (existing) {
      return existing;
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
    const scopeValues = this.scopeFields.map((field) => (record as Record<string, unknown>)[field] ?? null);
    const columns = [
      "id",
      "created_at",
      "updated_at",
      "name",
      "description",
      "embedding",
      "summary",
      ...this.scopeFields
    ];
    const values = [
      record.id,
      record.created_at.toISOString(),
      record.updated_at.toISOString(),
      record.name,
      record.description,
      prepareEmbedding(record.embedding),
      record.summary ?? null,
      ...scopeValues
    ];
    const placeholders = columns
      .map((col, idx) => (col === "embedding" ? `$${idx + 1}::vector` : `$${idx + 1}`))
      .join(", ");
    await this.pool.query(`INSERT INTO memory_categories (${columns.join(", ")}) VALUES (${placeholders})`, values);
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
    await this.pool.query(
      `UPDATE memory_categories SET name = $1, description = $2, summary = $3, embedding = $4::vector, updated_at = $5 WHERE id = $6`,
      [
        updated.name,
        updated.description,
        updated.summary ?? null,
        prepareEmbedding(updated.embedding),
        updated.updated_at.toISOString(),
        params.category_id
      ]
    );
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
    const { clause, values } = buildWhereClause(where);
    await this.pool.query(`DELETE FROM memory_categories ${clause}`, values);
    return deleted;
  }

  vectorSearchCategories(query_vec: number[], top_k: number, where?: Record<string, unknown>): Array<[string, number]> {
    const corpus: Array<[string, number[] | null | undefined]> = [];
    for (const [id, cat] of Object.entries(this.categories)) {
      if (!where || matchesWhereCached(cat as Record<string, unknown>, where)) {
        corpus.push([id, cat.embedding]);
      }
    }
    return cosineTopK(query_vec, corpus, top_k);
  }

  async loadExisting(): Promise<void> {
    const rows = await runQuery<MemoryCategoryRow>(this.pool, "SELECT * FROM memory_categories");
    for (const row of rows) {
      const record = rowToCategory(row);
      this.categories[record.id] = record;
    }
  }
}
