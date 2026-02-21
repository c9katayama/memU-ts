import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  CreateTableCommand,
  DescribeTableCommand,
  type DynamoDBClient as DynamoDBClientType
} from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { S3VectorsClient } from "@aws-sdk/client-s3vectors";
import { CreateVectorBucketCommand, GetVectorBucketCommand } from "@aws-sdk/client-s3vectors";
import type { Database as DatabaseInterface } from "../interfaces.js";
import type { Resource, MemoryItem, MemoryCategory, CategoryItem } from "../models.js";
import { DynamoDBResourceRepository } from "./repositories/resource_repo.js";
import { DynamoDBMemoryItemRepository } from "./repositories/memory_item_repo.js";
import { DynamoDBMemoryCategoryRepository } from "./repositories/memory_category_repo.js";
import { DynamoDBCategoryItemRepository } from "./repositories/category_item_repo.js";
import type { S3VectorsConfig } from "./s3vectors.js";

export interface DynamoDBStoreConfig {
  region?: string;
  endpoint?: string; // for DynamoDB Local
  tablePrefix?: string;
  ddl_mode?: "create" | "validate";
  scopeFields: string[];
  // S3 Vectors config
  vectorBucketName?: string | null;

  vectorDimension?: number;
  vectorRegion?: string;
}

const TABLE_NAMES = ["resources", "memory_items", "memory_categories", "category_items"] as const;

export class DynamoDBStore implements DatabaseInterface {
  /** Interface compliance — always empty for DynamoDB (queries go direct) */
  resources: Record<string, Resource> = {};
  items: Record<string, MemoryItem> = {};
  categories: Record<string, MemoryCategory> = {};
  relations: CategoryItem[] = [];

  resource_repo: DatabaseInterface["resource_repo"];
  memory_category_repo: DatabaseInterface["memory_category_repo"];
  memory_item_repo: DatabaseInterface["memory_item_repo"];
  category_item_repo: DatabaseInterface["category_item_repo"];

  private readonly ddbClient: DynamoDBClientType;
  private readonly docClient: DynamoDBDocumentClient;
  private readonly s3vClient: S3VectorsClient | null;
  private readonly readyPromise: Promise<void>;

  constructor(config: DynamoDBStoreConfig) {
    const prefix = config.tablePrefix ?? "memu";
    const region = config.region ?? process.env.AWS_REGION ?? "us-east-1";

    const ddbOpts: Record<string, unknown> = { region };
    if (config.endpoint) {
      ddbOpts.endpoint = config.endpoint;
    }
    this.ddbClient = new DynamoDBClient(ddbOpts as any);
    this.docClient = DynamoDBDocumentClient.from(this.ddbClient, {
      marshallOptions: { removeUndefinedValues: true }
    });

    // S3 Vectors client
    let vectorsConfig: S3VectorsConfig | null = null;
    if (config.vectorBucketName) {
      const vectorRegion = config.vectorRegion ?? region;
      this.s3vClient = new S3VectorsClient({ region: vectorRegion });
      vectorsConfig = {
        client: this.s3vClient,
        vectorBucketName: config.vectorBucketName,
        dimension: config.vectorDimension ?? 1536
      };
    } else {
      this.s3vClient = null;
    }

    const tableNames = {
      resources: `${prefix}_resources`,
      memory_items: `${prefix}_memory_items`,
      memory_categories: `${prefix}_memory_categories`,
      category_items: `${prefix}_category_items`
    };

    this.resource_repo = new DynamoDBResourceRepository(
      this.docClient, tableNames.resources, config.scopeFields, vectorsConfig
    );
    this.memory_item_repo = new DynamoDBMemoryItemRepository(
      this.docClient, tableNames.memory_items, config.scopeFields, vectorsConfig
    );
    this.memory_category_repo = new DynamoDBMemoryCategoryRepository(
      this.docClient, tableNames.memory_categories, config.scopeFields, vectorsConfig
    );
    this.category_item_repo = new DynamoDBCategoryItemRepository(
      this.docClient, tableNames.category_items, config.scopeFields
    );

    this.readyPromise = this.initialize(config, tableNames, vectorsConfig);
  }

  private async initialize(
    config: DynamoDBStoreConfig,
    tableNames: Record<string, string>,
    vectorsConfig: S3VectorsConfig | null
  ): Promise<void> {
    const ddlMode = config.ddl_mode ?? "create";

    if (ddlMode === "create") {
      await this.ensureTables(tableNames);
      if (vectorsConfig) {
        await this.ensureVectorBucket(vectorsConfig.vectorBucketName);
      }
    } else {
      await this.validateTables(tableNames);
    }

    // No loadExisting() calls — Plan B queries DynamoDB directly
  }

  private async ensureTables(tableNames: Record<string, string>): Promise<void> {
    for (const [key, tableName] of Object.entries(tableNames)) {
      try {
        await this.ddbClient.send(new DescribeTableCommand({ TableName: tableName }));
      } catch (err: unknown) {
        const name = (err as { name?: string })?.name;
        if (name !== "ResourceNotFoundException") throw err;
        await this.createTable(tableName, key);
      }
    }
  }

  private async createTable(tableName: string, tableKey: string): Promise<void> {
    const attributeDefinitions: Array<{ AttributeName: string; AttributeType: string }> = [
      { AttributeName: "id", AttributeType: "S" }
    ];
    const globalSecondaryIndexes: Array<Record<string, unknown>> = [];

    // All tables get gsi_workspace_id for efficient scoped queries
    attributeDefinitions.push({ AttributeName: "workspace_id", AttributeType: "S" });
    globalSecondaryIndexes.push({
      IndexName: "gsi_workspace_id",
      KeySchema: [{ AttributeName: "workspace_id", KeyType: "HASH" }],
      Projection: { ProjectionType: "ALL" }
    });

    // category_items also needs gsi_item_id
    if (tableKey === "category_items") {
      attributeDefinitions.push({ AttributeName: "item_id", AttributeType: "S" });
      globalSecondaryIndexes.push({
        IndexName: "gsi_item_id",
        KeySchema: [{ AttributeName: "item_id", KeyType: "HASH" }],
        Projection: { ProjectionType: "ALL" }
      });
    }

    const params: Record<string, unknown> = {
      TableName: tableName,
      KeySchema: [{ AttributeName: "id", KeyType: "HASH" }],
      AttributeDefinitions: attributeDefinitions,
      BillingMode: "PAY_PER_REQUEST",
      GlobalSecondaryIndexes: globalSecondaryIndexes
    };

    await this.ddbClient.send(new CreateTableCommand(params as any));
    // Wait for table to become active
    await this.waitForTable(tableName);
  }

  private async waitForTable(tableName: string, maxWait = 60000): Promise<void> {
    const start = Date.now();
    while (Date.now() - start < maxWait) {
      const desc = await this.ddbClient.send(new DescribeTableCommand({ TableName: tableName }));
      if (desc.Table?.TableStatus === "ACTIVE") return;
      await new Promise((r) => setTimeout(r, 500));
    }
    throw new Error(`Table ${tableName} did not become ACTIVE within ${maxWait}ms`);
  }

  private async validateTables(tableNames: Record<string, string>): Promise<void> {
    for (const tableName of Object.values(tableNames)) {
      try {
        await this.ddbClient.send(new DescribeTableCommand({ TableName: tableName }));
      } catch {
        throw new Error(`DynamoDB schema validation failed: missing table ${tableName}`);
      }
    }
  }

  private async ensureVectorBucket(bucketName: string): Promise<void> {
    if (!this.s3vClient) return;
    try {
      await this.s3vClient.send(new GetVectorBucketCommand({ vectorBucketName: bucketName }));
    } catch (err: unknown) {
      const name = (err as { name?: string })?.name;
      if (name !== "NotFoundException") throw err;
      await this.s3vClient.send(new CreateVectorBucketCommand({ vectorBucketName: bucketName }));
    }
  }

  async waitUntilReady(): Promise<void> {
    await this.readyPromise;
  }

  async close(): Promise<void> {
    await this.readyPromise.catch(() => undefined);
    this.ddbClient.destroy();
    this.s3vClient?.destroy();
  }
}
