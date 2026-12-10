import { createHash } from "node:crypto";
import { assertNever } from "./errors.js";
import type { Change, ChangeSet } from "./model/changeset.js";

export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

export function canonicalJsonPreserveKeyOrder(value: unknown): string {
  return JSON.stringify(sortKeysExceptArrays(value));
}

export function changesetChecksum(changeSet: ChangeSet): string {
  const payload = {
    id: changeSet.id,
    author: changeSet.author,
    changes: changeSet.changes.map(changeForChecksum),
  };
  return createHash("sha256").update(canonicalJsonPreserveKeyOrder(payload)).digest("hex");
}

function changeForChecksum(change: Change): unknown {
  switch (change.type) {
    case "createCollection":
      return { type: change.type, collectionName: change.collectionName };
    case "createIndex":
      return {
        type: change.type,
        collectionName: change.collectionName,
        keys: keysToOrderedArray(change.keys),
        options: change.options,
      };
    case "dropCollection":
      return { type: change.type, collectionName: change.collectionName };
    case "dropIndex":
      return { type: change.type, collectionName: change.collectionName, indexName: change.indexName };
    case "collectionValidator":
      return {
        type: change.type,
        collectionName: change.collectionName,
        validator: change.validator,
        validationLevel: change.validationLevel ?? null,
        validationAction: change.validationAction ?? null,
      };
    case "renameCollection":
      return { type: change.type, collectionName: change.collectionName, newName: change.newName };
    case "runCommand":
      return {
        type: change.type,
        command: change.command,
        collectionName: change.collectionName ?? null,
        arguments: change.arguments,
      };
    case "insert":
      return { type: change.type, collectionName: change.collectionName, documents: change.documents };
    case "update":
      return {
        type: change.type,
        collectionName: change.collectionName,
        filter: change.filter,
        update: change.update,
        many: change.many,
      };
    case "updatePipeline":
      return {
        type: change.type,
        collectionName: change.collectionName,
        filter: change.filter,
        pipeline: change.pipeline,
        many: change.many,
      };
    case "delete":
      return {
        type: change.type,
        collectionName: change.collectionName,
        filter: change.filter,
        many: change.many,
      };
    case "native":
      return {
        type: change.type,
        executor: change.executor,
        timeoutMs: change.timeoutMs,
        path: change.path ?? null,
        script: change.script ?? null,
      };
    default:
      return assertNever(change);
  }
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortKeys);
  }
  if (value !== null && typeof value === "object") {
    const source = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) {
      sorted[key] = sortKeys(source[key]);
    }
    return sorted;
  }
  return value;
}

function sortKeysExceptArrays(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortKeysExceptArrays);
  }
  if (value !== null && typeof value === "object") {
    const source = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) {
      sorted[key] = sortKeysExceptArrays(source[key]);
    }
    return sorted;
  }
  return value;
}

function keysToOrderedArray(keys: Readonly<Record<string, 1 | -1>>): ReadonlyArray<readonly [string, number]> {
  return Object.entries(keys);
}
