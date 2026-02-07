import type { MemoryService } from "../app/service.js";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

export class MemUIntegrationError extends Error {}

export class MemULangGraphTools {
  private readonly memoryService: MemoryService;

  constructor(memoryService: MemoryService) {
    this.memoryService = memoryService;
  }

  async tools(): Promise<any[]> {
    try {
      const { StructuredTool } = await import("@langchain/core/tools");
      return [this.saveMemoryTool(StructuredTool), this.searchMemoryTool(StructuredTool)];
    } catch (error) {
      throw new MemUIntegrationError(
        "Please install '@langchain/core' (and 'langgraph') to use the LangGraph integration."
      );
    }
  }

  private saveMemoryTool(StructuredTool: any): any {
    return StructuredTool.fromFunction({
      name: "save_memory",
      description: "Save a piece of information, conversation snippet, or memory for a user.",
      schema: undefined,
      func: async (input: { content: string; user_id: string; metadata?: Record<string, unknown> }) => {
        try {
          const filename = `memu_input_${randomUUID()}.txt`;
          const filePath = path.join(os.tmpdir(), filename);
          await fs.writeFile(filePath, input.content, "utf-8");
          await this.memoryService.memorize({
            resource_url: filePath,
            modality: "conversation",
            user: { user_id: input.user_id, ...(input.metadata ?? {}) }
          });
          await fs.unlink(filePath).catch(() => {});
          return "Memory saved successfully.";
        } catch (err: any) {
          return String(err?.message ?? err);
        }
      }
    });
  }

  private searchMemoryTool(StructuredTool: any): any {
    return StructuredTool.fromFunction({
      name: "search_memory",
      description: "Search for relevant memories or information for a user based on a query.",
      schema: undefined,
      func: async (input: { query: string; user_id: string; limit?: number; metadata_filter?: Record<string, unknown>; min_relevance_score?: number }) => {
        try {
          const queries = [{ role: "user", content: { text: input.query } }];
          const where = { user_id: input.user_id, ...(input.metadata_filter ?? {}) };
          const result = await this.memoryService.retrieve({ queries, where });
          const items = (result.items as any[]) ?? [];
          const filtered = (input.min_relevance_score ?? 0) > 0
            ? items.filter((item) => (item.score ?? 1) >= (input.min_relevance_score ?? 0))
            : items;
          if (!filtered.length) {
            return "No relevant memories found.";
          }
          return filtered.slice(0, input.limit ?? 5).map((item, idx) => `${idx + 1}. ${item.summary ?? ""}`).join("\n");
        } catch (err: any) {
          return String(err?.message ?? err);
        }
      }
    });
  }
}
