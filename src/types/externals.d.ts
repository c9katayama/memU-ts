declare module "better-sqlite3" {
  export type Database = any;
  const Database: any;
  export default Database;
}

declare module "pg" {
  export class Pool {
    constructor(...args: any[]);
    query: (...args: any[]) => Promise<any>;
    end: (...args: any[]) => Promise<any>;
  }
}

declare module "@langchain/core/tools" {
  export const StructuredTool: any;
}
