import { describe, it, expect } from "vitest";
import path from "node:path";
import os from "node:os";
import { promises as fs } from "node:fs";
import { MemoryService } from "../src/index.js";

const apiKey = process.env.OPENAI_API_KEY;
const runLive = process.env.MEMU_RUN_LLM_TESTS === "1";

describe("MemoryService (in-memory)", () => {
  it.skipIf(!apiKey || !runLive)("memorize and retrieve", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "memu-test-"));
    try {
      const filePath = path.join(tmpDir, "sample.txt");
      await fs.writeFile(filePath, "User likes jazz and coffee. User lives in Tokyo.", "utf-8");
      const service = new MemoryService({
        llm_profiles: { default: { api_key: apiKey } },
        database_config: { metadata_store: { provider: "inmemory", ddl_mode: "create" } },
        memorize_config: { memory_types: ["profile"], memory_categories: [] },
        retrieve_config: {
          method: "rag",
          route_intention: false,
          sufficiency_check: false,
          category: { enabled: false, top_k: 0 },
          resource: { enabled: false, top_k: 0 }
        }
      });

      const memory = await service.memorize({
        resource_url: filePath,
        modality: "text",
        user: { workspace_id: "ws-test", user_id: "123" }
      });

      expect(memory).toBeDefined();

      const queries = [
        { role: "user", content: { text: "Tell me about preferences" } },
        { role: "assistant", content: { text: "Sure, I'll tell you about their preferences" } },
        { role: "user", content: { text: "What are they" } }
      ];

      const result = await service.retrieve({ queries, where: { workspace_id: "ws-test", user_id: "123" } });
      expect(result).toBeDefined();
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  }, 30000);
});
