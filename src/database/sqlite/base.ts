import type { Database } from "better-sqlite3";
import { matchesWhere } from "../inmemory/filter.js";

export interface WhereClauseResult {
  clause: string;
  values: unknown[];
}

export const buildWhereClause = (where?: Record<string, unknown>): WhereClauseResult => {
  if (!where || Object.keys(where).length === 0) {
    return { clause: "", values: [] };
  }
  const conditions: string[] = [];
  const values: unknown[] = [];
  for (const [rawKey, expected] of Object.entries(where)) {
    if (expected === undefined || expected === null) {
      continue;
    }
    const [field, op] = rawKey.split("__", 2);
    if (op === "in") {
      if (typeof expected === "string") {
        conditions.push(`${field} = ?`);
        values.push(expected);
      } else if (Array.isArray(expected)) {
        const placeholders = expected.map(() => "?").join(", ");
        conditions.push(`${field} IN (${placeholders})`);
        values.push(...expected);
      } else {
        continue;
      }
    } else {
      conditions.push(`${field} = ?`);
      values.push(expected);
    }
  }
  if (!conditions.length) {
    return { clause: "", values: [] };
  }
  return { clause: `WHERE ${conditions.join(" AND ")}`, values };
};

export const runQuery = <T>(db: Database, sql: string, values: unknown[] = []): T[] => {
  return db.prepare(sql).all(values) as T[];
};

export const runGet = <T>(db: Database, sql: string, values: unknown[] = []): T | undefined => {
  return db.prepare(sql).get(values) as T | undefined;
};

export const matchesWhereCached = matchesWhere;
