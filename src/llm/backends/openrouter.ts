import { OpenAILLMBackend } from "./openai.js";

export class OpenRouterLLMBackend extends OpenAILLMBackend {
  name = "openrouter";
  summary_endpoint = "/api/v1/chat/completions";
}
