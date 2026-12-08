import {
  MongoNetworkError,
  MongoServerError,
  MongoServerSelectionError,
  type CreateIndexesOptions,
  type Db,
  type Document,
} from "mongodb";
import { BsonlogError, EXIT_VALIDATION, assertNever } from "../errors.js";
import { log } from "../log.js";
import type {
  Change,
  ChangeSet,
  CreateIndexChange,
  FaultPoint,
  JsonObject,
  RunCommandChange,
  ScriptRunner,
} from "../model/changeset.js";
import { toDriverDocument } from "./document.js";
import { mongoshRunner, runNativeChange } from "./native.js";
import { withRetry } from "./retry.js";

export interface NativeCall {
  readonly url: string;
  readonly changelogFile: string;
  readonly runner?: ScriptRunner;
}

export async function applyChange(
  db: Db,
  changeSetId: string,
  change: Change,
  fault?: FaultPoint,
  native?: NativeCall,
): Promise<"created" | "existed"> {
  try {
    if (fault === "before-command") {
      throw unknownOutcome(changeSetId);
    }
    if (change.type === "native") {
      if (native === undefined) {
        throw new BsonlogError(`native change in changeset ${changeSetId} has no executor context`, EXIT_VALIDATION);
      }
      await runNativeChange(change, native.changelogFile, native.url, native.runner ?? mongoshRunner());
      if (fault === "after-command") {
        throw unknownOutcome(changeSetId);
      }
      return "created";
    }
    const result = await withRetry(() => applyChangeBody(db, changeSetId, change));
    if (fault === "after-command") {
      throw unknownOutcome(changeSetId);
    }
    return result;
  } catch (error) {
    if (error instanceof BsonlogError) {
      throw error;
    }
    if (error instanceof MongoNetworkError || error instanceof MongoServerSelectionError) {
      throw unknownOutcome(changeSetId);
    }
    throw error;
  }
}

export function assertExplicitRollback(changeSets: readonly ChangeSet[]): void {
  for (const changeSet of changeSets) {
    if (changeSet.changes.some((change) => rollbackRequired(change)) && (changeSet.rollback === undefined || changeSet.rollback.length === 0)) {
      throw new BsonlogError(`changeset ${changeSet.id} requires an explicit rollback block`, EXIT_VALIDATION);
    }
    if (changeSet.changes.some((change) => change.type === "updatePipeline")) {
      const rollback = changeSet.rollback ?? [];
      if (rollback.some((change) => change.type !== "update" && change.type !== "updatePipeline")) {
        throw new BsonlogError(
          `changeset ${changeSet.id} rollback for updatePipeline must be update or updatePipeline`,
          EXIT_VALIDATION,
        );
      }
    }
  }
}

export function unknownOutcome(changeSetId: string): BsonlogError {
  return new BsonlogError(
    `outcome unknown for changeset ${changeSetId}. Do not treat this run as success. Rerun update, which reconciles objects that already match the changelog. Data changes run again, so compare documents first when the change is not idempotent.`,
    EXIT_VALIDATION,
  );
}

export async function existenceFor(
  db: Db,
  changeSetId: string,
  change: Change,
): Promise<{ operation: string; target: string; exists: boolean }> {
  switch (change.type) {
    case "createCollection":
    case "dropCollection":
      return {
        operation: change.type,
        target: change.collectionName,
        exists: await collectionExists(db, change.collectionName),
      };
    case "createIndex": {
      const name = indexName(change);
      const indexes = await listIndexes(db, change.collectionName);
      return { operation: change.type, target: name, exists: indexes.some((index) => index.name === name) };
    }
    case "dropIndex": {
      const indexes = await listIndexes(db, change.collectionName);
      return {
        operation: change.type,
        target: change.indexName,
        exists: indexes.some((index) => index.name === change.indexName),
      };
    }
    case "renameCollection":
      return {
        operation: change.type,
        target: change.collectionName,
        exists: await collectionExists(db, change.collectionName),
      };
    case "updatePipeline":
      return {
        operation: change.type,
        target: `${change.collectionName} ${change.pipeline.map((stage) => Object.keys(stage)[0] ?? "").join(",")}`,
        exists: false,
      };
    case "collectionValidator":
    case "runCommand":
    case "insert":
    case "update":
    case "delete":
    case "native":
      return { operation: change.type, target: changeSetId, exists: false };
    default:
      return assertNever(change);
  }
}

async function applyChangeBody(
  db: Db,
  changeSetId: string,
  change: Change,
): Promise<"created" | "existed"> {
  switch (change.type) {
    case "createCollection":
      return applyCreateCollection(db, change.collectionName);
    case "createIndex":
      return applyCreateIndex(db, changeSetId, change);
    case "dropCollection":
      return applyDropCollection(db, change.collectionName);
    case "dropIndex":
      return applyDropIndex(db, change.collectionName, change.indexName);
    case "collectionValidator":
      await db.command({
        collMod: change.collectionName,
        validator: toDriverDocument(change.validator),
        ...(change.validationLevel !== undefined ? { validationLevel: change.validationLevel } : {}),
        ...(change.validationAction !== undefined ? { validationAction: change.validationAction } : {}),
      });
      return "created";
    case "renameCollection":
      return applyRename(db, change.collectionName, change.newName);
    case "runCommand":
      await db.command(runCommandDocument(change));
      return "created";
    case "insert":
      return applyInsert(db, changeSetId, change.collectionName, change.documents);
    case "update": {
      const collection = db.collection(change.collectionName);
      const filter = toDriverDocument(change.filter);
      const update = toDriverDocument(change.update);
      if (change.many) {
        await collection.updateMany(filter, update);
      } else {
        await collection.updateOne(filter, update);
      }
      return "created";
    }
    case "updatePipeline": {
      log("info", "updatePipeline is atomic per document, not for the whole collection", {
        collection: change.collectionName,
      });
      const collection = db.collection(change.collectionName);
      const filter = toDriverDocument(change.filter);
      const pipeline = change.pipeline.map((stage) => toDriverDocument(stage));
      if (change.many) {
        await collection.updateMany(filter, pipeline);
      } else {
        await collection.updateOne(filter, pipeline);
      }
      return "created";
    }
    case "delete": {
      const collection = db.collection(change.collectionName);
      const filter = toDriverDocument(change.filter);
      if (change.many) {
        await collection.deleteMany(filter);
      } else {
        await collection.deleteOne(filter);
      }
      return "created";
    }
    case "native":
      throw new BsonlogError(`native change in changeset ${changeSetId} is not a driver command`, EXIT_VALIDATION);
    default:
      return assertNever(change);
  }
}

function rollbackRequired(change: Change): boolean {
  switch (change.type) {
    case "createCollection":
    case "createIndex":
    case "runCommand":
      return false;
    case "dropCollection":
    case "dropIndex":
    case "collectionValidator":
    case "renameCollection":
    case "insert":
    case "update":
    case "updatePipeline":
    case "delete":
    case "native":
      return true;
    default:
      return assertNever(change);
  }
}

async function applyCreateCollection(db: Db, name: string): Promise<"created" | "existed"> {
  try {
    await db.createCollection(name);
    return "created";
  } catch (error) {
    if (error instanceof MongoServerError && error.code === 48) {
      return "existed";
    }
    throw error;
  }
}

async function applyDropCollection(db: Db, name: string): Promise<"created" | "existed"> {
  if (!(await collectionExists(db, name))) {
    return "existed";
  }
  await db.dropCollection(name);
  return "created";
}

async function applyDropIndex(db: Db, collectionName: string, indexNameValue: string): Promise<"created" | "existed"> {
  const indexes = await listIndexes(db, collectionName);
  if (!indexes.some((index) => index.name === indexNameValue)) {
    return "existed";
  }
  await db.collection(collectionName).dropIndex(indexNameValue);
  return "created";
}

async function applyRename(db: Db, from: string, to: string): Promise<"created" | "existed"> {
  const source = await collectionExists(db, from);
  const target = await collectionExists(db, to);
  if (!source && target) {
    return "existed";
  }
  if (!source) {
    throw new BsonlogError(`rename source ${from} does not exist`, EXIT_VALIDATION);
  }
  await db.collection(from).rename(to);
  return "created";
}

async function applyInsert(
  db: Db,
  changeSetId: string,
  collectionName: string,
  documents: readonly JsonObject[],
): Promise<"created" | "existed"> {
  const docs = documents.map((document) => toDriverDocument(document));
  try {
    await db.collection(collectionName).insertMany(docs, { ordered: true });
    return "created";
  } catch (error) {
    if (!(error instanceof MongoServerError) || error.code !== 11000) {
      throw error;
    }
    const ids = docs.map((document) => document["_id"]).filter((id) => id !== undefined);
    if (ids.length !== docs.length) {
      throw unknownOutcome(changeSetId);
    }
    const found = await db.collection(collectionName).countDocuments({ _id: { $in: ids } });
    if (found === docs.length) {
      return "existed";
    }
    throw unknownOutcome(changeSetId);
  }
}

function runCommandDocument(change: RunCommandChange): Document {
  switch (change.command) {
    case "ping":
    case "buildInfo":
    case "hello":
    case "connectionStatus":
    case "dbStats":
    case "listCollections":
      return { [change.command]: 1, ...toDriverDocument(change.arguments) };
    case "collStats":
    case "listIndexes":
      return { [change.command]: change.collectionName, ...toDriverDocument(change.arguments) };
    default:
      return assertNever(change.command);
  }
}

async function applyCreateIndex(
  db: Db,
  changeSetId: string,
  change: CreateIndexChange,
): Promise<"created" | "existed"> {
  const name = indexName(change);
  const unique = change.options.unique === true;
  const existing = await listIndexes(db, change.collectionName);
  const sameName = existing.find((index) => index.name === name);
  if (sameName !== undefined) {
    if (!sameIndex(sameName, change.keys, name, unique)) {
      throw reconciliationError(changeSetId, name);
    }
    return "existed";
  }
  const sameKeys = existing.find((index) => keysMatch(index.key, change.keys));
  if (sameKeys !== undefined) {
    throw reconciliationError(changeSetId, name);
  }
  const options: CreateIndexesOptions = { name };
  if (change.options.unique !== undefined) {
    options.unique = change.options.unique;
  }
  await db.collection(change.collectionName).createIndex({ ...change.keys }, options);
  return "created";
}

async function collectionExists(db: Db, name: string): Promise<boolean> {
  return db.listCollections({ name }).hasNext();
}

interface ListedIndex {
  name: string;
  key: Record<string, number>;
  unique: boolean;
}

async function listIndexes(db: Db, collectionName: string): Promise<ListedIndex[]> {
  if (!(await collectionExists(db, collectionName))) {
    return [];
  }
  const docs = await db.collection(collectionName).listIndexes().toArray();
  return docs.map(toListedIndex);
}

function toListedIndex(doc: Document): ListedIndex {
  const name = typeof doc["name"] === "string" ? doc["name"] : "";
  const key: Record<string, number> = {};
  const rawKey = doc["key"];
  if (rawKey !== null && typeof rawKey === "object") {
    for (const [field, direction] of Object.entries(rawKey as Record<string, unknown>)) {
      if (typeof direction === "number") {
        key[field] = direction;
      }
    }
  }
  return { name, key, unique: doc["unique"] === true };
}

function sameIndex(
  existing: ListedIndex,
  keys: Readonly<Record<string, 1 | -1>>,
  name: string,
  unique: boolean,
): boolean {
  return existing.name === name && existing.unique === unique && keysMatch(existing.key, keys);
}

function keysMatch(existing: Record<string, number>, keys: Readonly<Record<string, 1 | -1>>): boolean {
  const left = Object.keys(existing).sort();
  const right = Object.keys(keys).sort();
  if (left.length !== right.length) {
    return false;
  }
  for (let index = 0; index < left.length; index += 1) {
    const field = left[index];
    if (field === undefined || field !== right[index] || existing[field] !== keys[field]) {
      return false;
    }
  }
  return true;
}

function indexName(change: CreateIndexChange): string {
  if (change.options.name !== undefined) {
    return change.options.name;
  }
  return Object.entries(change.keys)
    .map(([field, direction]) => `${field}_${String(direction)}`)
    .join("_");
}

function reconciliationError(changeSetId: string, indexNameValue: string): BsonlogError {
  return new BsonlogError(
    `index reconciliation failed for changeset ${changeSetId}: ${indexNameValue} does not match the existing index`,
    EXIT_VALIDATION,
  );
}

