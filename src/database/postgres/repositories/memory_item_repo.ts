import type { Pool } from "pg";
import { createBaseRecord, type MemoryItem } from "../../models.js";
import { matchesWhereCached, buildWhereClause, runQuery, normalizeEmbedding, prepareEmbedding } from "../base.js";
import { cosineTopK } from "../../inmemory/vector.js";
import type { MemoryItemRepo } from "../../interfaces.js";
import type { DatabaseState } from "../../state.js";

interface MemoryItemRow {
  id: string;
  created_at: string;
  updated_at: string;
  resource_id: string | null;
  memory_type: string;
  summary: string;
  embedding: unknown | null;
  happened_at: string | null;
  extra: unknown | null;
  [key: string]: unknown;
}

const parseExtra = (value: unknown): Record<string, unknown> => {
  if (!value) return {};
  if (typeof value === "string") {
    try {
      return JSON.parse(value) as Record<string, unknown>;
    } catch {
      return {};
    }
  }
  if (typeof value === "object") {
    return value as Record<string, unknown>;
  }
  return {};
};

const rowToItem = (row: MemoryItemRow): MemoryItem => {
  const { embedding, created_at, updated_at, extra, happened_at, ...rest } = row;
  const extras = rest as Record<string, unknown>;
  return {
    ...extras,
    id: row.id,
    resource_id: row.resource_id,
    memory_type: row.memory_type,
    summary: row.summary,
    embedding: normalizeEmbedding(embedding),
    created_at: new Date(created_at),
    updated_at: new Date(updated_at),
    extra: parseExtra(extra),
    happened_at: happened_at ? new Date(happened_at) : null
  };
};

export class PostgresMemoryItemRepository implements MemoryItemRepo {
  items: Record<string, MemoryItem>;

  constructor(
    private readonly pool: Pool,
    private readonly state: DatabaseState,
    private readonly scopeFields: string[],
    private readonly useVector: boolean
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
    const { clause, values } = buildWhereClause(where);
    await this.pool.query(`DELETE FROM memory_items ${clause}`, values);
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
    const scopeValues = this.scopeFields.map((field) => (record as Record<string, unknown>)[field] ?? null);
    const columns = [
      "id",
      "created_at",
      "updated_at",
      "resource_id",
      "memory_type",
      "summary",
      "embedding",
      "happened_at",
      "extra",
      ...this.scopeFields
    ];
    const values = [
      record.id,
      record.created_at.toISOString(),
      record.updated_at.toISOString(),
      record.resource_id,
      record.memory_type,
      record.summary,
      prepareEmbedding(record.embedding),
      record.happened_at ? record.happened_at.toISOString() : null,
      record.extra ?? {},
      ...scopeValues
    ];
    const placeholders = columns
      .map((col, idx) => (col === "embedding" ? `$${idx + 1}::vector` : `$${idx + 1}`))
      .join(", ");
    await this.pool.query(`INSERT INTO memory_items (${columns.join(", ")}) VALUES (${placeholders})`, values);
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
    await this.pool.query(
      `UPDATE memory_items SET memory_type = $1, summary = $2, embedding = $3::vector, updated_at = $4 WHERE id = $5`,
      [
        updated.memory_type,
        updated.summary,
        prepareEmbedding(updated.embedding),
        updated.updated_at.toISOString(),
        params.item_id
      ]
    );
    return updated;
  }

  async deleteItem(item_id: string): Promise<void> {
    delete this.items[item_id];
    await this.pool.query("DELETE FROM memory_items WHERE id = $1", [item_id]);
  }

  async vectorSearchItems(query_vec: number[], top_k: number, where?: Record<string, unknown>): Promise<Array<[string, number]>> {
    if (!this.useVector) {
      const corpus: Array<[string, number[] | null | undefined]> = [];
      for (const [id, item] of Object.entries(this.items)) {
        if (!where || matchesWhereCached(item as Record<string, unknown>, where)) {
          corpus.push([id, item.embedding]);
        }
      }
      return cosineTopK(query_vec, corpus, top_k);
    }

    const { clause, values } = buildWhereClause(where, 2);
    const whereClause = clause ? `${clause} AND embedding IS NOT NULL` : "WHERE embedding IS NOT NULL";
    const limitParam = `$${values.length + 2}`;
    const sql = `SELECT id, 1 - (embedding <=> $1::vector) AS score FROM memory_items ${whereClause} ORDER BY embedding <=> $1::vector LIMIT ${limitParam}`;
    const rows = await runQuery<{ id: string; score: number }>(
      this.pool,
      sql,
      [prepareEmbedding(query_vec), ...values, top_k]
    );
    return rows.map((row) => [row.id, row.score]);
  }

  async loadExisting(): Promise<void> {
    const rows = await runQuery<MemoryItemRow>(this.pool, "SELECT * FROM memory_items");
    for (const row of rows) {
      const record = rowToItem(row);
      this.items[record.id] = record;
    }
  }
}
