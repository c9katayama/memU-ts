export interface ChatCLIArgs {
  workspace_id: string;
  user_id?: string;
  agent_id?: string;
  channel_id?: string;
  memory_purpose: string;
  top_k: number;
}

export const CHAT_USAGE = `
Usage:
  memu chat --workspace <workspace_id> [options]

Options:
  --workspace, -w   Workspace ID (required)
  --user, -u        User ID
  --agent, -a       Agent ID
  --channel, -c     Channel ID
  --purpose, -p     Memory purpose (default: conversation)
  --top-k           Retrieve top-k (default: 5)
  --help, -h        Show help
`.trim();

const requireValue = (flag: string, value?: string): string => {
  if (!value || value.startsWith("-")) {
    throw new Error(`missing_value:${flag}`);
  }
  return value;
};

export const parseChatArgs = (argv: string[]): ChatCLIArgs => {
  const parsed: ChatCLIArgs = {
    workspace_id: "",
    memory_purpose: "conversation",
    top_k: 5
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--workspace" || token === "-w") {
      parsed.workspace_id = requireValue(token, argv[++i]);
      continue;
    }
    if (token === "--user" || token === "-u") {
      parsed.user_id = requireValue(token, argv[++i]);
      continue;
    }
    if (token === "--agent" || token === "-a") {
      parsed.agent_id = requireValue(token, argv[++i]);
      continue;
    }
    if (token === "--channel" || token === "-c") {
      parsed.channel_id = requireValue(token, argv[++i]);
      continue;
    }
    if (token === "--purpose" || token === "-p") {
      parsed.memory_purpose = requireValue(token, argv[++i]);
      continue;
    }
    if (token === "--top-k") {
      const raw = requireValue(token, argv[++i]);
      const value = Number(raw);
      if (!Number.isFinite(value) || value <= 0) {
        throw new Error("invalid_top_k");
      }
      parsed.top_k = Math.floor(value);
      continue;
    }
    if (token === "--help" || token === "-h") {
      throw new Error("help");
    }
    throw new Error(`unknown_option:${token}`);
  }

  if (!parsed.workspace_id) {
    throw new Error("workspace_required");
  }
  return parsed;
};

export const buildScope = (args: ChatCLIArgs): Record<string, unknown> => {
  const scope: Record<string, unknown> = {
    workspace_id: args.workspace_id
  };
  if (args.user_id) scope.user_id = args.user_id;
  if (args.agent_id) scope.agent_id = args.agent_id;
  if (args.channel_id) scope.channel_id = args.channel_id;
  if (args.memory_purpose) scope.memory_purpose = args.memory_purpose;
  return scope;
};

export const buildFriendlyReplyPrompt = (params: {
  userMessage: string;
  memorySummaries: string[];
}): string => {
  const memoryBlock = params.memorySummaries.length
    ? params.memorySummaries.map((m) => `- ${m}`).join("\n")
    : "- (関連記憶なし)";

  return [
    "あなたはフレンドリーなAIアシスタントです。",
    "以下の記憶候補を参考に、自然で短めの日本語で返答してください。",
    "記憶が不十分なら、断定せず自然に補足質問をしてください。",
    "",
    "## 記憶候補",
    memoryBlock,
    "",
    "## ユーザー入力",
    params.userMessage,
    "",
    "## 出力要件",
    "- 2〜4文",
    "- 絵文字は0〜1個",
    "- 箇条書きではなく会話文"
  ].join("\n");
};
