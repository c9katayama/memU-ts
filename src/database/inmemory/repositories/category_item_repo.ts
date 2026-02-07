import { createBaseRecord, type CategoryItem } from "../../models.js";
import { matchesWhere } from "../filter.js";
import type { CategoryItemRepo } from "../../interfaces.js";
import type { DatabaseState } from "../../state.js";

export class InMemoryCategoryItemRepository implements CategoryItemRepo {
  relations: CategoryItem[];

  constructor(private readonly state: DatabaseState) {
    this.relations = state.relations;
  }

  listRelations(where?: Record<string, unknown>): CategoryItem[] {
    if (!where || Object.keys(where).length === 0) {
      return [...this.relations];
    }
    return this.relations.filter((rel) => matchesWhere(rel as Record<string, unknown>, where));
  }

  linkItemCategory(item_id: string, cat_id: string, user_data?: Record<string, unknown>): CategoryItem {
    const existing = this.relations.find((rel) => rel.item_id === item_id && rel.category_id === cat_id);
    if (existing) {
      return existing;
    }
    const record: CategoryItem = {
      ...createBaseRecord(),
      item_id,
      category_id: cat_id,
      ...(user_data ?? {})
    };
    this.relations.push(record);
    return record;
  }

  unlinkItemCategory(item_id: string, cat_id: string): void {
    const next = this.relations.filter((rel) => !(rel.item_id === item_id && rel.category_id === cat_id));
    this.state.relations = next;
    this.relations = next;
  }

  getItemCategories(item_id: string): CategoryItem[] {
    return this.relations.filter((rel) => rel.item_id === item_id);
  }

  loadExisting(): void {
    return;
  }
}
