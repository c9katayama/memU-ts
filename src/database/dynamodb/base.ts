import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import {
  ScanCommand,
  GetCommand,
  PutCommand,
  DeleteCommand,
  QueryCommand,
  type NativeAttributeValue
} from "@aws-sdk/lib-dynamodb";
import { matchesWhere } from "../inmemory/filter.js";

export { matchesWhere as matchesWhereCached };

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

/** Delete items matching a where filter (scan + batch delete) */
export const deleteWhere = async (
  client: DynamoDBDocumentClient,
  tableName: string,
  where?: Record<string, unknown>
): Promise<string[]> => {
  const allItems = await scanAll(client, tableName);
  const deletedIds: string[] = [];
  for (const item of allItems) {
    if (!where || matchesWhere(item as Record<string, unknown>, where)) {
      await deleteItemById(client, tableName, item.id as string);
      deletedIds.push(item.id as string);
    }
  }
  return deletedIds;
};

/** Query GSI by partition key */
export const queryByIndex = async (
  client: DynamoDBDocumentClient,
  tableName: string,
  indexName: string,
  keyName: string,
  keyValue: string
): Promise<Record<string, NativeAttributeValue>[]> => {
  const items: Record<string, NativeAttributeValue>[] = [];
  let lastKey: Record<string, NativeAttributeValue> | undefined;
  do {
    const result = await client.send(
      new QueryCommand({
        TableName: tableName,
        IndexName: indexName,
        KeyConditionExpression: `#k = :v`,
        ExpressionAttributeNames: { "#k": keyName },
        ExpressionAttributeValues: { ":v": keyValue },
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
