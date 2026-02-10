import { randomUUID } from "node:crypto";

export type MemoryType = "profile" | "event" | "knowledge" | "behavior" | "skill";

export interface BaseRecord {
  id: string;
  created_at: Date;
  updated_at: Date;
}

export interface Resource extends BaseRecord {
  url: string;
  modality: string;
  local_path: string;
  preprocessed_path?: string | null;
  caption?: string | null;
  embedding?: number[] | null;
  [key: string]: unknown;
}

export interface MemoryItem extends BaseRecord {
  resource_id?: string | null;
  memory_type: MemoryType | string;
  summary: string;
  embedding?: number[] | null;
  happened_at?: Date | null;
  extra?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface MemoryCategory extends BaseRecord {
  name: string;
  description: string;
  embedding?: number[] | null;
  summary?: string | null;
  [key: string]: unknown;
}

export interface CategoryItem extends BaseRecord {
  item_id: string;
  category_id: string;
  [key: string]: unknown;
}

export const createBaseRecord = (): BaseRecord => ({
  id: randomUUID(),
  created_at: new Date(),
  updated_at: new Date()
});
