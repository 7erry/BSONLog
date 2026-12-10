import { stringify } from "yaml";
import type { Db, Document } from "mongodb";
import { canonicalJson } from "../checksum.js";
import type { Change, JsonObject } from "../model/changeset.js";

export interface IndexSnapshot {
  readonly name: string;
  readonly keys: Readonly<Record<string, number>>;
  readonly unique: boolean;
}

export interface CollectionSnapshot {
  readonly name: string;
  readonly validator: JsonObject | null;
  readonly validationLevel: string | null;
  readonly validationAction: string | null;
  readonly indexes: readonly IndexSnapshot[];
}

export interface DatabaseSnapshot {
  readonly database: string;
  readonly collections: readonly CollectionSnapshot[];
  readonly unsupported: readonly string[];
}

export interface DiffReport {
  readonly changes: readonly Change[];
  readonly rollbacks: readonly (readonly Change[])[];
  readonly unsupported: readonly string[];
}

const CONTROL = new Set(["bsonlogChangeLog", "bsonlogLock", "bsonlogStream", "bsonlogAudit"]);

function isSystemCollection(name: string): boolean {
  return name.startsWith("system.");
}

function isTimeSeriesBuckets(name: string): boolean {
  return name.startsWith("system.buckets.");
}

export async function captureSnapshot(db: Db): Promise<DatabaseSnapshot> {
  const listed = await db.listCollections({}, { nameOnly: false }).toArray();
  const unsupported: string[] = [];
  const collections: CollectionSnapshot[] = [];
  const seenTimeSeries = new Set<string>();

  for (const entry of listed) {
    const name = typeof entry["name"] === "string" ? entry["name"] : "";
    if (name === "" || CONTROL.has(name)) {
      continue;
    }
    if (isSystemCollection(name)) {
      continue;
    }
    const type = typeof entry["type"] === "string" ? entry["type"] : "collection";
    if (type === "view") {
      unsupported.push(`view ${name} is not representable`);
      continue;
    }
    if (type === "timeseries") {
      if (!seenTimeSeries.has(name)) {
        seenTimeSeries.add(name);
        unsupported.push(`time-series collection ${name} is not representable`);
      }
      continue;
    }
    if (type !== "collection") {
      unsupported.push(`${type} ${name} is not representable`);
      continue;
    }
    const options = isRecord(entry["options"]) ? entry["options"] : {};
    if (options["timeseries"] !== undefined) {
      if (!seenTimeSeries.has(name)) {
        seenTimeSeries.add(name);
        unsupported.push(`time-series collection ${name} is not representable`);
      }
      continue;
    }
    if (options["capped"] === true) {
      unsupported.push(`capped collection ${name} is not representable`);
      continue;
    }
    if (options["collation"] !== undefined) {
      unsupported.push(`collation on collection ${name} is not representable`);
    }
    const indexes = await readIndexes(db, name, unsupported);
    collections.push({
      name,
      validator: jsonObjectOrNull(options["validator"]),
      validationLevel: typeof options["validationLevel"] === "string" ? options["validationLevel"] : null,
      validationAction: typeof options["validationAction"] === "string" ? options["validationAction"] : null,
      indexes,
    });
  }
  return normalizeSnapshot({ database: db.databaseName, collections, unsupported });
}

export function normalizeSnapshot(snapshot: DatabaseSnapshot): DatabaseSnapshot {
  const collections = [...snapshot.collections]
    .map((collection) => ({
      ...collection,
      validator: collection.validator === null ? null : asObject(canonicalJson(collection.validator)),
      indexes: [...collection.indexes]
        .sort((left, right) => left.name.localeCompare(right.name)),
    }))
    .sort((left, right) => left.name.localeCompare(right.name));
  return {
    database: snapshot.database,
    collections,
    unsupported: [...snapshot.unsupported].sort((left, right) => left.localeCompare(right)),
  };
}

export function serializeSnapshot(snapshot: DatabaseSnapshot): string {
  return `${canonicalJson(normalizeSnapshot(snapshot))}\n`;
}

export function parseSnapshot(text: string): DatabaseSnapshot {
  const value: unknown = JSON.parse(text);
  if (!isRecord(value) || !Array.isArray(value["collections"]) || typeof value["database"] !== "string") {
    throw new Error("snapshot file is not a BSONLog snapshot");
  }
  const collections: CollectionSnapshot[] = value["collections"].map((entry) => {
    if (!isRecord(entry) || typeof entry["name"] !== "string" || !Array.isArray(entry["indexes"])) {
      throw new Error("snapshot collection is invalid");
    }
    const indexes: IndexSnapshot[] = entry["indexes"].map((index) => {
      if (!isRecord(index) || typeof index["name"] !== "string" || !isRecord(index["keys"])) {
        throw new Error("snapshot index is invalid");
      }
      const keys: Record<string, number> = {};
      for (const [field, direction] of Object.entries(index["keys"])) {
        if (typeof direction === "number") {
          keys[field] = direction;
        }
      }
      return { name: index["name"], keys, unique: index["unique"] === true };
    });
    return {
      name: entry["name"],
      validator: jsonObjectOrNull(entry["validator"]),
      validationLevel: typeof entry["validationLevel"] === "string" ? entry["validationLevel"] : null,
      validationAction: typeof entry["validationAction"] === "string" ? entry["validationAction"] : null,
      indexes,
    };
  });
  const unsupported = Array.isArray(value["unsupported"])
    ? value["unsupported"].filter((item): item is string => typeof item === "string")
    : [];
  return normalizeSnapshot({ database: value["database"], collections, unsupported });
}

export function diffSnapshots(from: DatabaseSnapshot, to: DatabaseSnapshot): DiffReport {
  const fromUnsupportedSet = new Set(from.unsupported);
  const toUnsupportedSet = new Set(to.unsupported);
  const unsupported: string[] = [];
  for (const item of to.unsupported) {
    if (!fromUnsupportedSet.has(item)) {
      unsupported.push(`added: ${item}`);
    }
  }
  for (const item of from.unsupported) {
    if (!toUnsupportedSet.has(item)) {
      unsupported.push(`removed: ${item}`);
    }
  }
  const fromMap = new Map(from.collections.map((collection) => [collection.name, collection]));
  const toMap = new Map(to.collections.map((collection) => [collection.name, collection]));
  const removed = [...fromMap.keys()].filter((name) => !toMap.has(name)).sort();
  const added = [...toMap.keys()].filter((name) => !fromMap.has(name)).sort();
  const changes: Change[] = [];
  const rollbacks: Change[][] = [];
  const renamed = new Set<string>();
  const removedName = removed[0];
  const addedName = added[0];
  if (removed.length === 1 && added.length === 1 && removedName !== undefined && addedName !== undefined) {
    const before = fromMap.get(removedName);
    const after = toMap.get(addedName);
    if (before !== undefined && after !== undefined && sameShape(before, after)) {
      changes.push({ type: "renameCollection", collectionName: before.name, newName: after.name });
      rollbacks.push([{ type: "renameCollection", collectionName: after.name, newName: before.name }]);
      renamed.add(before.name);
      renamed.add(after.name);
    }
  }
  for (const name of removed) {
    if (renamed.has(name)) {
      continue;
    }
    const collection = fromMap.get(name);
    if (collection === undefined) {
      continue;
    }
    changes.push({ type: "dropCollection", collectionName: name });
    rollbacks.push([{ type: "createCollection", collectionName: name }]);
    unsupported.push(`documents in ${name} are not in the snapshot`);
  }
  for (const name of added) {
    if (renamed.has(name)) {
      continue;
    }
    const collection = toMap.get(name);
    if (collection === undefined) {
      continue;
    }
    pushCreate(changes, rollbacks, collection);
  }
  for (const [name, after] of toMap) {
    const before = fromMap.get(name);
    if (before === undefined || renamed.has(name)) {
      continue;
    }
    pushCollectionDiff(before, after, changes, rollbacks, unsupported);
  }
  return {
    changes,
    rollbacks,
    unsupported: [...new Set(unsupported)].sort((left, right) => left.localeCompare(right)),
  };
}

export function changelogYaml(report: DiffReport): string {
  const entries = report.changes.map((change, index) => {
    const rollback = report.rollbacks[index] ?? [];
    const body: Record<string, unknown> = {
      id: `generated-${String(index + 1).padStart(3, "0")}`,
      author: "bsonlog",
      changes: [changeToYaml(change)],
    };
    if (rollback.length > 0) {
      body["rollback"] = rollback.map((item) => changeToYaml(item));
    }
    return { changeSet: body };
  });
  if (entries.length === 0) {
    return "";
  }
  return stringify({ databaseChangeLog: entries });
}

function pushCreate(changes: Change[], rollbacks: Change[][], collection: CollectionSnapshot): void {
  changes.push({ type: "createCollection", collectionName: collection.name });
  rollbacks.push([]);
  if (collection.validator !== null) {
    const validatorChange: Change = {
      type: "collectionValidator",
      collectionName: collection.name,
      validator: collection.validator,
      ...(collection.validationLevel === "off" ||
      collection.validationLevel === "strict" ||
      collection.validationLevel === "moderate"
        ? { validationLevel: collection.validationLevel }
        : {}),
      ...(collection.validationAction === "error" || collection.validationAction === "warn"
        ? { validationAction: collection.validationAction }
        : {}),
    };
    changes.push(validatorChange);
    rollbacks.push([{ type: "collectionValidator", collectionName: collection.name, validator: {} }]);
  }
  for (const index of collection.indexes) {
    if (index.name === "_id_") {
      continue;
    }
    changes.push(indexChange(collection.name, index));
    rollbacks.push([]);
  }
}

function pushCollectionDiff(
  before: CollectionSnapshot,
  after: CollectionSnapshot,
  changes: Change[],
  rollbacks: Change[][],
  unsupported: string[],
): void {
  if (canonicalJson(before.validator) !== canonicalJson(after.validator)) {
    if (after.validator === null) {
      unsupported.push(`removing validator on ${after.name} is not representable`);
    } else {
      changes.push({
        type: "collectionValidator",
        collectionName: after.name,
        validator: after.validator,
      });
      rollbacks.push([
        {
          type: "collectionValidator",
          collectionName: after.name,
          validator: before.validator ?? {},
        },
      ]);
    }
  }
  const beforeIndexes = new Map(before.indexes.map((index) => [index.name, index]));
  const afterIndexes = new Map(after.indexes.map((index) => [index.name, index]));
  for (const [name, index] of beforeIndexes) {
    if (name === "_id_" || afterIndexes.has(name)) {
      continue;
    }
    changes.push({ type: "dropIndex", collectionName: after.name, indexName: name });
    rollbacks.push([indexChange(after.name, index)]);
  }
  for (const [name, index] of afterIndexes) {
    if (name === "_id_") {
      continue;
    }
    const previous = beforeIndexes.get(name);
    if (previous === undefined) {
      changes.push(indexChange(after.name, index));
      rollbacks.push([]);
      continue;
    }
    if (canonicalJson(previous.keys) !== canonicalJson(index.keys) || previous.unique !== index.unique) {
      unsupported.push(`index ${after.name}.${name} changed and is not altered in place`);
    }
  }
}

function indexChange(collectionName: string, index: IndexSnapshot): Change {
  const keys: Record<string, 1 | -1> = {};
  for (const [field, direction] of Object.entries(index.keys)) {
    keys[field] = direction < 0 ? -1 : 1;
  }
  return {
    type: "createIndex",
    collectionName,
    keys,
    options: { name: index.name, ...(index.unique ? { unique: true } : {}) },
  };
}

function sameShape(left: CollectionSnapshot, right: CollectionSnapshot): boolean {
  return (
    canonicalJson({
      validator: left.validator,
      indexes: left.indexes,
    }) ===
    canonicalJson({
      validator: right.validator,
      indexes: right.indexes,
    })
  );
}

function changeToYaml(change: Change): Record<string, unknown> {
  switch (change.type) {
    case "createCollection":
    case "dropCollection":
      return { [change.type]: { collectionName: change.collectionName } };
    case "createIndex":
      return {
        createIndex: {
          collectionName: change.collectionName,
          keys: change.keys,
          options: change.options,
        },
      };
    case "dropIndex":
      return { dropIndex: { collectionName: change.collectionName, indexName: change.indexName } };
    case "renameCollection":
      return {
        renameCollection: { collectionName: change.collectionName, newName: change.newName },
      };
    case "collectionValidator":
      return {
        collectionValidator: {
          collectionName: change.collectionName,
          validator: change.validator,
          ...(change.validationLevel !== undefined ? { validationLevel: change.validationLevel } : {}),
          ...(change.validationAction !== undefined ? { validationAction: change.validationAction } : {}),
        },
      };
    case "runCommand":
    case "insert":
    case "update":
    case "updatePipeline":
    case "delete":
    case "native":
      return { unsupported: change.type };
    default: {
      const neverChange: never = change;
      return neverChange;
    }
  }
}

async function readIndexes(db: Db, name: string, unsupported: string[]): Promise<IndexSnapshot[]> {
  const docs = await db.collection(name).listIndexes().toArray();
  const indexes: IndexSnapshot[] = [];
  for (const doc of docs) {
    const indexName = typeof doc["name"] === "string" ? doc["name"] : "";
    if (doc["collation"] !== undefined) {
      unsupported.push(`index ${name}.${indexName} collation is not representable`);
    }
    if (doc["expireAfterSeconds"] !== undefined || doc["partialFilterExpression"] !== undefined) {
      unsupported.push(`index ${name}.${indexName} has options BSONLog does not represent`);
    }
    indexes.push({
      name: indexName,
      keys: indexKeys(doc),
      unique: doc["unique"] === true,
    });
  }
  return indexes;
}

function indexKeys(doc: Document): Record<string, number> {
  const keys: Record<string, number> = {};
  const raw = doc["key"];
  if (!isRecord(raw)) {
    return keys;
  }
  for (const [field, direction] of Object.entries(raw)) {
    if (typeof direction === "number") {
      keys[field] = direction;
    }
  }
  return keys;
}

function jsonObjectOrNull(value: unknown): JsonObject | null {
  if (value === undefined || value === null) {
    return null;
  }
  return asObject(canonicalJson(value));
}

function asObject(json: string): JsonObject {
  const parsed: unknown = JSON.parse(json);
  if (!isRecord(parsed)) {
    return {};
  }
  return parsed as JsonObject;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
