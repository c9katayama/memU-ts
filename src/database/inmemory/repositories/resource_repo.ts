import { createBaseRecord, type Resource } from "../../models.js";
import { matchesWhere } from "../filter.js";
import { cosineTopK } from "../vector.js";
import type { ResourceRepo } from "../../interfaces.js";
import type { DatabaseState } from "../../state.js";

export class InMemoryResourceRepository implements ResourceRepo {
  resources: Record<string, Resource>;

  constructor(private readonly state: DatabaseState) {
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
      if (matchesWhere(res as Record<string, unknown>, where)) {
        out[id] = res;
      }
    }
    return out;
  }

  clearResources(where?: Record<string, unknown>): Record<string, Resource> {
    const deleted: Record<string, Resource> = {};
    for (const [id, res] of Object.entries(this.resources)) {
      if (!where || matchesWhere(res as Record<string, unknown>, where)) {
        deleted[id] = res;
        delete this.resources[id];
      }
    }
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
    const record: Resource = {
      ...createBaseRecord(),
      url: params.url,
      modality: params.modality,
      local_path: params.local_path,
      preprocessed_path: params.preprocessed_path ?? null,
      caption: params.caption ?? null,
      embedding: params.embedding ?? null,
      ...(params.user_data ?? {})
    };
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
    return updated;
  }

  deleteResource(resource_id: string): void {
    delete this.resources[resource_id];
  }

  vectorSearchResources(query_vec: number[], top_k: number, where?: Record<string, unknown>): Array<[string, number]> {
    const corpus: Array<[string, number[] | null | undefined]> = [];
    for (const [id, res] of Object.entries(this.resources)) {
      if (!where || matchesWhere(res as Record<string, unknown>, where)) {
        corpus.push([id, res.embedding]);
      }
    }
    return cosineTopK(query_vec, corpus, top_k);
  }

  loadExisting(): void {
    return;
  }
}
