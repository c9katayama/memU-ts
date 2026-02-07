export const formatConversationForPreprocess = (rawText: string): string => {
  const stripped = (rawText ?? "").trim();
  if (!stripped) {
    return "";
  }
  const parsed = tryParseJson(stripped);
  if (!parsed) {
    return rawText;
  }
  const messages = extractMessages(parsed);
  if (!messages) {
    return rawText;
  }
  return formatMessages(messages);
};

const tryParseJson = (text: string): unknown | null => {
  if (!text) return null;
  if (!(text.startsWith("[") || text.startsWith("{"))) {
    return null;
  }
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

const extractMessages = (payload: unknown): Array<Record<string, unknown>> | null => {
  if (Array.isArray(payload)) {
    return payload.filter((item) => item && typeof item === "object") as Array<Record<string, unknown>>;
  }
  if (payload && typeof payload === "object") {
    const content = (payload as Record<string, unknown>).content;
    if (Array.isArray(content)) {
      return content.filter((item) => item && typeof item === "object") as Array<Record<string, unknown>>;
    }
  }
  return null;
};

const formatMessages = (messages: Array<Record<string, unknown>>): string => {
  const out: string[] = [];
  messages.forEach((msg, idx) => {
    const role = String(msg.role ?? "user").trim() || "user";
    const content = msg.content;
    const text = extractTextContent(content);
    const createdAt = extractCreatedAt(msg);
    const createdPart = createdAt ? `${createdAt} ` : "";
    out.push(`[${idx}] ${createdPart}[${role}]: ${text}`);
  });
  return out.join("\n");
};

const extractTextContent = (content: unknown): string => {
  if (content && typeof content === "object" && !Array.isArray(content)) {
    const text = (content as Record<string, unknown>).text;
    return normalizeLine(text);
  }
  if (typeof content === "string") {
    return normalizeLine(content);
  }
  return normalizeLine(content ?? "");
};

const normalizeLine = (value: unknown): string => {
  const text = value == null ? "" : String(value);
  return text.split(/\r?\n/).join(" ").trim();
};

const extractCreatedAt = (msg: Record<string, unknown>): string | null => {
  const raw = msg.created_at;
  if (raw == null) {
    return null;
  }
  const s = String(raw).trim();
  return s || null;
};
