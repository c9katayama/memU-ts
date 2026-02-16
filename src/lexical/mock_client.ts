import type { ILexicalClient, LexicalHit, LexicalSearchOptions } from "./types.js";

export type MockLexicalBehavior = (query: string, options?: LexicalSearchOptions) => LexicalHit[] | Promise<LexicalHit[]>;

/**
 * In-memory mock lexical client for tests.
 * Use behavior to return query-dependent hits so tests can assert with/without lexical.
 */
export class MockLexicalClient implements ILexicalClient {
  constructor(private readonly behavior: MockLexicalBehavior) {}

  async search(query: string, options?: LexicalSearchOptions): Promise<LexicalHit[]> {
    const result = this.behavior(query, options);
    return Promise.resolve(result);
  }
}

/**
 * Builds a mock that returns fixed extra hits for queries that contain any of the trigger words.
 * Useful for evaluation tests: "with lexical" should see more hits for typo/variant queries.
 */
export function createTriggerMock(triggerToHits: Record<string, LexicalHit[]>): MockLexicalClient {
  return new MockLexicalClient((query: string, options?: LexicalSearchOptions) => {
    const topK = options?.top_k ?? 20;
    const q = query.toLowerCase();
    for (const [trigger, hits] of Object.entries(triggerToHits)) {
      if (q.includes(trigger.toLowerCase())) {
        return hits.slice(0, topK);
      }
    }
    return [];
  });
}
