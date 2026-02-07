import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  BedrockRuntimeClient,
  InvokeModelCommand
} from "@aws-sdk/client-bedrock-runtime";
import type { LLMClient } from "./client.js";

export interface BedrockClientConfig {
  /** AWS region (default: "ap-northeast-1") */
  region?: string;
  /** Chat model ID (e.g. "anthropic.claude-3-haiku-20240307-v1:0") */
  chat_model: string;
  /** Embedding model ID (e.g. "amazon.titan-embed-text-v2:0") */
  embed_model?: string;
  /** Embedding dimensions (default: 1024) */
  embed_dimensions?: number;
  /** Concurrency limit for batch embedding (default: 5) */
  embed_concurrency?: number;
  /** Max tokens for chat responses (default: 4096) */
  max_tokens?: number;
  /** Temperature for chat (default: 0.2) */
  temperature?: number;
}

/**
 * LLMClient implementation backed by AWS Bedrock.
 *
 * Supports:
 *  - Chat: Anthropic Claude and Amazon Nova models
 *  - Embedding: Amazon Titan Embed Text V2
 *  - Vision: Anthropic Claude with base64 images
 *
 * Authentication is handled by the AWS SDK default credential chain
 * (env vars, ~/.aws/credentials, IAM role, etc.).
 */
export class BedrockLLMClient implements LLMClient {
  readonly chat_model: string;
  readonly embed_model: string;
  private readonly client: BedrockRuntimeClient;
  private readonly embedDimensions: number;
  private readonly embedConcurrency: number;
  private readonly defaultMaxTokens: number;
  private readonly defaultTemperature: number;

  constructor(config: BedrockClientConfig) {
    this.chat_model = config.chat_model;
    this.embed_model = config.embed_model ?? "amazon.titan-embed-text-v2:0";
    this.embedDimensions = config.embed_dimensions ?? 1024;
    this.embedConcurrency = config.embed_concurrency ?? 5;
    this.defaultMaxTokens = config.max_tokens ?? 4096;
    this.defaultTemperature = config.temperature ?? 0.2;
    this.client = new BedrockRuntimeClient({
      region: config.region ?? "ap-northeast-1"
    });
  }

  /* ------------------------------------------------------------------ */
  /*  Chat (summarize)                                                   */
  /* ------------------------------------------------------------------ */

  async summarize(
    text: string,
    options?: { max_tokens?: number | null; system_prompt?: string | null }
  ): Promise<[string, Record<string, unknown>]> {
    const payload = this.buildChatPayload(text, {
      system_prompt: options?.system_prompt,
      max_tokens: options?.max_tokens
    });

    const responseBody = await this.invoke(this.chat_model, payload);
    const content = this.parseChatResponse(responseBody);
    return [content, responseBody];
  }

  /* ------------------------------------------------------------------ */
  /*  Vision                                                             */
  /* ------------------------------------------------------------------ */

  async vision(
    prompt: string,
    image_path: string,
    options?: { max_tokens?: number | null; system_prompt?: string | null }
  ): Promise<[string, Record<string, unknown>]> {
    const imageData = await readFile(image_path);
    const base64 = imageData.toString("base64");
    const mimeType = this.detectMimeType(image_path);

    const payload = this.buildVisionPayload(prompt, base64, mimeType, {
      system_prompt: options?.system_prompt,
      max_tokens: options?.max_tokens
    });

    const responseBody = await this.invoke(this.chat_model, payload);
    const content = this.parseChatResponse(responseBody);
    return [content, responseBody];
  }

  /* ------------------------------------------------------------------ */
  /*  Embedding                                                          */
  /* ------------------------------------------------------------------ */

  async embed(inputs: string[]): Promise<[number[][], Record<string, unknown>]> {
    const results: number[][] = [];
    let totalInputTokens = 0;

    for (let i = 0; i < inputs.length; i += this.embedConcurrency) {
      const batch = inputs.slice(i, i + this.embedConcurrency);
      const batchResults = await Promise.all(
        batch.map(async (text) => {
          const payload = {
            inputText: text,
            dimensions: this.embedDimensions,
            normalize: true
          };
          const responseBody = await this.invoke(this.embed_model, payload);
          totalInputTokens += (responseBody.inputTextTokenCount as number) ?? 0;
          return responseBody.embedding as number[];
        })
      );
      results.push(...batchResults);
    }

    return [results, { input_tokens: totalInputTokens, model: this.embed_model }];
  }

  /* ------------------------------------------------------------------ */
  /*  Transcribe (not supported by Bedrock)                              */
  /* ------------------------------------------------------------------ */

  async transcribe(): Promise<[string, Record<string, unknown> | null]> {
    throw new Error("Transcription is not supported by Bedrock. Use OpenAI for audio transcription.");
  }

  /* ------------------------------------------------------------------ */
  /*  Internal helpers                                                   */
  /* ------------------------------------------------------------------ */

  private async invoke(modelId: string, payload: Record<string, unknown>): Promise<Record<string, any>> {
    const command = new InvokeModelCommand({
      modelId,
      contentType: "application/json",
      accept: "application/json",
      body: JSON.stringify(payload)
    });

    const response = await this.client.send(command);
    return JSON.parse(new TextDecoder().decode(response.body));
  }

  private buildChatPayload(
    text: string,
    options: { system_prompt?: string | null; max_tokens?: number | null }
  ): Record<string, unknown> {
    const maxTokens = options.max_tokens ?? this.defaultMaxTokens;

    if (this.chat_model.includes("anthropic.claude")) {
      const payload: Record<string, unknown> = {
        anthropic_version: "bedrock-2023-05-31",
        max_tokens: maxTokens,
        temperature: this.defaultTemperature,
        messages: [{ role: "user", content: text }]
      };
      if (options.system_prompt) {
        payload.system = options.system_prompt;
      }
      return payload;
    }

    if (this.chat_model.includes("amazon.nova")) {
      const payload: Record<string, unknown> = {
        messages: [
          { role: "user", content: [{ text }] }
        ],
        inferenceConfig: {
          maxTokens,
          temperature: this.defaultTemperature
        }
      };
      if (options.system_prompt) {
        payload.system = [{ text: options.system_prompt }];
      }
      return payload;
    }

    throw new Error(`Unsupported Bedrock chat model: ${this.chat_model}`);
  }

  private buildVisionPayload(
    prompt: string,
    base64Image: string,
    mimeType: string,
    options: { system_prompt?: string | null; max_tokens?: number | null }
  ): Record<string, unknown> {
    const maxTokens = options.max_tokens ?? this.defaultMaxTokens;

    if (this.chat_model.includes("anthropic.claude")) {
      const payload: Record<string, unknown> = {
        anthropic_version: "bedrock-2023-05-31",
        max_tokens: maxTokens,
        temperature: this.defaultTemperature,
        messages: [
          {
            role: "user",
            content: [
              {
                type: "image",
                source: {
                  type: "base64",
                  media_type: mimeType,
                  data: base64Image
                }
              },
              { type: "text", text: prompt }
            ]
          }
        ]
      };
      if (options.system_prompt) {
        payload.system = options.system_prompt;
      }
      return payload;
    }

    throw new Error(`Vision is not supported for model: ${this.chat_model}`);
  }

  private parseChatResponse(responseBody: Record<string, any>): string {
    // Claude response format
    if (responseBody.content && Array.isArray(responseBody.content)) {
      return responseBody.content[0]?.text ?? "";
    }
    // Nova response format
    if (responseBody.output?.message?.content) {
      return responseBody.output.message.content[0]?.text ?? "";
    }
    throw new Error(`Failed to parse Bedrock response: ${JSON.stringify(responseBody).slice(0, 200)}`);
  }

  private detectMimeType(imagePath: string): string {
    const ext = path.extname(imagePath).toLowerCase();
    return (
      {
        ".jpg": "image/jpeg",
        ".jpeg": "image/jpeg",
        ".png": "image/png",
        ".gif": "image/gif",
        ".webp": "image/webp"
      }[ext] ?? "image/jpeg"
    );
  }
}
