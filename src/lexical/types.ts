/**
 * Lexical (soft pattern) search integration types.
 * Used to integrate external lexical search services (e.g. softmatcha) with retrieveMulti.
 */

export interface LexicalHit {
  id: string;
  summary: string;
  score: number;
  /** Optional: number of corpus matches (e.g. softmatcha #Match) */
  match_count?: number;
}

export interface LexicalSearchOptions {
  top_k?: number;
  index_id?: string;
  min_similarity?: number;
  max_runtime_sec?: number;
}

export interface ILexicalClient {
  /**
   * Search for phrase variants / soft matches.
   * Returns items compatible with memU-ts merge (id, summary, score).
   */
  search(query: string, options?: LexicalSearchOptions): Promise<LexicalHit[]>;
}

/** Per-scope config when using lexical backend in retrieveMulti. */
export interface LexicalBackendScopeConfig {
  /** Base URL of the lexical search service (e.g. http://localhost:8765). */
  base_url: string;
  /** Optional index identifier passed to the service. */
  index_id?: string;
  /** Max number of lexical hits to return (default 20). */
  top_k?: number;
  min_similarity?: number;
  max_runtime_sec?: number;
}
