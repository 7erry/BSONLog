import { readFileSync } from "node:fs";
import {
  LineCounter,
  isMap,
  isNode,
  isScalar,
  isSeq,
  parseDocument,
  type Node,
  type YAMLMap,
} from "yaml";
import { BsonlogError, EXIT_VALIDATION } from "../errors.js";
import type {
  Change,
  ChangeSet,
  CreateIndexChange,
} from "../model/changeset.js";

const RESERVED_COLLECTIONS = new Set(["bsonlogChangeLog", "bsonlogLock"]);
const CHANGESET_KEYS = new Set(["id", "author", "changes", "comment", "rollback"]);
const COLLECTION_KEYS = new Set(["collectionName"]);
const INDEX_KEYS = new Set(["collectionName", "keys", "options"]);
const INDEX_OPTION_KEYS = new Set(["unique", "name"]);

export function parseChangelog(file: string): ChangeSet[] {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new BsonlogError(message, EXIT_VALIDATION);
  }
  return parseChangelogText(text, file);
}

export function parseChangelogText(text: string, file: string): ChangeSet[] {
  const counter = new LineCounter();
  const doc = parseDocument(text, { lineCounter: counter, uniqueKeys: true });
  if (doc.errors.length > 0) {
    const first = doc.errors[0];
    if (first === undefined) {
      throw new BsonlogError(`${file}:1:1: invalid YAML`, EXIT_VALIDATION);
    }
    const pos = first.linePos?.[0];
    const line = pos?.line ?? 1;
    const col = pos?.col ?? 1;
    throw new BsonlogError(`${file}:${line}:${col}: ${first.message}`, EXIT_VALIDATION);
  }
  const root = doc.contents;
  if (!isMap(root)) {
    throw new BsonlogError(`${file}:1:1: root must be a map`, EXIT_VALIDATION);
  }
  const rootEntries = mapEntries(root, file, counter);
  if (rootEntries.length !== 1 || rootEntries[0]?.key !== "databaseChangeLog") {
    throw new BsonlogError(
      `${location(file, counter, root)}: root allows only databaseChangeLog`,
      EXIT_VALIDATION,
    );
  }
  const list = rootEntries[0].value;
  if (!isSeq(list)) {
    throw new BsonlogError(
      `${location(file, counter, list)}: databaseChangeLog must be a sequence`,
      EXIT_VALIDATION,
    );
  }
  const changeSets: ChangeSet[] = [];
  const seen = new Set<string>();
  for (const item of list.items) {
    const node = expectNode(item, file);
    const changeSet = parseChangeSet(node, file, counter);
    if (seen.has(changeSet.id)) {
      throw new BsonlogError(
        `${location(file, counter, node)}: duplicate changeset id ${changeSet.id}`,
        EXIT_VALIDATION,
      );
    }
    seen.add(changeSet.id);
    changeSets.push(changeSet);
  }
  if (changeSets.length === 0) {
    throw new BsonlogError(`${file}:1:1: databaseChangeLog is empty`, EXIT_VALIDATION);
  }
  return changeSets;
}

function parseChangeSet(node: Node, file: string, counter: LineCounter): ChangeSet {
  const map = asMap(node, file, counter, "changeset entry");
  const entries = mapEntries(map, file, counter);
  if (entries.length !== 1 || entries[0]?.key !== "changeSet") {
    throw new BsonlogError(
      `${location(file, counter, node)}: each entry must be a changeSet`,
      EXIT_VALIDATION,
    );
  }
  const body = asMap(entries[0].value, file, counter, "changeSet");
  const fields = mapEntries(body, file, counter);
  const values = new Map<string, Node | null>();
  for (const field of fields) {
    if (!CHANGESET_KEYS.has(field.key)) {
      throw new BsonlogError(
        `${location(file, counter, field.keyNode)}: unknown key ${field.key}`,
        EXIT_VALIDATION,
      );
    }
    values.set(field.key, field.value);
  }
  const id = requiredString(values.get("id"), file, counter, "id");
  const author = requiredString(values.get("author"), file, counter, "author");
  const changesNode = values.get("changes");
  if (changesNode === undefined || !isSeq(changesNode) || changesNode.items.length === 0) {
    throw new BsonlogError(
      `${location(file, counter, changesNode ?? body)}: changes must contain at least one change`,
      EXIT_VALIDATION,
    );
  }
  const changes = changesNode.items.map((item) => parseChange(expectNode(item, file), file, counter));
  const draft: {
    id: string;
    author: string;
    changes: Change[];
    file: string;
    comment?: string;
    rollback?: unknown;
  } = { id, author, changes, file };
  if (values.has("comment")) {
    draft.comment = requiredString(values.get("comment") ?? null, file, counter, "comment");
  }
  if (values.has("rollback")) {
    const rollbackNode = values.get("rollback") ?? null;
    draft.rollback = rollbackNode === null ? null : rollbackNode.toJSON();
  }
  return draft;
}

function parseChange(node: Node, file: string, counter: LineCounter): Change {
  const map = asMap(node, file, counter, "change");
  const entries = mapEntries(map, file, counter);
  if (entries.length !== 1 || entries[0] === undefined) {
    throw new BsonlogError(
      `${location(file, counter, node)}: a change must contain one operation`,
      EXIT_VALIDATION,
    );
  }
  const operation = entries[0];
  if (operation.key === "createCollection") {
    const body = asMap(operation.value, file, counter, "createCollection");
    const fields = knownFields(body, COLLECTION_KEYS, file, counter);
    return {
      type: "createCollection",
      collectionName: collectionName(fields.get("collectionName") ?? null, file, counter),
    };
  }
  if (operation.key === "createIndex") {
    const body = asMap(operation.value, file, counter, "createIndex");
    const fields = knownFields(body, INDEX_KEYS, file, counter);
    const keys = indexKeys(fields.get("keys") ?? null, file, counter);
    const options = indexOptions(fields.get("options") ?? null, file, counter);
    const change: CreateIndexChange = {
      type: "createIndex",
      collectionName: collectionName(fields.get("collectionName") ?? null, file, counter),
      keys,
      options,
    };
    return change;
  }
  throw new BsonlogError(
    `${location(file, counter, operation.keyNode)}: unknown change ${operation.key}`,
    EXIT_VALIDATION,
  );
}

function indexKeys(
  node: Node | null,
  file: string,
  counter: LineCounter,
): Record<string, 1 | -1> {
  const map = asMap(node, file, counter, "keys");
  const entries = mapEntries(map, file, counter);
  if (entries.length === 0) {
    throw new BsonlogError(`${location(file, counter, map)}: keys must not be empty`, EXIT_VALIDATION);
  }
  const keys: Record<string, 1 | -1> = {};
  for (const entry of entries) {
    if (!isScalar(entry.value) || (entry.value.value !== 1 && entry.value.value !== -1)) {
      throw new BsonlogError(
        `${location(file, counter, entry.value)}: index direction must be 1 or -1`,
        EXIT_VALIDATION,
      );
    }
    keys[entry.key] = entry.value.value;
  }
  return keys;
}

function indexOptions(
  node: Node | null,
  file: string,
  counter: LineCounter,
): { unique?: boolean; name?: string } {
  if (node === null) {
    return {};
  }
  const map = asMap(node, file, counter, "options");
  const fields = knownFields(map, INDEX_OPTION_KEYS, file, counter);
  const options: { unique?: boolean; name?: string } = {};
  if (fields.has("unique")) {
    const unique = fields.get("unique") ?? null;
    if (!isScalar(unique) || typeof unique.value !== "boolean") {
      throw new BsonlogError(
        `${location(file, counter, unique)}: unique must be a boolean`,
        EXIT_VALIDATION,
      );
    }
    options.unique = unique.value;
  }
  if (fields.has("name")) {
    options.name = requiredString(fields.get("name") ?? null, file, counter, "name");
  }
  return options;
}

function collectionName(node: Node | null, file: string, counter: LineCounter): string {
  const name = requiredString(node, file, counter, "collectionName");
  if (RESERVED_COLLECTIONS.has(name)) {
    throw new BsonlogError(
      `${location(file, counter, node)}: collection name ${name} is reserved`,
      EXIT_VALIDATION,
    );
  }
  return name;
}

function knownFields(
  map: YAMLMap,
  allowed: Set<string>,
  file: string,
  counter: LineCounter,
): Map<string, Node | null> {
  const fields = new Map<string, Node | null>();
  for (const entry of mapEntries(map, file, counter)) {
    if (!allowed.has(entry.key)) {
      throw new BsonlogError(
        `${location(file, counter, entry.keyNode)}: unknown key ${entry.key}`,
        EXIT_VALIDATION,
      );
    }
    fields.set(entry.key, entry.value);
  }
  for (const key of allowed) {
    if (key === "options") {
      continue;
    }
    if (!fields.has(key)) {
      throw new BsonlogError(
        `${location(file, counter, map)}: missing ${key}`,
        EXIT_VALIDATION,
      );
    }
  }
  return fields;
}

function requiredString(
  node: Node | null | undefined,
  file: string,
  counter: LineCounter,
  label: string,
): string {
  if (node === undefined || node === null || !isScalar(node) || typeof node.value !== "string" || node.value.trim() === "") {
    throw new BsonlogError(
      `${location(file, counter, node ?? null)}: ${label} must be a non-empty string`,
      EXIT_VALIDATION,
    );
  }
  return node.value;
}

function asMap(node: Node | null, file: string, counter: LineCounter, label: string): YAMLMap {
  if (node === null || !isMap(node)) {
    throw new BsonlogError(
      `${location(file, counter, node)}: ${label} must be a map`,
      EXIT_VALIDATION,
    );
  }
  return node;
}

interface MapEntry {
  key: string;
  keyNode: Node | null;
  value: Node | null;
}

function mapEntries(map: YAMLMap, file: string, counter: LineCounter): MapEntry[] {
  const entries: MapEntry[] = [];
  for (const pair of map.items) {
    const keyNode = expectNode(pair.key, file);
    if (!isScalar(keyNode) || typeof keyNode.value !== "string") {
      throw new BsonlogError(
        `${location(file, counter, keyNode)}: map keys must be strings`,
        EXIT_VALIDATION,
      );
    }
    entries.push({ key: keyNode.value, keyNode, value: isNode(pair.value) ? pair.value : null });
  }
  return entries;
}

function expectNode(value: unknown, file: string): Node {
  if (!isNode(value)) {
    throw new BsonlogError(`${file}:1:1: expected a YAML node`, EXIT_VALIDATION);
  }
  return value;
}

function location(file: string, counter: LineCounter, node: Node | null | undefined): string {
  if (node?.range == null) {
    return `${file}:1:1`;
  }
  const pos = counter.linePos(node.range[0]);
  return `${file}:${String(pos.line)}:${String(pos.col)}`;
}
