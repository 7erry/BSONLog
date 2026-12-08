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
import {
  RUN_COMMANDS,
  type Change,
  type ChangeSet,
  type CreateIndexChange,
  type JsonObject,
  type JsonValue,
  type PreconditionAction,
  type PreconditionCheck,
  type Preconditions,
  UPDATE_PIPELINE_STAGES,
  type RunCommandName,
} from "../model/changeset.js";
import type { ParseContext } from "./load.js";

const RESERVED_COLLECTIONS = new Set(["bsonlogChangeLog", "bsonlogLock", "bsonlogStream", "bsonlogAudit"]);
const CHANGESET_KEYS = new Set([
  "id",
  "author",
  "changes",
  "comment",
  "rollback",
  "contexts",
  "labels",
  "dbms",
  "runAlways",
  "runOnChange",
  "preConditions",
]);
const COLLECTION_KEYS = new Set(["collectionName"]);
const INDEX_KEYS = new Set(["collectionName", "keys", "options"]);
const INDEX_OPTION_KEYS = new Set(["unique", "name"]);
const PRECONDITION_ACTIONS = new Set(["HALT", "WARN", "MARK_RAN", "CONTINUE"]);
const LEVELS = new Set(["off", "strict", "moderate"]);
const ACTIONS = new Set(["error", "warn"]);

export type IncludeLoader = (target: string, fromFile: string, context: ParseContext) => ChangeSet[];

export function parseChangelogText(
  text: string,
  file: string,
  context?: ParseContext,
  load?: IncludeLoader,
): ChangeSet[] {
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
  const seen = context?.seen ?? new Set<string>();
  const changeSets: ChangeSet[] = [];
  for (const item of list.items) {
    const node = expectNode(item, file);
    changeSets.push(...parseEntry(node, file, counter, context, load, seen));
  }
  if (changeSets.length === 0) {
    throw new BsonlogError(`${file}:1:1: databaseChangeLog is empty`, EXIT_VALIDATION);
  }
  return changeSets;
}

function parseEntry(
  node: Node,
  file: string,
  counter: LineCounter,
  context: ParseContext | undefined,
  load: IncludeLoader | undefined,
  seen: Set<string>,
): ChangeSet[] {
  const map = asMap(node, file, counter, "changeset entry");
  const entries = mapEntries(map, file, counter);
  if (entries.length !== 1 || entries[0] === undefined) {
    throw new BsonlogError(
      `${location(file, counter, node)}: each entry must be one operation`,
      EXIT_VALIDATION,
    );
  }
  const entry = entries[0];
  if (entry.key === "include" || entry.key === "includeAll") {
    if (context === undefined || load === undefined) {
      throw new BsonlogError(
        `${location(file, counter, entry.keyNode)}: include is unavailable`,
        EXIT_VALIDATION,
      );
    }
    const body = asMap(entry.value, file, counter, entry.key);
    const fields = mapEntries(body, file, counter);
    const expected = entry.key === "include" ? "file" : "path";
    if (fields.length !== 1 || fields[0]?.key !== expected) {
      throw new BsonlogError(
        `${location(file, counter, body)}: ${entry.key} allows only ${expected}`,
        EXIT_VALIDATION,
      );
    }
    const target = requiredString(fields[0].value, file, counter, expected);
    return load(target, file, context);
  }
  if (entry.key !== "changeSet") {
    throw new BsonlogError(
      `${location(file, counter, entry.keyNode)}: unknown entry ${entry.key}`,
      EXIT_VALIDATION,
    );
  }
  const changeSet = parseChangeSet(entry.value, file, counter);
  if (seen.has(changeSet.id)) {
    throw new BsonlogError(
      `${location(file, counter, node)}: duplicate changeset id ${changeSet.id}`,
      EXIT_VALIDATION,
    );
  }
  seen.add(changeSet.id);
  return [changeSet];
}

function parseChangeSet(node: Node | null, file: string, counter: LineCounter): ChangeSet {
  const body = asMap(node, file, counter, "changeSet");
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
  if (id.startsWith("bsonlog-tag:")) {
    throw new BsonlogError(
      `${location(file, counter, values.get("id") ?? null)}: changeset id prefix bsonlog-tag: is reserved`,
      EXIT_VALIDATION,
    );
  }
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
    rollback?: Change[];
    contexts?: string[];
    labels?: string[];
    dbms?: string;
    runAlways?: boolean;
    runOnChange?: boolean;
    preconditions?: Preconditions;
  } = { id, author, changes, file };
  if (values.has("comment")) {
    draft.comment = requiredString(values.get("comment") ?? null, file, counter, "comment");
  }
  if (values.has("rollback")) {
    draft.rollback = parseRollback(values.get("rollback") ?? null, file, counter);
  }
  if (values.has("contexts")) {
    draft.contexts = stringList(values.get("contexts") ?? null, file, counter, "contexts");
  }
  if (values.has("labels")) {
    draft.labels = stringList(values.get("labels") ?? null, file, counter, "labels");
  }
  if (values.has("dbms")) {
    draft.dbms = requiredString(values.get("dbms") ?? null, file, counter, "dbms");
  }
  if (values.has("runAlways")) {
    draft.runAlways = requiredBoolean(values.get("runAlways") ?? null, file, counter, "runAlways");
  }
  if (values.has("runOnChange")) {
    draft.runOnChange = requiredBoolean(values.get("runOnChange") ?? null, file, counter, "runOnChange");
  }
  if (values.has("preConditions")) {
    draft.preconditions = parsePreconditions(values.get("preConditions") ?? null, file, counter);
  }
  return draft;
}

function parsePreconditions(node: Node | null, file: string, counter: LineCounter): Preconditions {
  const fields = fieldMap(node, new Set(["onFail", "onError", "checks"]), file, counter);
  const checksNode = fields.get("checks") ?? null;
  if (!isSeq(checksNode) || checksNode.items.length === 0) {
    throw new BsonlogError(`${location(file, counter, checksNode)}: checks must be a non-empty sequence`, EXIT_VALIDATION);
  }
  return {
    onFail: preconditionAction(fields.get("onFail") ?? null, file, counter, "onFail"),
    onError: preconditionAction(fields.get("onError") ?? null, file, counter, "onError"),
    checks: checksNode.items.map((item) => parsePreconditionCheck(expectNode(item, file), file, counter)),
  };
}

function parsePreconditionCheck(node: Node, file: string, counter: LineCounter): PreconditionCheck {
  const map = asMap(node, file, counter, "precondition");
  const entries = mapEntries(map, file, counter);
  if (entries.length !== 1 || entries[0] === undefined) {
    throw new BsonlogError(`${location(file, counter, node)}: a precondition must contain one check`, EXIT_VALIDATION);
  }
  const entry = entries[0];
  if (entry.key === "databaseExists") {
    const fields = fieldMap(entry.value, new Set(["name"]), file, counter);
    return { type: "databaseExists", name: requiredString(fields.get("name") ?? null, file, counter, "name") };
  }
  if (entry.key === "collectionExists") {
    const fields = fieldMap(entry.value, new Set(["collectionName"]), file, counter);
    return {
      type: "collectionExists",
      collectionName: collectionName(fields.get("collectionName") ?? null, file, counter),
    };
  }
  if (entry.key === "indexExists") {
    const fields = fieldMap(entry.value, new Set(["collectionName", "indexName"]), file, counter);
    return {
      type: "indexExists",
      collectionName: collectionName(fields.get("collectionName") ?? null, file, counter),
      indexName: requiredString(fields.get("indexName") ?? null, file, counter, "indexName"),
    };
  }
  if (entry.key === "documentExists") {
    const fields = fieldMap(entry.value, new Set(["collectionName", "filter"]), file, counter);
    return {
      type: "documentExists",
      collectionName: collectionName(fields.get("collectionName") ?? null, file, counter),
      filter: asJsonObject(fields.get("filter") ?? null, file, counter, "filter"),
    };
  }
  throw new BsonlogError(`${location(file, counter, entry.keyNode)}: unknown precondition ${entry.key}`, EXIT_VALIDATION);
}

function preconditionAction(
  node: Node | null,
  file: string,
  counter: LineCounter,
  label: string,
): PreconditionAction {
  const value = requiredString(node, file, counter, label);
  if (!PRECONDITION_ACTIONS.has(value)) {
    throw new BsonlogError(`${location(file, counter, node)}: ${label} must be HALT, WARN, MARK_RAN, or CONTINUE`, EXIT_VALIDATION);
  }
  if (value === "HALT" || value === "WARN" || value === "MARK_RAN" || value === "CONTINUE") {
    return value;
  }
  throw new BsonlogError(`${location(file, counter, node)}: ${label} must be HALT, WARN, MARK_RAN, or CONTINUE`, EXIT_VALIDATION);
}

function parseRollback(node: Node | null, file: string, counter: LineCounter): Change[] {
  if (!isSeq(node) || node.items.length === 0) {
    throw new BsonlogError(
      `${location(file, counter, node)}: rollback must be a non-empty sequence of changes`,
      EXIT_VALIDATION,
    );
  }
  return node.items.map((item) => parseChange(expectNode(item, file), file, counter));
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
  switch (operation.key) {
    case "createCollection":
      return {
        type: "createCollection",
        collectionName: collectionName(fieldMap(operation.value, COLLECTION_KEYS, file, counter).get("collectionName") ?? null, file, counter),
      };
    case "createIndex":
      return parseCreateIndex(operation.value, file, counter);
    case "dropCollection":
      return {
        type: "dropCollection",
        collectionName: collectionName(fieldMap(operation.value, COLLECTION_KEYS, file, counter).get("collectionName") ?? null, file, counter),
      };
    case "dropIndex":
      return parseDropIndex(operation.value, file, counter);
    case "collectionValidator":
      return parseValidator(operation.value, file, counter);
    case "renameCollection":
      return parseRename(operation.value, file, counter);
    case "runCommand":
      return parseRunCommand(operation.value, file, counter);
    case "insert":
      return parseInsert(operation.value, file, counter);
    case "update":
      return parseUpdate(operation.value, file, counter);
    case "updatePipeline":
      return parseUpdatePipeline(operation.value, file, counter);
    case "delete":
      return parseDelete(operation.value, file, counter);
    case "native":
      return parseNative(operation.value, file, counter);
    default:
      throw new BsonlogError(
        `${location(file, counter, operation.keyNode)}: unknown change ${operation.key}`,
        EXIT_VALIDATION,
      );
  }
}

function parseCreateIndex(node: Node | null, file: string, counter: LineCounter): CreateIndexChange {
  const fields = fieldMap(node, INDEX_KEYS, file, counter);
  return {
    type: "createIndex",
    collectionName: collectionName(fields.get("collectionName") ?? null, file, counter),
    keys: indexKeys(fields.get("keys") ?? null, file, counter),
    options: indexOptions(fields.get("options") ?? null, file, counter),
  };
}

function parseDropIndex(node: Node | null, file: string, counter: LineCounter): Change {
  const fields = fieldMap(node, new Set(["collectionName", "indexName"]), file, counter);
  return {
    type: "dropIndex",
    collectionName: collectionName(fields.get("collectionName") ?? null, file, counter),
    indexName: requiredString(fields.get("indexName") ?? null, file, counter, "indexName"),
  };
}

function parseValidator(node: Node | null, file: string, counter: LineCounter): Change {
  const allowed = new Set(["collectionName", "validator", "validationLevel", "validationAction"]);
  const fields = fieldMap(node, allowed, file, counter);
  const validator = asJsonObject(fields.get("validator") ?? null, file, counter, "validator");
  const change: {
    type: "collectionValidator";
    collectionName: string;
    validator: JsonObject;
    validationLevel?: "off" | "strict" | "moderate";
    validationAction?: "error" | "warn";
  } = {
    type: "collectionValidator",
    collectionName: collectionName(fields.get("collectionName") ?? null, file, counter),
    validator,
  };
  if (fields.has("validationLevel")) {
    const level = requiredString(fields.get("validationLevel") ?? null, file, counter, "validationLevel");
    if (!LEVELS.has(level)) {
      throw new BsonlogError(`${location(file, counter, fields.get("validationLevel") ?? null)}: invalid validationLevel`, EXIT_VALIDATION);
    }
    change.validationLevel = level as "off" | "strict" | "moderate";
  }
  if (fields.has("validationAction")) {
    const action = requiredString(fields.get("validationAction") ?? null, file, counter, "validationAction");
    if (!ACTIONS.has(action)) {
      throw new BsonlogError(`${location(file, counter, fields.get("validationAction") ?? null)}: invalid validationAction`, EXIT_VALIDATION);
    }
    change.validationAction = action as "error" | "warn";
  }
  return change;
}

function parseRename(node: Node | null, file: string, counter: LineCounter): Change {
  const fields = fieldMap(node, new Set(["collectionName", "newName"]), file, counter);
  return {
    type: "renameCollection",
    collectionName: collectionName(fields.get("collectionName") ?? null, file, counter),
    newName: collectionName(fields.get("newName") ?? null, file, counter),
  };
}

function parseRunCommand(node: Node | null, file: string, counter: LineCounter): Change {
  const fields = fieldMap(node, new Set(["command", "collectionName", "arguments"]), file, counter);
  const command = requiredString(fields.get("command") ?? null, file, counter, "command");
  if (!isRunCommand(command)) {
    throw new BsonlogError(
      `${location(file, counter, fields.get("command") ?? null)}: runCommand ${command} is not allowlisted`,
      EXIT_VALIDATION,
    );
  }
  const needsCollection = command === "collStats" || command === "listIndexes";
  if (needsCollection && !fields.has("collectionName")) {
    throw new BsonlogError(
      `${location(file, counter, node)}: ${command} requires collectionName`,
      EXIT_VALIDATION,
    );
  }
  const change: {
    type: "runCommand";
    command: RunCommandName;
    collectionName?: string;
    arguments: JsonObject;
  } = {
    type: "runCommand",
    command,
    arguments: fields.has("arguments")
      ? asJsonObject(fields.get("arguments") ?? null, file, counter, "arguments")
      : {},
  };
  if (fields.has("collectionName")) {
    change.collectionName = collectionName(fields.get("collectionName") ?? null, file, counter);
  }
  return change;
}

function parseInsert(node: Node | null, file: string, counter: LineCounter): Change {
  const fields = fieldMap(node, new Set(["collectionName", "documents"]), file, counter);
  const documentsNode = fields.get("documents") ?? null;
  if (!isSeq(documentsNode) || documentsNode.items.length === 0) {
    throw new BsonlogError(`${location(file, counter, documentsNode)}: documents must be a non-empty sequence`, EXIT_VALIDATION);
  }
  const documents = documentsNode.items.map((item) => asJsonObject(expectNode(item, file), file, counter, "document"));
  return {
    type: "insert",
    collectionName: collectionName(fields.get("collectionName") ?? null, file, counter),
    documents,
  };
}

function parseUpdate(node: Node | null, file: string, counter: LineCounter): Change {
  const fields = fieldMap(node, new Set(["collectionName", "filter", "update", "many"]), file, counter);
  return {
    type: "update",
    collectionName: collectionName(fields.get("collectionName") ?? null, file, counter),
    filter: asJsonObject(fields.get("filter") ?? null, file, counter, "filter"),
    update: asJsonObject(fields.get("update") ?? null, file, counter, "update"),
    many: fields.has("many") ? requiredBoolean(fields.get("many") ?? null, file, counter, "many") : false,
  };
}

function parseUpdatePipeline(node: Node | null, file: string, counter: LineCounter): Change {
  const fields = fieldMap(node, new Set(["collectionName", "filter", "pipeline", "many"]), file, counter);
  const pipelineNode = fields.get("pipeline") ?? null;
  const raw = pipelineNode === null ? null : pipelineNode.toJSON();
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new BsonlogError(`${location(file, counter, pipelineNode)}: pipeline must be a non-empty sequence`, EXIT_VALIDATION);
  }
  const allowed = new Set<string>(UPDATE_PIPELINE_STAGES);
  const pipeline = raw.map((stage) => {
    const value = expectJson(stage, file, counter, pipelineNode, "pipeline");
    if (!isJsonObject(value)) {
      throw new BsonlogError(`${location(file, counter, pipelineNode)}: pipeline stage must be a map`, EXIT_VALIDATION);
    }
    const keys = Object.keys(value);
    const stageName = keys[0];
    if (keys.length !== 1 || stageName === undefined || !allowed.has(stageName)) {
      throw new BsonlogError(
        `${location(file, counter, pipelineNode)}: pipeline stage ${stageName ?? "(empty)"} is not allowed`,
        EXIT_VALIDATION,
      );
    }
    return value;
  });
  return {
    type: "updatePipeline",
    collectionName: collectionName(fields.get("collectionName") ?? null, file, counter),
    filter: asJsonObject(fields.get("filter") ?? null, file, counter, "filter"),
    pipeline,
    many: fields.has("many") ? requiredBoolean(fields.get("many") ?? null, file, counter, "many") : true,
  };
}

function parseNative(node: Node | null, file: string, counter: LineCounter): Change {
  const fields = fieldMap(node, new Set(["executor", "path", "script", "timeoutMs"]), file, counter);
  const executor = requiredString(fields.get("executor") ?? null, file, counter, "executor");
  if (executor !== "mongosh") {
    throw new BsonlogError(
      `${location(file, counter, fields.get("executor") ?? null)}: executor must be mongosh`,
      EXIT_VALIDATION,
    );
  }
  const hasPath = fields.has("path");
  const hasScript = fields.has("script");
  if (hasPath === hasScript) {
    throw new BsonlogError(
      `${location(file, counter, node)}: native requires path or script`,
      EXIT_VALIDATION,
    );
  }
  const timeoutNode = fields.get("timeoutMs") ?? null;
  if (timeoutNode === null || !isScalar(timeoutNode) || typeof timeoutNode.value !== "number" || timeoutNode.value <= 0) {
    throw new BsonlogError(`${location(file, counter, timeoutNode)}: timeoutMs must be a positive number`, EXIT_VALIDATION);
  }
  return {
    type: "native",
    executor: "mongosh",
    timeoutMs: timeoutNode.value,
    ...(hasPath ? { path: requiredString(fields.get("path") ?? null, file, counter, "path") } : {}),
    ...(hasScript ? { script: requiredString(fields.get("script") ?? null, file, counter, "script") } : {}),
  };
}

function parseDelete(node: Node | null, file: string, counter: LineCounter): Change {
  const fields = fieldMap(node, new Set(["collectionName", "filter", "many"]), file, counter);
  return {
    type: "delete",
    collectionName: collectionName(fields.get("collectionName") ?? null, file, counter),
    filter: asJsonObject(fields.get("filter") ?? null, file, counter, "filter"),
    many: fields.has("many") ? requiredBoolean(fields.get("many") ?? null, file, counter, "many") : false,
  };
}

function isRunCommand(value: string): value is RunCommandName {
  for (const command of RUN_COMMANDS) {
    if (command === value) {
      return true;
    }
  }
  return false;
}

function fieldMap(
  node: Node | null,
  allowed: Set<string>,
  file: string,
  counter: LineCounter,
): Map<string, Node | null> {
  const map = asMap(node, file, counter, "change");
  return knownFields(map, allowed, file, counter);
}

function indexKeys(node: Node | null, file: string, counter: LineCounter): Record<string, 1 | -1> {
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

function indexOptions(node: Node | null, file: string, counter: LineCounter): { unique?: boolean; name?: string } {
  if (node === null) {
    return {};
  }
  const map = asMap(node, file, counter, "options");
  const fields = knownFields(map, INDEX_OPTION_KEYS, file, counter);
  const options: { unique?: boolean; name?: string } = {};
  if (fields.has("unique")) {
    const unique = fields.get("unique") ?? null;
    if (!isScalar(unique) || typeof unique.value !== "boolean") {
      throw new BsonlogError(`${location(file, counter, unique)}: unique must be a boolean`, EXIT_VALIDATION);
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
    throw new BsonlogError(`${location(file, counter, node)}: collection name ${name} is reserved`, EXIT_VALIDATION);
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
      throw new BsonlogError(`${location(file, counter, entry.keyNode)}: unknown key ${entry.key}`, EXIT_VALIDATION);
    }
    fields.set(entry.key, entry.value);
  }
  for (const key of allowed) {
    if (
      key === "options" ||
      key === "arguments" ||
      key === "collectionName" ||
      key === "many" ||
      key === "validationLevel" ||
      key === "validationAction" ||
      key === "path" ||
      key === "script"
    ) {
      continue;
    }
    if (!fields.has(key)) {
      throw new BsonlogError(`${location(file, counter, map)}: missing ${key}`, EXIT_VALIDATION);
    }
  }
  return fields;
}

function stringList(node: Node | null, file: string, counter: LineCounter, label: string): string[] {
  if (isSeq(node)) {
    return node.items.map((item) => requiredString(expectNode(item, file), file, counter, label));
  }
  return requiredString(node, file, counter, label)
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function requiredBoolean(
  node: Node | null | undefined,
  file: string,
  counter: LineCounter,
  label: string,
): boolean {
  if (node === undefined || node === null || !isScalar(node) || typeof node.value !== "boolean") {
    throw new BsonlogError(`${location(file, counter, node ?? null)}: ${label} must be a boolean`, EXIT_VALIDATION);
  }
  return node.value;
}

function requiredString(
  node: Node | null | undefined,
  file: string,
  counter: LineCounter,
  label: string,
): string {
  if (node === undefined || node === null || !isScalar(node) || typeof node.value !== "string" || node.value.trim() === "") {
    throw new BsonlogError(`${location(file, counter, node ?? null)}: ${label} must be a non-empty string`, EXIT_VALIDATION);
  }
  return node.value;
}

function asJsonObject(node: Node | null, file: string, counter: LineCounter, label: string): JsonObject {
  const value = expectJson(node === null ? null : node.toJSON(), file, counter, node, label);
  if (!isJsonObject(value)) {
    throw new BsonlogError(`${location(file, counter, node)}: ${label} must be a map`, EXIT_VALIDATION);
  }
  return value;
}

function isJsonObject(value: JsonValue): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function expectJson(
  value: unknown,
  file: string,
  counter: LineCounter,
  node: Node | null,
  label: string,
): JsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new BsonlogError(`${location(file, counter, node)}: ${label} must be finite`, EXIT_VALIDATION);
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => expectJson(item, file, counter, node, label));
  }
  if (typeof value === "object") {
    const source = value as Record<string, unknown>;
    const object: { [key: string]: JsonValue } = {};
    for (const key of Object.keys(source)) {
      object[key] = expectJson(source[key], file, counter, node, label);
    }
    return object;
  }
  throw new BsonlogError(`${location(file, counter, node)}: ${label} has an unsupported value`, EXIT_VALIDATION);
}

function asMap(node: Node | null, file: string, counter: LineCounter, label: string): YAMLMap {
  if (node === null || !isMap(node)) {
    throw new BsonlogError(`${location(file, counter, node)}: ${label} must be a map`, EXIT_VALIDATION);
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
      throw new BsonlogError(`${location(file, counter, keyNode)}: map keys must be strings`, EXIT_VALIDATION);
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
