import type { LLMBackend } from "./base.js";

export class OpenAILLMBackend implements LLMBackend {
  name = "openai";
  summary_endpoint = "/chat/completions";

  build_summary_payload(params: {
    text: string;
    system_prompt?: string | null;
    chat_model: string;
    max_tokens?: number | null;
  }): Record<string, unknown> {
    const prompt = params.system_prompt ?? "Summarize the text in one short paragraph.";
    return {
      model: params.chat_model,
      messages: [
        { role: "system", content: prompt },
        { role: "user", content: params.text }
      ],
      temperature: 0.2,
      max_tokens: params.max_tokens ?? undefined
    };
  }

  parse_summary_response(data: Record<string, any>): string {
    return String(data.choices?.[0]?.message?.content ?? "");
  }

  build_vision_payload(params: {
    prompt: string;
    base64_image: string;
    mime_type: string;
    system_prompt?: string | null;
    chat_model: string;
    max_tokens?: number | null;
  }): Record<string, unknown> {
    const messages: Array<Record<string, unknown>> = [];
    if (params.system_prompt) {
      messages.push({ role: "system", content: params.system_prompt });
    }
    messages.push({
      role: "user",
      content: [
        { type: "text", text: params.prompt },
        {
          type: "image_url",
          image_url: {
            url: `data:${params.mime_type};base64,${params.base64_image}`
          }
        }
      ]
    });
    return {
      model: params.chat_model,
      messages,
      temperature: 0.2,
      max_tokens: params.max_tokens ?? undefined
    };
  }
}
