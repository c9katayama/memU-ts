
import { describe, it, expect } from "vitest";
import { MemoryService, MultiAgentUserModel, MockLexicalClient } from "../src/index.js";

describe("Softmatch2 Expanded Tests", () => {
    const mockClient = new MockLexicalClient((query: string, options?: { top_k?: number }) => {
        // Return a fixed set of results for testing
        const hits = [];
        const count = options?.top_k ?? 20;
        // Generate up to 20 potential hits
        for (let i = 0; i < 20; i++) {
            hits.push({
                id: `lexical:mock:${i}:hit-${i}`,
                summary: `Hit ${i} for ${query}`,
                score: 1.0 - (i * 0.05), // Descending score: 1.0, 0.95, 0.9, ...
                match_count: 10 - Math.floor(i / 2)
            });
        }
        return hits.slice(0, count);
    });

    const createService = (lexicalClient: any) => {
        return new MemoryService({
            llm_profiles: { default: { api_key: "sk-dummy" } },
            database_config: { metadata_store: { provider: "inmemory", ddl_mode: "create" } },
            user_config: { model: MultiAgentUserModel },
            retrieve_config: {
                method: "rag",
                route_intention: false,
                sufficiency_check: false,
                category: { enabled: false, top_k: 0 },
                item: { enabled: true, top_k: 20 },
                resource: { enabled: false, top_k: 0 }
            },
            lexical_client: lexicalClient
        });
    };

    it("Test Case 1: Score Weighting - applies weight to lexical results", async () => {
        const service = createService(mockClient);
        const weight = 0.5;

        const result = await service.retrieveMulti({
            queries: [{ role: "user", content: { text: "test query" } }],
            scopes: [
                {
                    label: "lexical_weighted",
                    where: { workspace_id: "ws-test" },
                    weight: weight,
                    lexical_backend: { base_url: "http://mock", top_k: 5 }
                }
            ],
            top_k: 10
        });

        expect(result.items.length).toBeGreaterThan(0);
        const firstItem = result.items[0] as any;
        // Original score 1.0 * weight 0.5 = 0.5
        expect(firstItem.score).toBe(0.5);

        // Check second item: 0.95 * 0.5 = 0.475
        const secondItem = result.items[1] as any;
        expect(secondItem.score).toBeCloseTo(0.475);

        await service.close();
    });

    it("Test Case 2: Top K Limiting - retrieves only requested number of items", async () => {
        const service = createService(mockClient);
        const requestedTopK = 5;

        const result = await service.retrieveMulti({
            queries: [{ role: "user", content: { text: "test query" } }],
            scopes: [
                {
                    label: "lexical_limited",
                    where: { workspace_id: "ws-test" },
                    weight: 1.0,
                    lexical_backend: { base_url: "http://mock", top_k: 10 } // Backend asked for 10
                }
            ],
            top_k: requestedTopK // Global limit 5
        });

        expect(result.items.length).toBe(requestedTopK);
        await service.close();
    });

    it("Test Case 3: Empty Response Handling - handles empty lexical results gracefully", async () => {
        const emptyClient = new MockLexicalClient(() => []);
        const service = createService(emptyClient);

        const result = await service.retrieveMulti({
            queries: [{ role: "user", content: { text: "test query" } }],
            scopes: [
                {
                    label: "lexical_empty",
                    where: { workspace_id: "ws-test" },
                    weight: 1.0,
                    lexical_backend: { base_url: "http://mock", top_k: 5 }
                }
            ],
            top_k: 10
        });

        expect(result.items).toEqual([]);
        expect(result.by_scope["lexical_empty"].items).toEqual([]);
        await service.close();
    });

    it("Test Case 4: Malformed Response Handling - handles errors/malformed data", async () => {
        // Mock client that might behave unexpectedly (though MockLexicalClient type enforces return type,
        // we can simulate 'bad' data within the valid type or check how service handles low scores)

        const badDataClient = new MockLexicalClient(() => [
            { id: "bad:1", summary: "Low score", score: 0, match_count: 0 },
            { id: "bad:2", summary: undefined as any, score: -1 as any, match_count: 0 } // forcing bad types if TS allows or just bad values
        ]);
        const service = createService(badDataClient);

        const result = await service.retrieveMulti({
            queries: [{ role: "user", content: { text: "test query" } }],
            scopes: [
                {
                    label: "lexical_bad",
                    where: { workspace_id: "ws-test" },
                    weight: 1.0,
                    lexical_backend: { base_url: "http://mock", top_k: 5 }
                }
            ],
            top_k: 10
        });

        // Should filter or handle items. 
        // Based on mergeRetrieveResults, items with no id are skipped, items with no score get 0.
        // summary undefined might be stringified.

        const items = result.items as any[];
        // bad:1 has score 0.
        expect(items.some(i => i.id === "bad:1" && i.score === 0)).toBe(true);

        // bad:2 has score -1. If logic just takes it, it will be -1.
        // normalize might happen in HttpLexicalClient but here we bypass it by using MockLexicalClient directly 
        // which returns 'LexicalHit[]', so we are testing 'mergeRetrieveResults' robustness mostly.


        await service.close();
    });

    it("Test Case 5: Demonstrate Recall Improvement - finds items missed by vector search", async () => {
        // This test simulates a scenario where Vector search returns NOTHING (or low score),
        // but Lexical search finds a relevant item.

        // 1. Setup Service with a Mock Lexical Client that returns a specific hit
        const lexicalHit = {
            id: "lexical:demo:1",
            summary: "Project Alpha launch date is deferred.",
            score: 0.95,
            match_count: 5
        };

        const mockClient = new MockLexicalClient((query) => {
            if (query.includes("Project Alpha")) {
                return [lexicalHit];
            }
            return [];
        });

        // 2. Setup Service WITHOUT any vector store items (simulating vector miss)
        const service = new MemoryService({
            llm_profiles: { default: { api_key: "sk-dummy" } },
            database_config: { metadata_store: { provider: "inmemory", ddl_mode: "create" } },
            user_config: { model: MultiAgentUserModel },
            retrieve_config: {
                method: "rag",
                route_intention: false,
                sufficiency_check: false,
                // We disable 'item' scope effectively by having empty DB, or we can explicity test retrieval
                // But here we rely on the fact that DB is empty, so Vector search returns []
                // AND we disable it to avoid embedding call (no API key)
                item: { enabled: false, top_k: 0 },
                category: { enabled: false, top_k: 0 },
                resource: { enabled: false, top_k: 0 }
            },
            lexical_client: mockClient
        });

        // 3. Execute RetrieveMulti
        const query = "Status of Project Alpha";
        const result = await service.retrieveMulti({
            queries: [{ role: "user", content: { text: query } }],
            scopes: [
                {
                    label: "rag",
                    where: { workspace_id: "ws-demo" },
                    weight: 1.0,
                    // no lexical_backend here, this relies on internal vector search which will be empty
                },
                {
                    label: "softmatch",
                    where: { workspace_id: "ws-demo" },
                    weight: 1.0,
                    lexical_backend: { base_url: "http://mock", top_k: 5 }
                }
            ],
            top_k: 10
        });

        // 4. Verify that "Project Alpha" is found ONLY because of softmatch
        const softmatchHits = result.by_scope["softmatch"].items as any[];
        // "rag" scope has NO lexical backend, so it relies on vector search (which is empty)
        const ragHits = result.by_scope["rag"].items as any[];

        expect(ragHits.length).toBe(0); // Vector search (empty DB) missed it (or returned nothing)
        expect(softmatchHits.length).toBe(1); // Softmatch found it
        expect(softmatchHits[0].id).toContain("lexical:demo:1");
        expect(softmatchHits[0].summary).toBe("Project Alpha launch date is deferred.");

        // And it is present in the merged result
        expect(result.items).toHaveLength(1);
        expect(result.items[0].summary).toBe("Project Alpha launch date is deferred.");

        await service.close();
    });

});
