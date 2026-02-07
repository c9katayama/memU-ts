import { OpenAILLMBackend } from "./openai.js";

export class DoubaoLLMBackend extends OpenAILLMBackend {
  name = "doubao";
  summary_endpoint = "/api/v3/chat/completions";
}
