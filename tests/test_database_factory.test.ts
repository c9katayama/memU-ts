import { describe, it, expect, vi } from "vitest";
import { buildDatabase } from "../src/database/factory.js";

const waitUntilReadyMock = vi.fn();

vi.mock("../src/database/postgres/postgres.js", () => {
  class MockPostgresStore {
    ready = false;

    constructor() {
      // no-op
    }

    async waitUntilReady(): Promise<void> {
      await waitUntilReadyMock();
      this.ready = true;
    }
  }

  return { PostgresStore: MockPostgresStore };
});

describe("buildDatabase", () => {
  it("postgres プロバイダでは waitUntilReady を待ってから返す", async () => {
    waitUntilReadyMock.mockReset();
    waitUntilReadyMock.mockResolvedValueOnce(undefined);

    const db = await buildDatabase(
      {
        metadata_store: {
          provider: "postgres",
          ddl_mode: "create",
          dsn: "postgres://user:pass@localhost:5432/memu"
        },
        vector_index: { provider: "pgvector", dsn: "postgres://user:pass@localhost:5432/memu" }
      },
      {
        fields: ["user_id"],
        parse(input?: Record<string, unknown> | null): Record<string, unknown> {
          return input ? { ...input } : {};
        }
      }
    );

    expect(waitUntilReadyMock).toHaveBeenCalledTimes(1);
    expect((db as any).ready).toBe(true);
  });
});
