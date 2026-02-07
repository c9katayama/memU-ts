import { PROMPT as PROFILE_PROMPT, CUSTOM_PROMPT as PROFILE_CUSTOM } from "./profile.js";
import { PROMPT as EVENT_PROMPT, CUSTOM_PROMPT as EVENT_CUSTOM } from "./event.js";
import { PROMPT as KNOWLEDGE_PROMPT, CUSTOM_PROMPT as KNOWLEDGE_CUSTOM } from "./knowledge.js";
import { PROMPT as BEHAVIOR_PROMPT, CUSTOM_PROMPT as BEHAVIOR_CUSTOM } from "./behavior.js";
import { PROMPT as SKILL_PROMPT, CUSTOM_PROMPT as SKILL_CUSTOM } from "./skill.js";

export const DEFAULT_MEMORY_TYPES: string[] = ["profile", "event"];

export const PROMPTS: Record<string, string> = {
  profile: PROFILE_PROMPT.trim(),
  event: EVENT_PROMPT.trim(),
  knowledge: KNOWLEDGE_PROMPT.trim(),
  behavior: BEHAVIOR_PROMPT.trim(),
  skill: SKILL_PROMPT.trim()
};

export const CUSTOM_PROMPTS: Record<string, Record<string, string>> = {
  profile: PROFILE_CUSTOM,
  event: EVENT_CUSTOM,
  knowledge: KNOWLEDGE_CUSTOM,
  behavior: BEHAVIOR_CUSTOM,
  skill: SKILL_CUSTOM
};

export const CUSTOM_TYPE_CUSTOM_PROMPTS: Record<string, string> = {
  category: PROFILE_CUSTOM.category,
  output: PROFILE_CUSTOM.output,
  input: PROFILE_CUSTOM.input
};

export const DEFAULT_MEMORY_CUSTOM_PROMPT_ORDINAL: Record<string, number> = {
  objective: 10,
  workflow: 20,
  rules: 30,
  category: 40,
  output: 50,
  examples: 60,
  input: 90
};
