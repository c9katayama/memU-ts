import { createBaseRecord, type MemoryCategory } from "../../models.js";
import { matchesWhere } from "../filter.js";
import { cosineTopK } from "../vector.js";
import type { MemoryCategoryRepo } from "../../interfaces.js";
import type { DatabaseState } from "../../state.js";

export class InMemoryMemoryCategoryRepository implements MemoryCategoryRepo {
  categories: Record<string, MemoryCategory>;

  constructor(private readonly state: DatabaseState) {
    this.categories = state.categories;
  }

  getCategory(category_id: string): MemoryCategory | null {
    return this.categories[category_id] ?? null;
  }

  getOrCreateCategory(params: {
    name: string;
    description: string;
    embedding?: number[] | null;
    user_data?: Record<string, unknown>;
  }): MemoryCategory {
    const existing = Object.values(this.categories).find(
      (cat) => cat.name === params.name && matchesWhere(cat as Record<string, unknown>, params.user_data)
    );
    if (existing) {
      return existing;
    }
    const record: MemoryCategory = {
      ...createBaseRecord(),
      name: params.name,
      description: params.description,
      embedding: params.embedding ?? null,
      summary: null,
      ...(params.user_data ?? {})
    };
    this.categories[record.id] = record;
    return record;
  }

  listCategories(where?: Record<string, unknown>): Record<string, MemoryCategory> {
    if (!where || Object.keys(where).length === 0) {
      return { ...this.categories };
    }
    const out: Record<string, MemoryCategory> = {};
    for (const [id, cat] of Object.entries(this.categories)) {
      if (matchesWhere(cat as Record<string, unknown>, where)) {
        out[id] = cat;
      }
    }
    return out;
  }

  updateCategory(params: {
    category_id: string;
    name?: string;
    description?: string;
    summary?: string | null;
    embedding?: number[] | null;
  }): MemoryCategory {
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
    return updated;
  }

  clearCategories(where?: Record<string, unknown>): Record<string, MemoryCategory> {
    const deleted: Record<string, MemoryCategory> = {};
    for (const [id, cat] of Object.entries(this.categories)) {
      if (!where || matchesWhere(cat as Record<string, unknown>, where)) {
        deleted[id] = cat;
        delete this.categories[id];
      }
    }
    return deleted;
  }

  vectorSearchCategories(query_vec: number[], top_k: number, where?: Record<string, unknown>): Array<[string, number]> {
    const corpus: Array<[string, number[] | null | undefined]> = [];
    for (const [id, cat] of Object.entries(this.categories)) {
      if (!where || matchesWhere(cat as Record<string, unknown>, where)) {
        corpus.push([id, cat.embedding]);
      }
    }
    return cosineTopK(query_vec, corpus, top_k);
  }

  loadExisting(): void {
    return;
  }
}
