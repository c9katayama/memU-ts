import { describe, it, expect } from "vitest";
import { buildFriendlyReplyPrompt, buildScope, parseChatArgs } from "../src/cli/chat_core.js";

describe("chat_core parseChatArgs", () => {
  it("workspace 必須で引数をパースする", () => {
    const parsed = parseChatArgs(["--workspace", "ws-1", "--user", "u-1", "--top-k", "7"]);
    expect(parsed.workspace_id).toBe("ws-1");
    expect(parsed.user_id).toBe("u-1");
    expect(parsed.top_k).toBe(7);
    expect(parsed.memory_purpose).toBe("conversation");
  });

  it("workspace 未指定はエラー", () => {
    expect(() => parseChatArgs(["--user", "u-1"])).toThrow("workspace_required");
  });
});

describe("chat_core scope and prompt", () => {
  it("scope を正しく構築する", () => {
    const scope = buildScope({
      workspace_id: "ws-1",
      user_id: "u-1",
      agent_id: "a-1",
      channel_id: "c-1",
      memory_purpose: "conversation",
      top_k: 5
    });
    expect(scope).toEqual({
      workspace_id: "ws-1",
      user_id: "u-1",
      agent_id: "a-1",
      channel_id: "c-1",
      memory_purpose: "conversation"
    });
  });

  it("フレンドリー応答プロンプトに記憶候補を埋め込む", () => {
    const prompt = buildFriendlyReplyPrompt({
      userMessage: "最近コーヒーにハマってる",
      memorySummaries: ["ユーザーはジャズとコーヒーが好き"]
    });
    expect(prompt).toContain("フレンドリー");
    expect(prompt).toContain("最近コーヒーにハマってる");
    expect(prompt).toContain("ユーザーはジャズとコーヒーが好き");
  });
});
