import { createHash } from "node:crypto";
import { assertNever } from "./errors.js";
import type { Change, ChangeSet } from "./model/changeset.js";

export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

export function changesetChecksum(changeSet: ChangeSet): string {
  const payload = {
    id: changeSet.id,
    author: changeSet.author,
    changes: changeSet.changes.map(changeForChecksum),
  };
  return createHash("sha256").update(canonicalJson(payload)).digest("hex");
}

function changeForChecksum(change: Change): unknown {
  switch (change.type) {
    case "createCollection":
      return { type: change.type, collectionName: change.collectionName };
    case "createIndex":
      return {
        type: change.type,
        collectionName: change.collectionName,
        keys: change.keys,
        options: change.options,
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
