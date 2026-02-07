import { createBaseRecord, type MemoryItem } from "../../models.js";
import { matchesWhere } from "../filter.js";
import { cosineTopK } from "../vector.js";
import type { MemoryItemRepo } from "../../interfaces.js";
import type { DatabaseState } from "../../state.js";

export class InMemoryMemoryItemRepository implements MemoryItemRepo {
  items: Record<string, MemoryItem>;

  constructor(private readonly state: DatabaseState) {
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
      if (matchesWhere(item as Record<string, unknown>, where)) {
        out[id] = item;
      }
    }
    return out;
  }

  clearItems(where?: Record<string, unknown>): Record<string, MemoryItem> {
    const deleted: Record<string, MemoryItem> = {};
    for (const [id, item] of Object.entries(this.items)) {
      if (!where || matchesWhere(item as Record<string, unknown>, where)) {
        deleted[id] = item;
        delete this.items[id];
      }
    }
    return deleted;
  }

  createItem(params: {
    resource_id?: string | null;
    memory_type: string;
    summary: string;
    embedding?: number[] | null;
    user_data?: Record<string, unknown>;
  }): MemoryItem {
    const record: MemoryItem = {
      ...createBaseRecord(),
      resource_id: params.resource_id ?? null,
      memory_type: params.memory_type,
      summary: params.summary,
      embedding: params.embedding ?? null,
      extra: {},
      ...(params.user_data ?? {})
    };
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
    return updated;
  }

  deleteItem(item_id: string): void {
    delete this.items[item_id];
  }

  vectorSearchItems(query_vec: number[], top_k: number, where?: Record<string, unknown>): Array<[string, number]> {
    const corpus: Array<[string, number[] | null | undefined]> = [];
    for (const [id, item] of Object.entries(this.items)) {
      if (!where || matchesWhere(item as Record<string, unknown>, where)) {
        corpus.push([id, item.embedding]);
      }
    }
    return cosineTopK(query_vec, corpus, top_k);
  }

  loadExisting(): void {
    return;
  }
}
