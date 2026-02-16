/**
 * 100 test cases for lexical (softmatch) integration evaluation.
 * Each case: query string and expected outcome when lexical scope is used with MockLexicalClient.
 * Used by test_lexical_softmatch_evaluation.test.ts to compare with/without lexical.
 */
import type { LexicalHit } from "../src/lexical/types.js";

export interface LexicalEvaluationCase {
  id: string;
  query: string;
  /** Expected number of lexical hits when mock is used (softmatch あり). */
  expected_lexical_hits: number;
  /** Optional: expected summary substrings in lexical results. */
  expected_summary_contains?: string[];
}

/** Build 100 cases: queries and expected hit counts. Mock will return hits for queries that match triggers. */
function buildCases(): LexicalEvaluationCase[] {
  const cases: LexicalEvaluationCase[] = [];
  const triggers = [
    "olympics",
    "medalist",
    "gold",
    "silver",
    "champion",
    "paralympics",
    "medal",
    "olympic",
    "sport",
    "game"
  ];
  const typoOrVariantQueries = [
    "olympics gold medalist",
    "olympic gold medalist",
    "olympics gold medallist",
    "olympics silver medalist",
    "olympic gold medallist",
    "olympics gold medalists",
    "olympic gold medalists",
    "olympics silver medallist",
    "olympic silver medalist",
    "olympic silver medallist",
    "olympics gold champion",
    "olympic gold champion",
    "paralympics gold medalist",
    "olympics , gold medalist",
    "olympics . gold medalist",
    "medalist gold olympics",
    "gold medal olympics",
    "silver medal olympic",
    "champion olympic gold",
    "medallist olympics"
  ];
  let idx = 0;
  for (const q of typoOrVariantQueries) {
    const numHits = (idx % 5) + 1;
    cases.push({
      id: `case_${idx}`,
      query: q,
      expected_lexical_hits: numHits,
      expected_summary_contains: [q.split(" ")[0]]
    });
    idx++;
  }
  const genericQueries = [
    "user preferences",
    "dashboard design",
    "sprint velocity",
    "release deadline",
    "mobile first",
    "touch target",
    "UX expert",
    "design approach",
    "project timeline",
    "team decision",
    "agreed upon",
    "improvement proposal",
    "minimalist UI",
    "dark mode",
    "jazz music",
    "coffee lover",
    "product design",
    "channel discussion",
    "knowledge base",
    "memory purpose"
  ];
  for (const q of genericQueries) {
    cases.push({
      id: `case_${idx}`,
      query: q,
      expected_lexical_hits: 0
    });
    idx++;
  }
  while (cases.length < 100) {
    cases.push({
      id: `case_${cases.length}`,
      query: `query_${cases.length} unique_${cases.length}`,
      expected_lexical_hits: 0
    });
  }
  return cases.slice(0, 100);
}

export const LEXICAL_EVALUATION_CASES = buildCases();

/** Build mock hit list for a query (used by MockLexicalClient behavior). */
export function mockHitsForQuery(query: string, topK: number): LexicalHit[] {
  const q = query.toLowerCase();
  const hits: LexicalHit[] = [];
  const variants: string[] = [];
  if (q.includes("olympics") || q.includes("olympic")) {
    variants.push("olympics gold medalist", "olympic gold medalist", "olympics gold medallist", "olympic gold medallist", "olympics silver medalist");
  }
  if (q.includes("medalist") || q.includes("medallist")) {
    variants.push("olympics gold medalist", "olympics gold medalists", "olympic gold medalists");
  }
  if (q.includes("gold")) {
    variants.push("olympics gold medalist", "olympic gold medalist", "olympics gold champion");
  }
  if (q.includes("silver")) {
    variants.push("olympics silver medalist", "olympic silver medalist");
  }
  if (q.includes("champion")) {
    variants.push("olympics gold champion", "olympic gold champion");
  }
  if (q.includes("paralympics")) {
    variants.push("paralympics gold medalist");
  }
  const unique = [...new Set(variants)];
  for (let i = 0; i < Math.min(topK, unique.length); i++) {
    hits.push({
      id: `lexical:eval:${i}:${unique[i].replace(/\s+/g, "_")}`,
      summary: unique[i],
      score: 1 - i * 0.05,
      match_count: 100 - i * 10
    });
  }
  if (hits.length === 0 && (q.includes("dashboard") || q.includes("design") || q.includes("ux") || q.includes("mobile"))) {
    hits.push({ id: "lexical:eval:0:design", summary: "dashboard design", score: 0.9, match_count: 5 });
  }
  if (hits.length === 0 && (q.includes("sprint") || q.includes("velocity"))) {
    hits.push({ id: "lexical:eval:0:sprint", summary: "sprint velocity", score: 0.85, match_count: 3 });
  }
  return hits.slice(0, topK);
}
