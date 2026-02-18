import type { Database } from "./interfaces.js";
import type { DatabaseConfig } from "../app/settings.js";
import type { UserModel } from "../app/settings.js";

/**
 * データベースプロバイダーのファクトリ
 *
 * 動的 import を使い、実際に使うプロバイダーのみロードする。
 * これにより better-sqlite3 や pg などの native モジュールが
 * webpack バンドル環境で不要にロードされる問題を回避する。
 */
export const buildDatabase = async (config: DatabaseConfig, userModel: UserModel): Promise<Database> => {
  const scopeFields = userModel.fields ?? [];
  const provider = config.metadata_store.provider;

  if (provider === "inmemory") {
    const { InMemoryStore } = await import("./inmemory/repo.js");
    return new InMemoryStore();
  }

  if (provider === "sqlite") {
    const { SQLiteStore } = await import("./sqlite/sqlite.js");
    return new SQLiteStore({
      dsn: config.metadata_store.dsn ?? undefined,
      ddl_mode: config.metadata_store.ddl_mode,
      scopeFields
    });
  }

  if (provider === "postgres") {
    if (!config.metadata_store.dsn) {
      throw new Error("Postgres DSN is required");
    }
    const { PostgresStore } = await import("./postgres/postgres.js");
    const store = new PostgresStore({
      dsn: config.metadata_store.dsn,
      ddl_mode: config.metadata_store.ddl_mode,
      scopeFields,
      vector_provider: config.vector_index?.provider ?? null
    });
    await store.waitUntilReady();
    return store;
  }

  if (provider === "dynamodb") {
    const { DynamoDBStore } = await import("./dynamodb/dynamodb.js");
    const vectorIndex = config.vector_index;
    const store = new DynamoDBStore({
      region: config.metadata_store.region ?? undefined,
      endpoint: config.metadata_store.endpoint ?? undefined,
      tablePrefix: config.metadata_store.table_prefix ?? undefined,
      ddl_mode: config.metadata_store.ddl_mode,
      scopeFields,
      vectorBucketName: vectorIndex?.vector_bucket_name ?? null,
      vectorIndexPrefix: vectorIndex?.index_prefix ?? null,
      vectorDimension: vectorIndex?.dimension ?? undefined,
      vectorRegion: vectorIndex?.region ?? undefined
    });
    await store.waitUntilReady();
    return store;
  }

  throw new Error(`Unknown metadata_store provider '${provider}'`);
};
