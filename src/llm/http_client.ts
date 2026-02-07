import { readFile } from "node:fs/promises";
import path from "node:path";
import { OpenAILLMBackend } from "./backends/openai.js";
import { OpenRouterLLMBackend } from "./backends/openrouter.js";
import { DoubaoLLMBackend } from "./backends/doubao.js";
import { GrokBackend } from "./backends/grok.js";
import type { LLMBackend } from "./backends/base.js";
import type { LLMClient } from "./client.js";

interface EmbeddingBackend {
  name: string;
  embedding_endpoint: string;
  build_embedding_payload(params: { inputs: string[]; embed_model: string }): Record<string, unknown>;
  parse_embedding_response(data: Record<string, any>): number[][];
}

class OpenAIEmbeddingBackend implements EmbeddingBackend {
  name = "openai";
  embedding_endpoint = "/embeddings";
  build_embedding_payload(params: { inputs: string[]; embed_model: string }): Record<string, unknown> {
    return { model: params.embed_model, input: params.inputs };
  }
  parse_embedding_response(data: Record<string, any>): number[][] {
    return (data.data ?? []).map((d: any) => d.embedding as number[]);
  }
}

class DoubaoEmbeddingBackend extends OpenAIEmbeddingBackend {
  name = "doubao";
  embedding_endpoint = "/api/v3/embeddings";
  build_embedding_payload(params: { inputs: string[]; embed_model: string }): Record<string, unknown> {
    return { model: params.embed_model, input: params.inputs, encoding_format: "float" };
  }
}

class OpenRouterEmbeddingBackend extends OpenAIEmbeddingBackend {
  name = "openrouter";
  embedding_endpoint = "/api/v1/embeddings";
}

const LLM_BACKENDS: Record<string, () => LLMBackend> = {
  openai: () => new OpenAILLMBackend(),
  openrouter: () => new OpenRouterLLMBackend(),
  doubao: () => new DoubaoLLMBackend(),
  grok: () => new GrokBackend()
};

const EMBEDDING_BACKENDS: Record<string, () => EmbeddingBackend> = {
  openai: () => new OpenAIEmbeddingBackend(),
  openrouter: () => new OpenRouterEmbeddingBackend(),
  doubao: () => new DoubaoEmbeddingBackend(),
  grok: () => new OpenAIEmbeddingBackend()
};

export const registerLLMBackend = (name: string, factory: () => LLMBackend): void => {
  LLM_BACKENDS[name.toLowerCase()] = factory;
};

export const registerEmbeddingBackend = (name: string, factory: () => EmbeddingBackend): void => {
  EMBEDDING_BACKENDS[name.toLowerCase()] = factory;
};

export class HTTPLLMClient implements LLMClient {
  base_url: string;
  api_key: string;
  chat_model: string;
  provider: string;
  backend: LLMBackend;
  embedding_backend: EmbeddingBackend;
  summary_endpoint: string;
  embedding_endpoint: string;
  embed_model: string;
  timeout: number;

  constructor(params: {
    base_url: string;
    api_key: string;
    chat_model: string;
    provider?: string;
    endpoint_overrides?: Record<string, string>;
    timeout?: number;
    embed_model?: string | null;
  }) {
    this.base_url = params.base_url.replace(/\/$/, "");
    this.api_key = params.api_key ?? "";
    this.chat_model = params.chat_model;
    this.provider = (params.provider ?? "openai").toLowerCase();
    this.backend = this.loadBackend(this.provider);
    this.embedding_backend = this.loadEmbeddingBackend(this.provider);
    const overrides = params.endpoint_overrides ?? {};
    this.summary_endpoint = overrides.chat || overrides.summary || this.backend.summary_endpoint;
    this.embedding_endpoint =
      overrides.embeddings || overrides.embedding || overrides.embed || this.embedding_backend.embedding_endpoint;
    this.embed_model = params.embed_model ?? params.chat_model;
    this.timeout = params.timeout ?? 60_000;
  }

  async summarize(
    text: string,
    options?: { max_tokens?: number | null; system_prompt?: string | null }
  ): Promise<[string, Record<string, unknown>]> {
    const payload = this.backend.build_summary_payload({
      text,
      system_prompt: options?.system_prompt ?? null,
      chat_model: this.chat_model,
      max_tokens: options?.max_tokens ?? null
    });
    const data = await this.postJson(this.summary_endpoint, payload);
    return [this.backend.parse_summary_response(data), data];
  }

  async vision(
    prompt: string,
    image_path: string,
    options?: { max_tokens?: number | null; system_prompt?: string | null }
  ): Promise<[string, Record<string, unknown>]> {
    const imageData = await readFile(image_path);
    const base64 = imageData.toString("base64");
    const mimeType = this.detectMimeType(image_path);
    const payload = this.backend.build_vision_payload({
      prompt,
      base64_image: base64,
      mime_type: mimeType,
      system_prompt: options?.system_prompt ?? null,
      chat_model: this.chat_model,
      max_tokens: options?.max_tokens ?? null
    });
    const data = await this.postJson(this.summary_endpoint, payload);
    return [this.backend.parse_summary_response(data), data];
  }

  async embed(inputs: string[]): Promise<[number[][], Record<string, unknown>]> {
    const payload = this.embedding_backend.build_embedding_payload({ inputs, embed_model: this.embed_model });
    const data = await this.postJson(this.embedding_endpoint, payload);
    return [this.embedding_backend.parse_embedding_response(data), data];
  }

  async transcribe(
    audio_path: string,
    options?: { prompt?: string | null; language?: string | null; response_format?: string }
  ): Promise<[string, Record<string, unknown> | null]> {
    const form = new FormData();
    const audioData = await readFile(audio_path);
    const filename = path.basename(audio_path);
    form.append("file", new Blob([audioData]), filename);
    form.append("model", "gpt-4o-mini-transcribe");
    if (options?.prompt) {
      form.append("prompt", options.prompt);
    }
    if (options?.language) {
      form.append("language", options.language);
    }
    const responseFormat = options?.response_format ?? "text";
    form.append("response_format", responseFormat);

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), this.timeout);
    try {
      const response = await fetch(`${this.base_url}${"/audio/transcriptions"}`, {
        method: "POST",
        headers: this.headers(false),
        body: form,
        signal: controller.signal
      });
      if (!response.ok) {
        const text = await response.text();
        throw new Error(`Transcription failed: ${response.status} ${response.statusText} ${text}`);
      }
      if (responseFormat === "text") {
        const text = await response.text();
        return [text ?? "", null];
      }
      const data = (await response.json()) as Record<string, unknown>;
      const result = typeof (data as any).text === "string" ? (data as any).text : JSON.stringify(data);
      return [result, data];
    } finally {
      clearTimeout(timeoutId);
    }
  }

  private loadBackend(provider: string): LLMBackend {
    const factory = LLM_BACKENDS[provider];
    if (!factory) {
      throw new Error(`Unknown LLM backend '${provider}'`);
    }
    return factory();
  }

  private loadEmbeddingBackend(provider: string): EmbeddingBackend {
    const factory = EMBEDDING_BACKENDS[provider];
    if (!factory) {
      throw new Error(`Unknown embedding backend '${provider}'`);
    }
    return factory();
  }

  private headers(json = true): Record<string, string> {
    const headers: Record<string, string> = {};
    if (this.api_key) {
      headers.Authorization = `Bearer ${this.api_key}`;
    }
    if (json) {
      headers["Content-Type"] = "application/json";
    }
    return headers;
  }

  private async postJson(endpoint: string, payload: Record<string, unknown>): Promise<Record<string, any>> {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), this.timeout);
    try {
      const response = await fetch(`${this.base_url}${endpoint}`, {
        method: "POST",
        headers: this.headers(true),
        body: JSON.stringify(payload),
        signal: controller.signal
      });
      if (!response.ok) {
        const text = await response.text();
        throw new Error(`HTTP LLM error: ${response.status} ${response.statusText} ${text}`);
      }
      return (await response.json()) as Record<string, any>;
    } finally {
      clearTimeout(timeoutId);
    }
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
