import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import {
  ScanCommand,
  GetCommand,
  PutCommand,
  DeleteCommand,
  QueryCommand,
  BatchGetCommand,
  type NativeAttributeValue
} from "@aws-sdk/lib-dynamodb";

/** Parse extra JSON */
export const parseExtra = (value: unknown): Record<string, unknown> => {
  if (!value) return {};
  if (typeof value === "string") {
    try {
      return JSON.parse(value) as Record<string, unknown>;
    } catch {
      return {};
    }
  }
  if (typeof value === "object") return value as Record<string, unknown>;
  return {};
};

/**
 * Scan all items from a DynamoDB table, handling pagination.
 */
export const scanAll = async (
  client: DynamoDBDocumentClient,
  tableName: string
): Promise<Record<string, NativeAttributeValue>[]> => {
  const items: Record<string, NativeAttributeValue>[] = [];
  let lastKey: Record<string, NativeAttributeValue> | undefined;
  do {
    const result = await client.send(
      new ScanCommand({
        TableName: tableName,
        ExclusiveStartKey: lastKey
      })
    );
    if (result.Items) {
      items.push(...result.Items);
    }
    lastKey = result.LastEvaluatedKey;
  } while (lastKey);
  return items;
};

/** Get a single item by primary key (id) */
export const getItemById = async (
  client: DynamoDBDocumentClient,
  tableName: string,
  id: string
): Promise<Record<string, NativeAttributeValue> | null> => {
  const result = await client.send(
    new GetCommand({
      TableName: tableName,
      Key: { id }
    })
  );
  return (result.Item as Record<string, NativeAttributeValue>) ?? null;
};

/**
 * Batch-get items by a list of ids. Handles chunking into 100-item batches
 * and retries for UnprocessedKeys.
 */
export const batchGetItems = async (
  client: DynamoDBDocumentClient,
  tableName: string,
  ids: string[]
): Promise<Record<string, NativeAttributeValue>[]> => {
  if (ids.length === 0) return [];
  const results: Record<string, NativeAttributeValue>[] = [];
  // DynamoDB BatchGetItem max is 100 keys per request
  const BATCH_SIZE = 100;
  for (let i = 0; i < ids.length; i += BATCH_SIZE) {
    const chunk = ids.slice(i, i + BATCH_SIZE);
    let requestItems: Record<string, { Keys: Record<string, NativeAttributeValue>[] }> = {
      [tableName]: {
        Keys: chunk.map((id) => ({ id }))
      }
    };
    while (Object.keys(requestItems).length > 0) {
      const response = await client.send(
        new BatchGetCommand({ RequestItems: requestItems })
      );
      if (response.Responses?.[tableName]) {
        results.push(...response.Responses[tableName]);
      }
      // Handle unprocessed keys (throttling)
      if (response.UnprocessedKeys && Object.keys(response.UnprocessedKeys).length > 0) {
        requestItems = response.UnprocessedKeys as typeof requestItems;
      } else {
        break;
      }
    }
  }
  return results;
};

/** Put a single item */
export const putItem = async (
  client: DynamoDBDocumentClient,
  tableName: string,
  item: Record<string, NativeAttributeValue>
): Promise<void> => {
  await client.send(
    new PutCommand({
      TableName: tableName,
      Item: item
    })
  );
};

/** Delete a single item by id */
export const deleteItemById = async (
  client: DynamoDBDocumentClient,
  tableName: string,
  id: string
): Promise<void> => {
  await client.send(
    new DeleteCommand({
      TableName: tableName,
      Key: { id }
    })
  );
};

/**
 * Build FilterExpression, ExpressionAttributeNames, and ExpressionAttributeValues
 * from a where clause, excluding specified keys (e.g. the GSI partition key).
 */
export const buildFilterExpression = (
  where: Record<string, unknown>,
  excludeKeys: string[] = []
): {
  filterExpression: string | undefined;
  expressionAttributeNames: Record<string, string>;
  expressionAttributeValues: Record<string, unknown>;
} => {
  const names: Record<string, string> = {};
  const values: Record<string, unknown> = {};
  const conditions: string[] = [];
  let idx = 0;

  for (const [rawKey, value] of Object.entries(where)) {
    if (value === undefined || value === null) continue;
    const [field, op] = rawKey.split("__", 2);
    if (excludeKeys.includes(field)) continue;

    const nameAlias = `#f${idx}`;
    const valueAlias = `:f${idx}`;
    names[nameAlias] = field;

    if (op === "in" && Array.isArray(value)) {
      const inAliases: string[] = [];
      for (let j = 0; j < value.length; j++) {
        const alias = `${valueAlias}_${j}`;
        values[alias] = value[j];
        inAliases.push(alias);
      }
      conditions.push(`${nameAlias} IN (${inAliases.join(", ")})`);
    } else {
      values[valueAlias] = op === "in" ? value : value;
      conditions.push(`${nameAlias} = ${valueAlias}`);
    }
    idx++;
  }

  return {
    filterExpression: conditions.length > 0 ? conditions.join(" AND ") : undefined,
    expressionAttributeNames: names,
    expressionAttributeValues: values
  };
};

/**
 * Query a GSI with partition key and optional FilterExpression built from
 * remaining where-clause fields. Handles pagination.
 */
export const queryByGSI = async (
  client: DynamoDBDocumentClient,
  tableName: string,
  indexName: string,
  partitionKey: string,
  partitionValue: string,
  where?: Record<string, unknown>
): Promise<Record<string, NativeAttributeValue>[]> => {
  const items: Record<string, NativeAttributeValue>[] = [];

  // Build filter for non-partition-key fields
  const filter = where
    ? buildFilterExpression(where, [partitionKey])
    : { filterExpression: undefined, expressionAttributeNames: {}, expressionAttributeValues: {} };

  const keyConditionExpression = "#pk = :pkval";
  const expressionAttributeNames: Record<string, string> = {
    "#pk": partitionKey,
    ...filter.expressionAttributeNames
  };
  const expressionAttributeValues: Record<string, unknown> = {
    ":pkval": partitionValue,
    ...filter.expressionAttributeValues
  };

  let lastKey: Record<string, NativeAttributeValue> | undefined;
  do {
    const params: Record<string, unknown> = {
      TableName: tableName,
      IndexName: indexName,
      KeyConditionExpression: keyConditionExpression,
      ExpressionAttributeNames: expressionAttributeNames,
      ExpressionAttributeValues: expressionAttributeValues,
      ExclusiveStartKey: lastKey
    };
    if (filter.filterExpression) {
      params.FilterExpression = filter.filterExpression;
    }
    const result = await client.send(new QueryCommand(params as any));
    if (result.Items) {
      items.push(...result.Items);
    }
    lastKey = result.LastEvaluatedKey;
  } while (lastKey);
  return items;
};

/**
 * Delete all items matching a GSI query. Uses queryByGSI to find items,
 * then deletes each by primary key.
 * Returns the deleted item ids.
 */
export const deleteByGSI = async (
  client: DynamoDBDocumentClient,
  tableName: string,
  indexName: string,
  partitionKey: string,
  partitionValue: string,
  where?: Record<string, unknown>
): Promise<string[]> => {
  const matchingItems = await queryByGSI(client, tableName, indexName, partitionKey, partitionValue, where);
  const deletedIds: string[] = [];
  for (const item of matchingItems) {
    await deleteItemById(client, tableName, item.id as string);
    deletedIds.push(item.id as string);
  }
  return deletedIds;
};

/**
 * Delete items matching a where filter.
 * Uses GSI query when workspace_id is present, otherwise falls back to scan.
 */
export const deleteWhere = async (
  client: DynamoDBDocumentClient,
  tableName: string,
  where?: Record<string, unknown>
): Promise<string[]> => {
  let matchingItems: Record<string, NativeAttributeValue>[];

  const wsId = typeof where?.workspace_id === "string" ? where.workspace_id : undefined;
  if (wsId) {
    const { workspace_id, ...rest } = where!;
    const additionalFilters = Object.keys(rest).length > 0 ? rest : undefined;
    matchingItems = await queryByGSI(client, tableName, "gsi_workspace_id", "workspace_id", wsId, additionalFilters);
  } else {
    const allItems = await scanAll(client, tableName);
    if (where && Object.keys(where).length > 0) {
      matchingItems = allItems.filter((item) => {
        for (const [k, v] of Object.entries(where)) {
          if (v !== undefined && v !== null && item[k] !== v) return false;
        }
        return true;
      });
    } else {
      matchingItems = allItems;
    }
  }

  const deletedIds: string[] = [];
  for (const item of matchingItems) {
    await deleteItemById(client, tableName, item.id as string);
    deletedIds.push(item.id as string);
  }
  return deletedIds;
};

/** Query GSI by partition key (simple version without filter, kept for backward compat) */
export const queryByIndex = async (
  client: DynamoDBDocumentClient,
  tableName: string,
  indexName: string,
  keyName: string,
  keyValue: string
): Promise<Record<string, NativeAttributeValue>[]> => {
  return queryByGSI(client, tableName, indexName, keyName, keyValue);
};

/**
 * Build DynamoDB item from record, excluding embedding fields.
 * Converts scope fields and standard fields to a flat map.
 */
export const buildDynamoItem = (
  fields: Record<string, unknown>,
  scopeFields: string[],
  record: Record<string, unknown>
): Record<string, unknown> => {
  const item: Record<string, unknown> = { ...fields };
  for (const field of scopeFields) {
    const val = record[field];
    if (val != null) item[field] = val;
  }
  // Remove undefined/null values (DynamoDB doesn't accept them)
  for (const [key, value] of Object.entries(item)) {
    if (value === undefined || value === null) {
      delete item[key];
    }
  }
  return item;
};
