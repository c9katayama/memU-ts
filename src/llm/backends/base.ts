export interface LLMBackend {
  name: string;
  summary_endpoint: string;
  build_summary_payload(params: {
    text: string;
    system_prompt?: string | null;
    chat_model: string;
    max_tokens?: number | null;
  }): Record<string, unknown>;
  parse_summary_response(data: Record<string, unknown>): string;
  build_vision_payload(params: {
    prompt: string;
    base64_image: string;
    mime_type: string;
    system_prompt?: string | null;
    chat_model: string;
    max_tokens?: number | null;
  }): Record<string, unknown>;
}
