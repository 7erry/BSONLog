export type JsonValue =
  | null
  | boolean
  | number
  | string
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

export type JsonObject = { readonly [key: string]: JsonValue };

export const RUN_COMMANDS = [
  "ping",
  "buildInfo",
  "collStats",
  "dbStats",
  "listCollections",
  "listIndexes",
  "hello",
  "connectionStatus",
] as const;

export type RunCommandName = (typeof RUN_COMMANDS)[number];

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

export interface DropCollectionChange {
  readonly type: "dropCollection";
  readonly collectionName: string;
}

export interface DropIndexChange {
  readonly type: "dropIndex";
  readonly collectionName: string;
  readonly indexName: string;
}

export interface CollectionValidatorChange {
  readonly type: "collectionValidator";
  readonly collectionName: string;
  readonly validator: JsonObject;
  readonly validationLevel?: "off" | "strict" | "moderate";
  readonly validationAction?: "error" | "warn";
}

export interface RenameCollectionChange {
  readonly type: "renameCollection";
  readonly collectionName: string;
  readonly newName: string;
}

export interface RunCommandChange {
  readonly type: "runCommand";
  readonly command: RunCommandName;
  readonly collectionName?: string;
  readonly arguments: JsonObject;
}

export interface InsertChange {
  readonly type: "insert";
  readonly collectionName: string;
  readonly documents: readonly JsonObject[];
}

export const UPDATE_PIPELINE_STAGES = [
  "$set",
  "$unset",
  "$addFields",
  "$project",
  "$replaceRoot",
  "$replaceWith",
] as const;

export type UpdatePipelineStage = (typeof UPDATE_PIPELINE_STAGES)[number];

export interface UpdateChange {
  readonly type: "update";
  readonly collectionName: string;
  readonly filter: JsonObject;
  readonly update: JsonObject;
  readonly many: boolean;
}

export interface UpdatePipelineChange {
  readonly type: "updatePipeline";
  readonly collectionName: string;
  readonly filter: JsonObject;
  readonly pipeline: readonly JsonObject[];
  readonly many: boolean;
}

export interface DeleteChange {
  readonly type: "delete";
  readonly collectionName: string;
  readonly filter: JsonObject;
  readonly many: boolean;
}

export interface NativeChange {
  readonly type: "native";
  readonly executor: "mongosh";
  readonly timeoutMs: number;
  readonly path?: string;
  readonly script?: string;
}

export type Change =
  | CreateCollectionChange
  | CreateIndexChange
  | DropCollectionChange
  | DropIndexChange
  | CollectionValidatorChange
  | RenameCollectionChange
  | RunCommandChange
  | InsertChange
  | UpdateChange
  | UpdatePipelineChange
  | DeleteChange
  | NativeChange;

export type PreconditionAction = "HALT" | "WARN" | "MARK_RAN" | "CONTINUE";

export type PreconditionCheck =
  | { readonly type: "databaseExists"; readonly name: string }
  | { readonly type: "collectionExists"; readonly collectionName: string }
  | { readonly type: "indexExists"; readonly collectionName: string; readonly indexName: string }
  | { readonly type: "documentExists"; readonly collectionName: string; readonly filter: JsonObject };

export interface Preconditions {
  readonly onFail: PreconditionAction;
  readonly onError: PreconditionAction;
  readonly checks: readonly PreconditionCheck[];
}

export type FaultPoint = "before-command" | "after-command" | "ledger-write";

export interface ScriptRunResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | null;
  readonly timedOut: boolean;
}

export interface ScriptRunner {
  run(request: { readonly scriptPath: string; readonly url: string; readonly timeoutMs: number }): Promise<ScriptRunResult>;
}

export interface ChangeSet {
  readonly id: string;
  readonly author: string;
  readonly changes: readonly Change[];
  readonly file: string;
  readonly comment?: string;
  readonly rollback?: readonly Change[];
  readonly contexts?: readonly string[];
  readonly labels?: readonly string[];
  readonly dbms?: string;
  readonly runAlways?: boolean;
  readonly runOnChange?: boolean;
  readonly preconditions?: Preconditions;
}

export interface ExecutionOptions {
  readonly dryRun: boolean;
  readonly changelogPath: string;
  readonly url: string;
  readonly database: string;
  readonly parameters?: Readonly<Record<string, string>>;
  readonly contexts?: readonly string[];
  readonly labels?: readonly string[];
  readonly count?: number;
  readonly allowDestructive?: boolean;
  readonly naming?: string;
  readonly policySeverity?: "warn" | "fail";
  readonly fault?: FaultPoint;
  readonly runner?: ScriptRunner;
}
