import type { CategoryItem, MemoryCategory, MemoryItem, Resource } from "./models.js";

export interface ResourceRepo {
  resources: Record<string, Resource>;
  getResource(id: string): Resource | null | Promise<Resource | null>;
  listResources(where?: Record<string, unknown>): Record<string, Resource> | Promise<Record<string, Resource>>;
  clearResources(where?: Record<string, unknown>): Record<string, Resource> | Promise<Record<string, Resource>>;
  createResource(params: {
    url: string;
    modality: string;
    local_path: string;
    preprocessed_path?: string | null;
    caption?: string | null;
    embedding?: number[] | null;
    user_data?: Record<string, unknown>;
  }): Resource | Promise<Resource>;
  updateResource(params: {
    resource_id: string;
    url?: string;
    modality?: string;
    local_path?: string;
    preprocessed_path?: string | null;
    caption?: string | null;
    embedding?: number[] | null;
  }): Resource | Promise<Resource>;
  deleteResource(resource_id: string): void | Promise<void>;
  vectorSearchResources(
    query_vec: number[],
    top_k: number,
    where?: Record<string, unknown>
  ): Array<[string, number]> | Promise<Array<[string, number]>>;
  loadExisting(): Promise<void> | void;
}

export interface MemoryCategoryRepo {
  categories: Record<string, MemoryCategory>;
  getCategory(category_id: string): MemoryCategory | null | Promise<MemoryCategory | null>;
  getOrCreateCategory(params: {
    name: string;
    description: string;
    embedding?: number[] | null;
    user_data?: Record<string, unknown>;
  }): MemoryCategory | Promise<MemoryCategory>;
  listCategories(where?: Record<string, unknown>): Record<string, MemoryCategory> | Promise<Record<string, MemoryCategory>>;
  updateCategory(params: {
    category_id: string;
    name?: string;
    description?: string;
    summary?: string | null;
    embedding?: number[] | null;
  }): MemoryCategory | Promise<MemoryCategory>;
  clearCategories(where?: Record<string, unknown>): Record<string, MemoryCategory> | Promise<Record<string, MemoryCategory>>;
  vectorSearchCategories(
    query_vec: number[],
    top_k: number,
    where?: Record<string, unknown>
  ): Array<[string, number]> | Promise<Array<[string, number]>>;
  loadExisting(): Promise<void> | void;
}

export interface MemoryItemRepo {
  items: Record<string, MemoryItem>;
  getItem(item_id: string): MemoryItem | null | Promise<MemoryItem | null>;
  listItems(where?: Record<string, unknown>): Record<string, MemoryItem> | Promise<Record<string, MemoryItem>>;
  clearItems(where?: Record<string, unknown>): Record<string, MemoryItem> | Promise<Record<string, MemoryItem>>;
  createItem(params: {
    resource_id?: string | null;
    memory_type: string;
    summary: string;
    embedding?: number[] | null;
    user_data?: Record<string, unknown>;
  }): MemoryItem | Promise<MemoryItem>;
  updateItem(params: {
    item_id: string;
    memory_type?: string | null;
    summary?: string | null;
    embedding?: number[] | null;
  }): MemoryItem | Promise<MemoryItem>;
  deleteItem(item_id: string): void | Promise<void>;
  vectorSearchItems(
    query_vec: number[],
    top_k: number,
    where?: Record<string, unknown>
  ): Array<[string, number]> | Promise<Array<[string, number]>>;
  loadExisting(): Promise<void> | void;
}

export interface CategoryItemRepo {
  relations: CategoryItem[];
  listRelations(where?: Record<string, unknown>): CategoryItem[] | Promise<CategoryItem[]>;
  linkItemCategory(
    item_id: string,
    cat_id: string,
    user_data?: Record<string, unknown>
  ): CategoryItem | Promise<CategoryItem>;
  unlinkItemCategory(item_id: string, cat_id: string): void | Promise<void>;
  getItemCategories(item_id: string): CategoryItem[] | Promise<CategoryItem[]>;
  loadExisting(): Promise<void> | void;
}

export interface Database {
  resource_repo: ResourceRepo;
  memory_category_repo: MemoryCategoryRepo;
  memory_item_repo: MemoryItemRepo;
  category_item_repo: CategoryItemRepo;

  resources: Record<string, Resource>;
  items: Record<string, MemoryItem>;
  categories: Record<string, MemoryCategory>;
  relations: CategoryItem[];

  close(): Promise<void> | void;
}
