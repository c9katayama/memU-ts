import type { ILexicalClient, LexicalHit, LexicalSearchOptions } from "./types.js";

/**
 * Response shape expected from a softmatcha-compatible lexical search service.
 * Service should expose e.g. GET /search?q=...&top_k=...
 */
export interface LexicalServiceResponse {
  items?: Array<{
    string?: string;
    score?: number;
    count?: number;
  }>;
}

function slug(str: string): string {
  return str.replace(/\s+/g, "_").replace(/[^\w\-]/g, "").slice(0, 64) || "phrase";
}

/**
 * HTTP client for a lexical search microservice (e.g. softmatcha wrapper).
 * Expects JSON response with items[].string, items[].score (0–100), optional items[].count.
 */
export class HttpLexicalClient implements ILexicalClient {
  constructor(private readonly baseUrl: string) {
    const u = this.baseUrl.replace(/\/+$/, "");
    this.baseUrl = u || "http://localhost:8765";
  }

  async search(query: string, options?: LexicalSearchOptions): Promise<LexicalHit[]> {
    const topK = options?.top_k ?? 20;
    const params = new URLSearchParams({ q: query, top_k: String(topK) });
    if (options?.index_id) params.set("index_id", options.index_id);
    if (options?.min_similarity != null) params.set("min_similarity", String(options.min_similarity));
    if (options?.max_runtime_sec != null) params.set("max_runtime_sec", String(options.max_runtime_sec));

    const url = `${this.baseUrl}/search?${params.toString()}`;
    const res = await fetch(url, { method: "GET", headers: { Accept: "application/json" } });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`Lexical search failed: ${res.status} ${res.statusText} - ${text.slice(0, 200)}`);
    }
    const data = (await res.json()) as LexicalServiceResponse;
    const raw = data?.items ?? [];
    const indexId = options?.index_id ?? "default";
    return raw.slice(0, topK).map((item, i) => {
      const summary = typeof item.string === "string" ? item.string : String(item?.string ?? "");
      const rawScore = typeof item.score === "number" ? item.score : 0;
      const score = rawScore > 1 ? rawScore / 100 : rawScore;
      const id = `lexical:${indexId}:${i}:${slug(summary)}`;
      return { id, summary, score, match_count: item.count };
    });
  }
}
