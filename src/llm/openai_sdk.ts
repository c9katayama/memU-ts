import { HTTPLLMClient } from "./http_client.js";

export class OpenAISDKClient extends HTTPLLMClient {
  constructor(params: { base_url: string; api_key: string; chat_model: string; embed_model: string; embed_batch_size?: number }) {
    super({
      base_url: params.base_url,
      api_key: params.api_key,
      chat_model: params.chat_model,
      provider: "openai",
      embed_model: params.embed_model
    });
  }
}
