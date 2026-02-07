import { describe, it, expect, vi, beforeEach } from "vitest";
import { BedrockLLMClient } from "../src/llm/bedrock_client.js";
import { MemoryService } from "../src/index.js";

/* ================================================================== */
/*  AWS SDK モック                                                      */
/* ================================================================== */

// BedrockRuntimeClient.send をモック
const mockSend = vi.fn();

vi.mock("@aws-sdk/client-bedrock-runtime", () => {
  return {
    BedrockRuntimeClient: vi.fn().mockImplementation(() => ({
      send: mockSend
    })),
    InvokeModelCommand: vi.fn().mockImplementation((input: any) => ({
      ...input,
      __isMockCommand: true
    }))
  };
});

/* ================================================================== */
/*  ヘルパー: モックレスポンスのビルダー                                  */
/* ================================================================== */

function encodeBody(obj: Record<string, unknown>): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(obj));
}

/** Claude 形式のチャットレスポンスを生成 */
function mockClaudeResponse(text: string, inputTokens = 10, outputTokens = 20) {
  return {
    body: encodeBody({
      content: [{ type: "text", text }],
      usage: { input_tokens: inputTokens, output_tokens: outputTokens }
    })
  };
}

/** Nova 形式のチャットレスポンスを生成 */
function mockNovaResponse(text: string, inputTokens = 10, outputTokens = 20) {
  return {
    body: encodeBody({
      output: { message: { content: [{ text }] } },
      usage: { inputTokens, outputTokens }
    })
  };
}

/** Titan Embed 形式のレスポンスを生成 */
function mockEmbeddingResponse(dims: number = 4) {
  const embedding = Array.from({ length: dims }, (_, i) => (i + 1) * 0.1);
  return {
    body: encodeBody({
      embedding,
      inputTextTokenCount: 5
    })
  };
}

/* ================================================================== */
/*  BedrockLLMClient ユニットテスト                                      */
/* ================================================================== */

describe("BedrockLLMClient (unit)", () => {
  beforeEach(() => {
    mockSend.mockReset();
  });

  // ---- コンストラクタ ----

  it("デフォルト設定で作成できる", () => {
    const client = new BedrockLLMClient({
      chat_model: "anthropic.claude-3-haiku-20240307-v1:0"
    });
    expect(client.chat_model).toBe("anthropic.claude-3-haiku-20240307-v1:0");
    expect(client.embed_model).toBe("amazon.titan-embed-text-v2:0");
  });

  it("全設定を指定して作成できる", () => {
    const client = new BedrockLLMClient({
      region: "us-east-1",
      chat_model: "amazon.nova-lite-v1:0",
      embed_model: "amazon.titan-embed-text-v2:0",
      embed_dimensions: 512,
      embed_concurrency: 3,
      max_tokens: 2048,
      temperature: 0.5
    });
    expect(client.chat_model).toBe("amazon.nova-lite-v1:0");
    expect(client.embed_model).toBe("amazon.titan-embed-text-v2:0");
  });

  // ---- summarize (Claude) ----

  it("Claude モデルで summarize できる", async () => {
    mockSend.mockResolvedValueOnce(mockClaudeResponse("This is a summary."));

    const client = new BedrockLLMClient({
      chat_model: "anthropic.claude-3-haiku-20240307-v1:0"
    });
    const [text, raw] = await client.summarize("Summarize this text.");

    expect(text).toBe("This is a summary.");
    expect(raw).toHaveProperty("content");
    expect(mockSend).toHaveBeenCalledOnce();
  });

  it("Claude summarize で system_prompt が設定される", async () => {
    mockSend.mockResolvedValueOnce(mockClaudeResponse("Response with system prompt."));

    const client = new BedrockLLMClient({
      chat_model: "anthropic.claude-3-haiku-20240307-v1:0"
    });
    await client.summarize("Hello", { system_prompt: "You are a helpful assistant." });

    const sentCommand = mockSend.mock.calls[0][0];
    const body = JSON.parse(sentCommand.body);
    expect(body.system).toBe("You are a helpful assistant.");
    expect(body.anthropic_version).toBe("bedrock-2023-05-31");
  });

  it("Claude summarize で system_prompt が null の場合はフィールドを含まない", async () => {
    mockSend.mockResolvedValueOnce(mockClaudeResponse("No system prompt."));

    const client = new BedrockLLMClient({
      chat_model: "anthropic.claude-3-haiku-20240307-v1:0"
    });
    await client.summarize("Hello", { system_prompt: null });

    const sentCommand = mockSend.mock.calls[0][0];
    const body = JSON.parse(sentCommand.body);
    expect(body.system).toBeUndefined();
  });

  it("Claude summarize で max_tokens が設定される", async () => {
    mockSend.mockResolvedValueOnce(mockClaudeResponse("Short response."));

    const client = new BedrockLLMClient({
      chat_model: "anthropic.claude-3-haiku-20240307-v1:0"
    });
    await client.summarize("Hello", { max_tokens: 100 });

    const sentCommand = mockSend.mock.calls[0][0];
    const body = JSON.parse(sentCommand.body);
    expect(body.max_tokens).toBe(100);
  });

  // ---- summarize (Nova) ----

  it("Nova モデルで summarize できる", async () => {
    mockSend.mockResolvedValueOnce(mockNovaResponse("Nova summary."));

    const client = new BedrockLLMClient({
      chat_model: "amazon.nova-lite-v1:0"
    });
    const [text] = await client.summarize("Summarize this.");

    expect(text).toBe("Nova summary.");
    expect(mockSend).toHaveBeenCalledOnce();
  });

  it("Nova summarize のペイロード形式が正しい", async () => {
    mockSend.mockResolvedValueOnce(mockNovaResponse("Nova response."));

    const client = new BedrockLLMClient({
      chat_model: "amazon.nova-lite-v1:0"
    });
    await client.summarize("Hello", { system_prompt: "Be concise." });

    const sentCommand = mockSend.mock.calls[0][0];
    const body = JSON.parse(sentCommand.body);
    expect(body.messages[0].content[0].text).toBe("Hello");
    expect(body.system[0].text).toBe("Be concise.");
    expect(body.inferenceConfig).toBeDefined();
  });

  // ---- サポートされていないモデル ----

  it("未サポートのチャットモデルでエラーになる", async () => {
    const client = new BedrockLLMClient({
      chat_model: "unknown-model-v1"
    });
    await expect(client.summarize("Hello")).rejects.toThrow("Unsupported Bedrock chat model");
  });

  // ---- embed ----

  it("単一テキストの embedding を取得できる", async () => {
    mockSend.mockResolvedValueOnce(mockEmbeddingResponse(4));

    const client = new BedrockLLMClient({
      chat_model: "anthropic.claude-3-haiku-20240307-v1:0",
      embed_dimensions: 4
    });
    const [embeddings, meta] = await client.embed(["Hello world"]);

    expect(embeddings).toHaveLength(1);
    expect(embeddings[0]).toHaveLength(4);
    expect(embeddings[0][0]).toBeCloseTo(0.1);
    expect(meta).toHaveProperty("input_tokens");
    expect(mockSend).toHaveBeenCalledOnce();
  });

  it("複数テキストの embedding をバッチ処理できる", async () => {
    for (let i = 0; i < 3; i++) {
      mockSend.mockResolvedValueOnce(mockEmbeddingResponse(4));
    }

    const client = new BedrockLLMClient({
      chat_model: "anthropic.claude-3-haiku-20240307-v1:0",
      embed_dimensions: 4,
      embed_concurrency: 5
    });
    const [embeddings] = await client.embed(["text1", "text2", "text3"]);

    expect(embeddings).toHaveLength(3);
    expect(mockSend).toHaveBeenCalledTimes(3);
  });

  it("embed_concurrency を超えるバッチはチャンクされる", async () => {
    for (let i = 0; i < 4; i++) {
      mockSend.mockResolvedValueOnce(mockEmbeddingResponse(4));
    }

    const client = new BedrockLLMClient({
      chat_model: "anthropic.claude-3-haiku-20240307-v1:0",
      embed_concurrency: 2
    });
    const [embeddings] = await client.embed(["a", "b", "c", "d"]);

    expect(embeddings).toHaveLength(4);
    expect(mockSend).toHaveBeenCalledTimes(4);
  });

  it("embedding のペイロードに dimensions と normalize が含まれる", async () => {
    mockSend.mockResolvedValueOnce(mockEmbeddingResponse(1024));

    const client = new BedrockLLMClient({
      chat_model: "anthropic.claude-3-haiku-20240307-v1:0",
      embed_model: "amazon.titan-embed-text-v2:0",
      embed_dimensions: 1024
    });
    await client.embed(["Test"]);

    const sentCommand = mockSend.mock.calls[0][0];
    const body = JSON.parse(sentCommand.body);
    expect(body.inputText).toBe("Test");
    expect(body.dimensions).toBe(1024);
    expect(body.normalize).toBe(true);
  });

  // ---- transcribe ----

  it("transcribe は未サポートエラーを返す", async () => {
    const client = new BedrockLLMClient({
      chat_model: "anthropic.claude-3-haiku-20240307-v1:0"
    });
    await expect(client.transcribe()).rejects.toThrow("not supported by Bedrock");
  });

  // ---- vision ----

  it("未サポートモデルの vision でエラーになる", async () => {
    const client = new BedrockLLMClient({
      chat_model: "amazon.nova-lite-v1:0"
    });
    await expect(
      client.vision("Describe this image", "/tmp/nonexistent.jpg")
    ).rejects.toThrow();
  });
});

/* ================================================================== */
/*  MemoryService → BedrockLLMClient 統合テスト (unit)                  */
/* ================================================================== */

describe("MemoryService Bedrock 統合 (unit)", () => {
  beforeEach(() => {
    mockSend.mockReset();
  });

  it("client_backend='bedrock' で MemoryService を作成できる", () => {
    const service = new MemoryService({
      llm_profiles: {
        default: {
          provider: "bedrock",
          client_backend: "bedrock",
          chat_model: "anthropic.claude-3-haiku-20240307-v1:0",
          embed_model: "amazon.titan-embed-text-v2:0"
        }
      }
    });
    expect(service).toBeDefined();
    expect(service.llm_config.client_backend).toBe("bedrock");
    expect(service.llm_config.chat_model).toBe("anthropic.claude-3-haiku-20240307-v1:0");
  });

  it("bedrock と openai のプロファイルを混在できる", () => {
    const service = new MemoryService({
      llm_profiles: {
        default: {
          provider: "bedrock",
          client_backend: "bedrock",
          chat_model: "anthropic.claude-3-haiku-20240307-v1:0"
        },
        embedding: {
          provider: "openai",
          client_backend: "sdk",
          api_key: "sk-test",
          embed_model: "text-embedding-3-small"
        }
      }
    });
    expect(service.llm_profiles.profiles.default.client_backend).toBe("bedrock");
    expect(service.llm_profiles.profiles.embedding.client_backend).toBe("sdk");
  });

  it("region を base_url で指定できる", () => {
    const service = new MemoryService({
      llm_profiles: {
        default: {
          provider: "bedrock",
          client_backend: "bedrock",
          base_url: "us-east-1",
          chat_model: "anthropic.claude-3-haiku-20240307-v1:0"
        }
      }
    });
    // サービス作成時にエラーが出ないことを確認
    expect(service).toBeDefined();
  });

  it("bedrock クライアントで summarize を呼べる", async () => {
    mockSend.mockResolvedValueOnce(mockClaudeResponse("Mocked response"));

    const service = new MemoryService({
      llm_profiles: {
        default: {
          provider: "bedrock",
          client_backend: "bedrock",
          chat_model: "anthropic.claude-3-haiku-20240307-v1:0"
        }
      }
    });

    const client = (service as any)._get_llm_client();
    const result = await client.summarize("Hello");
    expect(result).toBe("Mocked response");
  });

  it("bedrock クライアントで embed を呼べる", async () => {
    mockSend.mockResolvedValueOnce(mockEmbeddingResponse(4));

    const service = new MemoryService({
      llm_profiles: {
        default: {
          provider: "bedrock",
          client_backend: "bedrock",
          chat_model: "anthropic.claude-3-haiku-20240307-v1:0",
          embed_model: "amazon.titan-embed-text-v2:0"
        }
      }
    });

    const client = (service as any)._get_llm_client();
    const result = await client.embed(["Test"]);
    expect(result).toHaveLength(1);
    expect(result[0]).toHaveLength(4);
  });
});
