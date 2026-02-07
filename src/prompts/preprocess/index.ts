import { PROMPT as AUDIO_PROMPT } from "./audio.js";
import { PROMPT as CONVERSATION_PROMPT } from "./conversation.js";
import { PROMPT as DOCUMENT_PROMPT } from "./document.js";
import { PROMPT as IMAGE_PROMPT } from "./image.js";
import { PROMPT as VIDEO_PROMPT } from "./video.js";

export const PROMPTS: Record<string, string> = {
  conversation: CONVERSATION_PROMPT.trim(),
  video: VIDEO_PROMPT.trim(),
  image: IMAGE_PROMPT.trim(),
  document: DOCUMENT_PROMPT.trim(),
  audio: AUDIO_PROMPT.trim()
};
