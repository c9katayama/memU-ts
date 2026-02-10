import { describe, it, expect } from "vitest";
import path from "node:path";
import os from "node:os";
import { promises as fs } from "node:fs";
import { MemoryService } from "../src/index.js";

const buildMockClient = () => ({
  chat_model: "mock-chat",
  embed_model: "mock-embed",
  async summarize(): Promise<string> {
    return "<memory><content>User likes jazz</content><category>preferences</category></memory>";
  },
  async embed(inputs: string[]): Promise<number[][]> {
    return inputs.map(() => [0.1, 0.2, 0.3]);
  },
  async transcribe(): Promise<string> {
    return "";
  },
  async vision(): Promise<string> {
    return "";
  }
});

const createService = (params: {
  resourcesDir: string;
  preprocessedDir: string;
  keepRaw: boolean;
  keepPreprocessed: boolean;
}): MemoryService => {
  const service = new MemoryService({
    llm_profiles: { default: { api_key: "test-key" } },
    blob_config: {
      resources_dir: params.resourcesDir,
      preprocessed_dir: params.preprocessedDir,
      keep_imported_resource_after_memorize: params.keepRaw,
      keep_preprocessed_data_after_memorize: params.keepPreprocessed
    },
    database_config: { metadata_store: { provider: "inmemory", ddl_mode: "create" } },
    memorize_config: { memory_types: ["profile"], memory_categories: [] },
    retrieve_config: {
      method: "rag",
      route_intention: false,
      sufficiency_check: false,
      category: { enabled: false, top_k: 0 },
      item: { enabled: true, top_k: 5 },
      resource: { enabled: false, top_k: 0 }
    }
  });
  (service as any)._llm_clients.default = buildMockClient();
  (service as any)._llm_clients.embedding = buildMockClient();
  return service;
};

describe("blob retention config", () => {
  it("keep_imported_resource_after_memorize=false なら取り込みリソースを削除する", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "memu-retention-"));
    const resourcesDir = path.join(tmpDir, "resources");
    const preprocessedDir = path.join(tmpDir, "preprocessed");
    const inputPath = path.join(tmpDir, "input.txt");
    await fs.writeFile(inputPath, "User likes jazz and coffee.", "utf-8");

    const service = createService({
      resourcesDir,
      preprocessedDir,
      keepRaw: false,
      keepPreprocessed: false
    });

    const result = await service.memorize({
      resource_url: inputPath,
      modality: "text",
      user: { workspace_id: "ws-1", user_id: "u-1" }
    });

    const resource = result.resource as Record<string, unknown>;
    const localPath = String(resource.local_path);
    const preprocessedPath = resource.preprocessed_path;

    await expect(fs.access(localPath)).rejects.toBeDefined();
    expect(preprocessedPath).toBeNull();
  });

  it("keep_preprocessed_data_after_memorize=true なら前処理データを保存する", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "memu-retention-"));
    const resourcesDir = path.join(tmpDir, "resources");
    const preprocessedDir = path.join(tmpDir, "preprocessed");
    const inputPath = path.join(tmpDir, "input.txt");
    await fs.writeFile(inputPath, "User likes jazz and coffee.", "utf-8");

    const service = createService({
      resourcesDir,
      preprocessedDir,
      keepRaw: true,
      keepPreprocessed: true
    });

    const result = await service.memorize({
      resource_url: inputPath,
      modality: "text",
      user: { workspace_id: "ws-1", user_id: "u-1" }
    });

    const resource = result.resource as Record<string, unknown>;
    const localPath = String(resource.local_path);
    const preprocessedPath = String(resource.preprocessed_path);

    await expect(fs.access(localPath)).resolves.toBeUndefined();
    await expect(fs.access(preprocessedPath)).resolves.toBeUndefined();
    expect(path.basename(preprocessedPath)).toBe("input.txt.md");
    const markdown = await fs.readFile(preprocessedPath, "utf-8");
    expect(markdown).toContain("# Preprocessed Resource");
    expect(markdown).toContain("- modality: text");
    expect(markdown).toContain("## Segments");
    expect(markdown).toContain("### Segment 1");
  });
});
