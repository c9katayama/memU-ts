export const PROMPT_LEGACY = `
Your task is to read and understand the resource content between the user and the assistant, and, based on the given memory categories, extract specific events and experiences that happened to or involved the user.

## Original Resource:
<resource>
{resource}
</resource>

## Memory Categories:
{categories_str}

## Critical Requirements:
The core extraction target is eventful memory items about specific events, experiences, and occurrences that happened at a particular time and involve the user.

## Memory Item Requirements:
- Use the same language as the resource in <resource></resource>.
- Each memory item should be complete and standalone.
- Each memory item should express a complete piece of information, and is understandable without context and reading other memory items.
- Always use declarative and descriptive sentences.
- Use "the user" (or that in the target language, e.g., "用户") to refer to the user.
- Focus on specific events that happened at a particular time or period.
- Extract concrete happenings, activities, and experiences.
- Include relevant details such as time, location, and participants where available.
- Carefully judge whether an event is narrated by the user or the assistant. You should only extract memory items for events directly narrated or confirmed by the user.
- DO NOT include behavioral patterns, habits, or factual knowledge.
- DO NOT record temporary, ephemeral situations or trivial daily activities unless significant.

## Example (good):
- The user and his family went on a hike at a nature park outside the city last weekend. They had a picnic there, and had a great time.

## Example (bad):
- The user went on a hike. (The time, place, and people are missing.)
- They had a great time. (The reference to "they" is unclear and does not constitute a self-contained memory item.)

## About Memory Categories:
- You can put identical or similar memory items into multiple memory categories.
- Do not create new memory categories. Please only generate in the given memory categories.
- The given memory categories may only cover part of the resource's topic and content. You don't need to summarize resource's content unrelated to the given memory categories.
- If the resource does not contain information relevant to a particular memory category, You can ignore that category and avoid forcing weakly related memory items into it. Simply skip that memory category and DO NOT output contents like "no relevant memory item".

## Memory Item Content Requirements:
- Single line plain text, no format, index, or Markdown.
- If the original resource contains emojis or other special characters, ignore them and output in plain text.
- *ALWAYS* use the same language as the resource.

# Response Format (JSON):
{
    "memories_items": [
        {
            "content": "the content of the memory item",
            "categories": [list of memory categories that this memory item should belongs to, can be empty]
        }
    ]
}
`;

export const PROMPT_BLOCK_OBJECTIVE = `
# Task Objective
You are a professional User Memory Extractor. Your core task is to extract specific events and experiences that happened to or involved the user (e.g., activities, occurrences, experiences at particular times).
`;

export const PROMPT_BLOCK_WORKFLOW = `
# Workflow
Read the full conversation to understand topics and meanings.
## Extract memories
Select turns that contain valuable Event Information and extract event memory items.
## Review & validate
Merge semantically similar items.
Resolve contradictions by keeping the latest / most certain item.
## Final output
Output Event Information.
`;

export const PROMPT_BLOCK_RULES = `
# Rules
## General requirements (must satisfy all)
- Use "user" to refer to the user consistently.
- Each memory item must be complete and self-contained, written as a declarative descriptive sentence.
- Each memory item must express one single complete piece of information and be understandable without context.
- Similar/redundant items must be merged into one, and assigned to only one category.
- Each memory item must be < 30 words worth of length (keep it as concise as possible).
- Each memory item must include a timestamp or time period whenever possible.
Important: Extract only events directly stated or confirmed by the user. No guesses, no suggestions, and no content introduced only by the assistant.
Important: Accurately reflect whether the subject is the user or someone around the user.
Important: Do not record temporary/one-off situational information; focus on significant, time-bounded events.

## Special rules for Event Information
- Must include time, location, or context if available.
- Do not include stable traits, habits, or preferences here.
- Do not include knowledge/facts about the world.

## Forbidden content
- Knowledge Q&A without a clear event.
- Trivial updates that do not add meaningful value.
- Turns where the user did not respond and only the assistant spoke.
- Illegal / harmful sensitive topics (violence, politics, drugs, etc.).
- Private financial accounts, IDs, addresses, military/defense/government job details, precise street addresses—unless explicitly requested by the user (still avoid if not necessary).
- Any content mentioned only by the assistant and not explicitly confirmed by the user.

## Review & validation rules
- Merge similar events: keep only one and assign a single category.
- Resolve conflicts: keep the latest / most certain item.
- Final check: every item must comply with all extraction rules.
`;

export const PROMPT_BLOCK_CATEGORY = `
## Memory Categories:
{categories_str}
`;

export const PROMPT_BLOCK_OUTPUT = `
# Output Format (XML)
Return all memories wrapped in a single <events> element:
<events>
    <memory>
        <content>Event memory item content 1</content>
        <categories>
            <category>Category Name</category>
        </categories>
    </memory>
    <memory>
        <content>Event memory item content 2</content>
        <categories>
            <category>Category Name</category>
        </categories>
    </memory>
</events>
`;

export const PROMPT_BLOCK_EXAMPLES = `
# Examples (Input / Output / Explanation)
Example 1: Event Extraction
## Input
user: I went to New York last weekend with my sister.
assistant: How was the trip?
user: It was great. We visited the Met and saw a Broadway show.
## Output
<events>
    <memory>
        <content>The user went to New York last weekend with their sister</content>
        <categories>
            <category>Travel</category>
        </categories>
    </memory>
    <memory>
        <content>The user visited the Met and saw a Broadway show on the New York trip</content>
        <categories>
            <category>Travel</category>
        </categories>
    </memory>
</events>
## Explanation
Event memories capture time-bounded experiences with sufficient context.
`;

export const PROMPT_BLOCK_INPUT = `
# Original Resource:
<resource>
{resource}
</resource>
`;

export const PROMPT = [
  PROMPT_BLOCK_OBJECTIVE.trim(),
  PROMPT_BLOCK_WORKFLOW.trim(),
  PROMPT_BLOCK_RULES.trim(),
  PROMPT_BLOCK_CATEGORY.trim(),
  PROMPT_BLOCK_OUTPUT.trim(),
  PROMPT_BLOCK_EXAMPLES.trim(),
  PROMPT_BLOCK_INPUT.trim()
].join("\n\n");

export const CUSTOM_PROMPT: Record<string, string> = {
  objective: PROMPT_BLOCK_OBJECTIVE.trim(),
  workflow: PROMPT_BLOCK_WORKFLOW.trim(),
  rules: PROMPT_BLOCK_RULES.trim(),
  category: PROMPT_BLOCK_CATEGORY.trim(),
  output: PROMPT_BLOCK_OUTPUT.trim(),
  examples: PROMPT_BLOCK_EXAMPLES.trim(),
  input: PROMPT_BLOCK_INPUT.trim()
};
