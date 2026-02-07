import type { LLMClient } from "./client.js";
import { HTTPLLMClient } from "./http_client.js";

export class LazyLLMClient implements LLMClient {
  private readonly client: HTTPLLMClient;

  constructor(params: {
    base_url: string;
    api_key: string;
    chat_model: string;
    provider: string;
    endpoint_overrides?: Record<string, string>;
    embed_model?: string | null;
    lazyllm_source?: { source?: string | null; llm_source?: string | null };
  }) {
    const preferredProvider =
      (params.lazyllm_source?.llm_source ?? params.lazyllm_source?.source ?? params.provider)?.toLowerCase() ??
      params.provider;
    this.client = new HTTPLLMClient({
      base_url: params.base_url,
      api_key: params.api_key,
      chat_model: params.chat_model,
      provider: preferredProvider,
      endpoint_overrides: params.endpoint_overrides,
      embed_model: params.embed_model
    });
  }

  summarize(text: string, options?: { max_tokens?: number | null; system_prompt?: string | null }): Promise<any> {
    return this.client.summarize(text, options);
  }

  vision(prompt: string, image_path: string, options?: { max_tokens?: number | null; system_prompt?: string | null }): Promise<any> {
    return this.client.vision(prompt, image_path, options);
  }

  embed(inputs: string[]): Promise<any> {
    return this.client.embed(inputs);
  }

  transcribe(audio_path: string, options?: { prompt?: string | null; language?: string | null; response_format?: string }): Promise<any> {
    return this.client.transcribe(audio_path, options);
  }
}
