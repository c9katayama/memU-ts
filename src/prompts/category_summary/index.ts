import { PROMPT, CUSTOM_PROMPT } from "./category.js";

export const DEFAULT_CATEGORY_SUMMARY_PROMPT_ORDINAL: Record<string, number> = {
  objective: 10,
  workflow: 20,
  rules: 30,
  output: 40,
  examples: 50,
  input: 90
};

export { PROMPT, CUSTOM_PROMPT };
