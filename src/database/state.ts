import type { CategoryItem, MemoryCategory, MemoryItem, Resource } from "./models.js";

export class DatabaseState {
  resources: Record<string, Resource> = {};
  items: Record<string, MemoryItem> = {};
  categories: Record<string, MemoryCategory> = {};
  relations: CategoryItem[] = [];
}
