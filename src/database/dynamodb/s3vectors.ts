import type { S3VectorsClient } from "@aws-sdk/client-s3vectors";
import {
  CreateIndexCommand,
  GetIndexCommand,
  PutVectorsCommand,
  QueryVectorsCommand,
  DeleteVectorsCommand
} from "@aws-sdk/client-s3vectors";
import type { DocumentType } from "@smithy/types";

export interface S3VectorsConfig {
  client: S3VectorsClient;
  vectorBucketName: string;
  indexPrefix: string;
  dimension: number;
}

/**
 * Build a workspace-partitioned index suffix.
 * When workspaceId is provided: "{workspaceId}_{baseSuffix}"
 * When absent: "_default_{baseSuffix}"
 */
export const buildWorkspaceIndexSuffix = (baseSuffix: string, workspaceId?: string): string => {
  return workspaceId ? `${workspaceId}_${baseSuffix}` : `_default_${baseSuffix}`;
};

/**
 * Build S3 Vectors metadata from scope fields, excluding workspace_id
 * (which is already partitioned by index name).
 */
export const buildVectorMetadata = (
  scopeFields: string[],
  record: Record<string, unknown>
): Record<string, unknown> => {
  const meta: Record<string, unknown> = {};
  for (const f of scopeFields) {
    if (f === "workspace_id") continue;
    const v = record[f];
    if (v != null) meta[f] = v;
  }
  return meta;
};

/**
 * Strip workspace_id from a where clause and build an S3 Vectors filter.
 * workspace_id is handled via index partitioning, not metadata filtering.
 */
export const buildVectorWhere = (where?: Record<string, unknown>): Record<string, unknown> | undefined => {
  if (!where) return undefined;
  const filtered: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(where)) {
    if (k === "workspace_id") continue;
    filtered[k] = v;
  }
  return Object.keys(filtered).length > 0 ? filtered : undefined;
};

/**
 * Extract workspace_id from a record or where clause.
 */
export const extractWorkspaceId = (data?: Record<string, unknown>): string | undefined => {
  if (!data) return undefined;
  const val = data.workspace_id;
  return typeof val === "string" ? val : undefined;
};

const createdIndexes = new Set<string>();

/**
 * Ensure a vector index exists (create if not exists).
 * Caches creation status in-process to avoid repeated API calls.
 */
export const ensureIndex = async (
  config: S3VectorsConfig,
  indexSuffix: string
): Promise<string> => {
  const indexName = `${config.indexPrefix}_${indexSuffix}`;
  if (createdIndexes.has(indexName)) return indexName;

  try {
    await config.client.send(
      new GetIndexCommand({
        vectorBucketName: config.vectorBucketName,
        indexName
      })
    );
    createdIndexes.add(indexName);
    return indexName;
  } catch (err: unknown) {
    const name = (err as { name?: string })?.name;
    if (name !== "NotFoundException") throw err;
  }

  await config.client.send(
    new CreateIndexCommand({
      vectorBucketName: config.vectorBucketName,
      indexName,
      dataType: "float32",
      dimension: config.dimension,
      distanceMetric: "cosine"
    })
  );
  createdIndexes.add(indexName);
  return indexName;
};

/**
 * Put a vector into the S3 Vectors index.
 */
export const putVector = async (
  config: S3VectorsConfig,
  indexSuffix: string,
  key: string,
  embedding: number[],
  metadata?: Record<string, unknown>
): Promise<void> => {
  const indexName = await ensureIndex(config, indexSuffix);
  await config.client.send(
    new PutVectorsCommand({
      vectorBucketName: config.vectorBucketName,
      indexName,
      vectors: [
        {
          key,
          data: { float32: embedding },
          metadata: metadata && Object.keys(metadata).length > 0 ? (metadata as DocumentType) : undefined
        }
      ]
    })
  );
};

/**
 * Delete vectors from the S3 Vectors index.
 */
export const deleteVectors = async (
  config: S3VectorsConfig,
  indexSuffix: string,
  keys: string[]
): Promise<void> => {
  if (!keys.length) return;
  const indexName = `${config.indexPrefix}_${indexSuffix}`;
  if (!createdIndexes.has(indexName)) {
    // Index may not exist yet; skip deletion
    try {
      await config.client.send(
        new GetIndexCommand({
          vectorBucketName: config.vectorBucketName,
          indexName
        })
      );
      createdIndexes.add(indexName);
    } catch {
      return;
    }
  }
  await config.client.send(
    new DeleteVectorsCommand({
      vectorBucketName: config.vectorBucketName,
      indexName,
      keys
    })
  );
};

/**
 * Build an S3 Vectors filter from a where clause.
 * Converts { workspace_id: "ws-1", user_id: "u-1" } to:
 * { "$and": [{ "workspace_id": { "$eq": "ws-1" } }, { "user_id": { "$eq": "u-1" } }] }
 */
export const buildFilter = (where?: Record<string, unknown>): Record<string, unknown> | undefined => {
  if (!where || Object.keys(where).length === 0) return undefined;
  const conditions: Record<string, unknown>[] = [];
  for (const [rawKey, value] of Object.entries(where)) {
    if (value === undefined || value === null) continue;
    const [field, op] = rawKey.split("__", 2);
    if (op === "in") {
      if (Array.isArray(value)) {
        conditions.push({ [field]: { $in: value } });
      } else {
        conditions.push({ [field]: { $eq: value } });
      }
    } else {
      conditions.push({ [field]: { $eq: value } });
    }
  }
  if (conditions.length === 0) return undefined;
  if (conditions.length === 1) return conditions[0];
  return { $and: conditions };
};

/**
 * Query vectors using S3 Vectors native search.
 * Returns [[id, score], ...] where score = 1 - cosine_distance.
 */
export const queryVectors = async (
  config: S3VectorsConfig,
  indexSuffix: string,
  queryVec: number[],
  topK: number,
  where?: Record<string, unknown>
): Promise<Array<[string, number]>> => {
  const indexName = `${config.indexPrefix}_${indexSuffix}`;
  // If index doesn't exist, return empty
  if (!createdIndexes.has(indexName)) {
    try {
      await config.client.send(
        new GetIndexCommand({
          vectorBucketName: config.vectorBucketName,
          indexName
        })
      );
      createdIndexes.add(indexName);
    } catch {
      return [];
    }
  }

  const filter = buildFilter(where);
  const result = await config.client.send(
    new QueryVectorsCommand({
      vectorBucketName: config.vectorBucketName,
      indexName,
      topK,
      queryVector: { float32: queryVec },
      filter: filter as DocumentType | undefined,
      returnDistance: true
    })
  );

  return (result.vectors ?? []).map((v) => [
    v.key!,
    1 - (v.distance ?? 0) // cosine distance → similarity score
  ]);
};

/** Clear the in-process index cache (for testing) */
export const clearIndexCache = (): void => {
  createdIndexes.clear();
};
