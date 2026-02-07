export interface LLMClient {
  summarize(text: string, options?: { max_tokens?: number | null; system_prompt?: string | null }): Promise<any> | any;
  vision(
    prompt: string,
    image_path: string,
    options?: { max_tokens?: number | null; system_prompt?: string | null }
  ): Promise<any> | any;
  embed(inputs: string[]): Promise<any> | any;
  transcribe(
    audio_path: string,
    options?: { prompt?: string | null; language?: string | null; response_format?: string }
  ): Promise<any> | any;
}
