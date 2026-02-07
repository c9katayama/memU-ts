import type { Database } from "better-sqlite3";
import { createBaseRecord, type MemoryItem } from "../../models.js";
import { matchesWhereCached, buildWhereClause, runQuery } from "../base.js";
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
  embedding_json: string | null;
  happened_at: string | null;
  extra_json: string | null;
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

const parseExtra = (value: string | null): Record<string, unknown> => {
  if (!value) return {};
  try {
    return JSON.parse(value) as Record<string, unknown>;
  } catch {
    return {};
  }
};

const rowToItem = (row: MemoryItemRow): MemoryItem => {
  const { embedding_json, created_at, updated_at, extra_json, happened_at, ...rest } = row;
  const extras = rest as Record<string, unknown>;
  return {
    ...extras,
    id: row.id,
    resource_id: row.resource_id,
    memory_type: row.memory_type,
    summary: row.summary,
    embedding: parseEmbedding(embedding_json),
    created_at: new Date(created_at),
    updated_at: new Date(updated_at),
    extra: parseExtra(extra_json),
    happened_at: happened_at ? new Date(happened_at) : null
  };
};

export class SQLiteMemoryItemRepository implements MemoryItemRepo {
  items: Record<string, MemoryItem>;

  constructor(
    private readonly db: Database,
    private readonly state: DatabaseState,
    private readonly scopeFields: string[]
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

  clearItems(where?: Record<string, unknown>): Record<string, MemoryItem> {
    const deleted: Record<string, MemoryItem> = {};
    for (const [id, item] of Object.entries(this.items)) {
      if (!where || matchesWhereCached(item as Record<string, unknown>, where)) {
        deleted[id] = item;
        delete this.items[id];
      }
    }
    const { clause, values } = buildWhereClause(where);
    this.db.prepare(`DELETE FROM memory_items ${clause}`).run(values);
    return deleted;
  }

  createItem(params: {
    resource_id?: string | null;
    memory_type: string;
    summary: string;
    embedding?: number[] | null;
    user_data?: Record<string, unknown>;
  }): MemoryItem {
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
      "embedding_json",
      "happened_at",
      "extra_json",
      ...this.scopeFields
    ];
    const values = [
      record.id,
      record.created_at.toISOString(),
      record.updated_at.toISOString(),
      record.resource_id,
      record.memory_type,
      record.summary,
      serializeEmbedding(record.embedding),
      record.happened_at ? record.happened_at.toISOString() : null,
      JSON.stringify(record.extra ?? {}),
      ...scopeValues
    ];
    const placeholders = columns.map(() => "?").join(", ");
    this.db.prepare(`INSERT INTO memory_items (${columns.join(", ")}) VALUES (${placeholders})`).run(values);
    this.items[record.id] = record;
    return record;
  }

  updateItem(params: {
    item_id: string;
    memory_type?: string | null;
    summary?: string | null;
    embedding?: number[] | null;
  }): MemoryItem {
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
    this.db
      .prepare(
        `UPDATE memory_items SET memory_type = ?, summary = ?, embedding_json = ?, updated_at = ? WHERE id = ?`
      )
      .run(
        updated.memory_type,
        updated.summary,
        serializeEmbedding(updated.embedding),
        updated.updated_at.toISOString(),
        params.item_id
      );
    return updated;
  }

  deleteItem(item_id: string): void {
    delete this.items[item_id];
    this.db.prepare("DELETE FROM memory_items WHERE id = ?").run(item_id);
  }

  vectorSearchItems(query_vec: number[], top_k: number, where?: Record<string, unknown>): Array<[string, number]> {
    const corpus: Array<[string, number[] | null | undefined]> = [];
    for (const [id, item] of Object.entries(this.items)) {
      if (!where || matchesWhereCached(item as Record<string, unknown>, where)) {
        corpus.push([id, item.embedding]);
      }
    }
    return cosineTopK(query_vec, corpus, top_k);
  }

  loadExisting(): void {
    const rows = runQuery<MemoryItemRow>(this.db, "SELECT * FROM memory_items");
    for (const row of rows) {
      const record = rowToItem(row);
      this.items[record.id] = record;
    }
  }
}
