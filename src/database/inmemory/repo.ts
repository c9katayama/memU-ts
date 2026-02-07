import type { Database } from "../interfaces.js";
import { DatabaseState } from "../state.js";
import { InMemoryCategoryItemRepository } from "./repositories/category_item_repo.js";
import { InMemoryMemoryCategoryRepository } from "./repositories/memory_category_repo.js";
import { InMemoryMemoryItemRepository } from "./repositories/memory_item_repo.js";
import { InMemoryResourceRepository } from "./repositories/resource_repo.js";

export class InMemoryStore implements Database {
  resources: Database["resources"];
  items: Database["items"];
  categories: Database["categories"];
  relations: Database["relations"];

  resource_repo: Database["resource_repo"];
  memory_category_repo: Database["memory_category_repo"];
  memory_item_repo: Database["memory_item_repo"];
  category_item_repo: Database["category_item_repo"];

  constructor(state?: DatabaseState) {
    const shared = state ?? new DatabaseState();
    this.resources = shared.resources;
    this.items = shared.items;
    this.categories = shared.categories;
    this.relations = shared.relations;

    this.resource_repo = new InMemoryResourceRepository(shared);
    this.memory_category_repo = new InMemoryMemoryCategoryRepository(shared);
    this.memory_item_repo = new InMemoryMemoryItemRepository(shared);
    this.category_item_repo = new InMemoryCategoryItemRepository(shared);
  }

  close(): void {
    return;
  }
}
