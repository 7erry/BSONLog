export interface CreateCollectionChange {
  readonly type: "createCollection";
  readonly collectionName: string;
}

export interface CreateIndexChange {
  readonly type: "createIndex";
  readonly collectionName: string;
  readonly keys: Readonly<Record<string, 1 | -1>>;
  readonly options: {
    readonly unique?: boolean;
    readonly name?: string;
  };
}

export type Change = CreateCollectionChange | CreateIndexChange;

export interface ChangeSet {
  readonly id: string;
  readonly author: string;
  readonly changes: readonly Change[];
  readonly file: string;
  readonly comment?: string;
  readonly rollback?: unknown;
}

export interface ExecutionOptions {
  readonly dryRun: boolean;
  readonly changelogPath: string;
  readonly url: string;
  readonly database: string;
}
