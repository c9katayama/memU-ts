import type { Database } from "./interfaces.js";
import { InMemoryStore } from "./inmemory/repo.js";
import { SQLiteStore } from "./sqlite/sqlite.js";
import { PostgresStore } from "./postgres/postgres.js";
import type { DatabaseConfig } from "../app/settings.js";
import type { UserModel } from "../app/settings.js";

export const buildDatabase = (config: DatabaseConfig, userModel: UserModel): Database => {
  const scopeFields = userModel.fields ?? [];
  const provider = config.metadata_store.provider;
  if (provider === "inmemory") {
    return new InMemoryStore();
  }
  if (provider === "sqlite") {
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
    return new PostgresStore({
      dsn: config.metadata_store.dsn,
      ddl_mode: config.metadata_store.ddl_mode,
      scopeFields,
      vector_provider: config.vector_index?.provider ?? null
    });
  }
  throw new Error(`Unknown metadata_store provider '${provider}'`);
};
