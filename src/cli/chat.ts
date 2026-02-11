import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { MemoryService } from "../app/service.js";
import { MultiAgentUserModel } from "../app/settings.js";
import { buildFriendlyReplyPrompt, buildScope, type ChatCLIArgs } from "./chat_core.js";

const createServiceForCLI = (): MemoryService => {
  const provider = (process.env.MEMU_LLM_PROVIDER ?? "openai").toLowerCase();
  if (provider === "openai") {
    const apiKey = process.env.OPENAI_API_KEY;
    if (!apiKey) {
      throw new Error("OPENAI_API_KEY is required for memu chat (or set MEMU_LLM_PROVIDER=bedrock)");
    }
    return new MemoryService({
      user_config: { model: MultiAgentUserModel },
      llm_profiles: {
        default: {
          provider: "openai",
          client_backend: "sdk",
          api_key: apiKey,
          chat_model: process.env.MEMU_CHAT_MODEL ?? "gpt-4o-mini",
          embed_model: process.env.MEMU_EMBED_MODEL ?? "text-embedding-3-small"
        }
      }
    });
  }

  if (provider === "bedrock") {
    return new MemoryService({
      user_config: { model: MultiAgentUserModel },
      llm_profiles: {
        default: {
          provider: "bedrock",
          client_backend: "bedrock",
          base_url: process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION ?? "ap-northeast-1",
          chat_model: process.env.MEMU_CHAT_MODEL ?? "anthropic.claude-3-haiku-20240307-v1:0",
          embed_model: process.env.MEMU_EMBED_MODEL ?? "amazon.titan-embed-text-v2:0"
        }
      }
    });
  }

  throw new Error(`Unsupported MEMU_LLM_PROVIDER '${provider}'`);
};

const writeTurnFile = async (text: string): Promise<string> => {
  const dir = path.join(os.tmpdir(), "memu-chat");
  await fs.mkdir(dir, { recursive: true });
  const fileName = `turn-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.txt`;
  const filePath = path.join(dir, fileName);
  await fs.writeFile(filePath, text, "utf-8");
  return filePath;
};

const extractSummaries = (result: Record<string, unknown>, topK: number): string[] => {
  const items = (result.items as Array<Record<string, unknown>> | undefined) ?? [];
  return items
    .slice(0, topK)
    .map((item) => String(item.summary ?? ""))
    .filter((text) => Boolean(text.trim()));
};

const printHelp = (): void => {
  process.stdout.write([
    "Commands:",
    "  /help              Show this help",
    "  /scope             Show current scope",
    "  /retrieve <query>  Retrieve memories only",
    "  /debug             Toggle debug memory output",
    "  /exit              Exit",
    ""
  ].join("\n"));
};

const renderScope = (scope: Record<string, unknown>): string => JSON.stringify(scope, null, 2);

export const runChatCLI = async (args: ChatCLIArgs): Promise<void> => {
  const scope = buildScope(args);
  const service = createServiceForCLI();
  const readline = await import("node:readline/promises");
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  let debug = false;

  process.stdout.write("memu chat started. type /help for commands.\n");
  process.stdout.write(`scope: ${renderScope(scope)}\n\n`);

  try {
    while (true) {
      const line = (await rl.question("you> ")).trim();
      if (!line) continue;

      if (line === "/exit") break;
      if (line === "/help") {
        printHelp();
        continue;
      }
      if (line === "/scope") {
        process.stdout.write(`${renderScope(scope)}\n`);
        continue;
      }
      if (line === "/debug") {
        debug = !debug;
        process.stdout.write(`debug: ${debug ? "on" : "off"}\n`);
        continue;
      }
      if (line.startsWith("/retrieve ")) {
        const query = line.replace("/retrieve ", "").trim();
        const result = await service.retrieve({
          queries: [{ role: "user", content: { text: query } }],
          where: scope
        });
        const summaries = extractSummaries(result, args.top_k);
        process.stdout.write(`retrieved(${summaries.length}):\n${summaries.map((s) => `- ${s}`).join("\n")}\n`);
        continue;
      }

      const localFile = await writeTurnFile(line);
      try {
        await service.memorize({
          resource_url: localFile,
          modality: "text",
          user: scope
        });
      } finally {
        await fs.unlink(localFile).catch(() => undefined);
      }

      const retrieved = await service.retrieve({
        queries: [{ role: "user", content: { text: line } }],
        where: scope
      });
      const summaries = extractSummaries(retrieved, args.top_k);
      if (debug) {
        process.stdout.write(`memories:\n${summaries.map((s) => `- ${s}`).join("\n")}\n`);
      }

      const prompt = buildFriendlyReplyPrompt({
        userMessage: line,
        memorySummaries: summaries
      });
      const reply = await service.llm_client.summarize(prompt, { system_prompt: null });
      process.stdout.write(`ai> ${String(reply).trim()}\n`);
    }
  } finally {
    rl.close();
    await service.close();
  }
};
