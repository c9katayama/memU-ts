import type { Pool } from "pg";
import { matchesWhere } from "../inmemory/filter.js";

export interface WhereClauseResult {
  clause: string;
  values: unknown[];
}

export const buildWhereClause = (where?: Record<string, unknown>, offset = 1): WhereClauseResult => {
  if (!where || Object.keys(where).length === 0) {
    return { clause: "", values: [] };
  }
  const conditions: string[] = [];
  const values: unknown[] = [];
  let index = offset;
  for (const [rawKey, expected] of Object.entries(where)) {
    if (expected === undefined || expected === null) {
      continue;
    }
    const [field, op] = rawKey.split("__", 2);
    if (op === "in") {
      if (typeof expected === "string") {
        conditions.push(`${field} = $${index}`);
        values.push(expected);
        index += 1;
      } else if (Array.isArray(expected)) {
        const placeholders = expected.map(() => `$${index++}`).join(", ");
        conditions.push(`${field} IN (${placeholders})`);
        values.push(...expected);
      } else {
        continue;
      }
    } else {
      conditions.push(`${field} = $${index}`);
      values.push(expected);
      index += 1;
    }
  }
  if (!conditions.length) {
    return { clause: "", values: [] };
  }
  return { clause: `WHERE ${conditions.join(" AND ")}`, values };
};

export const runQuery = async <T>(pool: Pool, sql: string, values: unknown[] = []): Promise<T[]> => {
  const result = await pool.query(sql, values);
  return result.rows as T[];
};

export const runGet = async <T>(pool: Pool, sql: string, values: unknown[] = []): Promise<T | undefined> => {
  const result = await pool.query(sql, values);
  return result.rows[0] as T | undefined;
};

export const matchesWhereCached = matchesWhere;

export const normalizeEmbedding = (embedding: unknown): number[] | null => {
  if (embedding == null) return null;
  if (Array.isArray(embedding)) {
    return embedding.map((v) => Number(v));
  }
  if (typeof embedding === "string") {
    const trimmed = embedding.trim();
    const bracketed =
      (trimmed.startsWith("[") && trimmed.endsWith("]")) || (trimmed.startsWith("{") && trimmed.endsWith("}"));
    if (bracketed) {
      const inner = trimmed.slice(1, -1).trim();
      if (!inner) return [];
      return inner.split(",").map((part) => Number(part.trim()));
    }
  }
  return null;
};

export const prepareEmbedding = (embedding?: number[] | null): string | null => {
  if (!embedding) return null;
  return `[${embedding.map((v) => Number(v)).join(",")}]`;
};
