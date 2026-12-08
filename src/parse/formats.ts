import { stringify } from "yaml";
import { BsonlogError, EXIT_VALIDATION } from "../errors.js";

export function jsonTextToYaml(text: string, file: string): string {
  let value: unknown;
  try {
    value = parseJson(text);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new BsonlogError(`${file}: invalid JSON: ${message}`, EXIT_VALIDATION);
  }
  return stringify(value);
}

export function xmlTextToYaml(text: string, file: string): string {
  const root = parseXml(text, file);
  if (root.name !== "databaseChangeLog") {
    throw new BsonlogError(`${file}: root element must be databaseChangeLog`, EXIT_VALIDATION);
  }
  return stringify({ databaseChangeLog: root.children.map((child) => xmlEntry(child, file)) });
}

export function formattedTextToYaml(text: string, file: string): string {
  const lines = text.split(/\r?\n/);
  const header = lines.findIndex((line) => line.trim() === "//liquibase formatted mongodb");
  if (header === -1) {
    throw new BsonlogError(
      `${file}:1:1: formatted changelog requires //liquibase formatted mongodb`,
      EXIT_VALIDATION,
    );
  }
  const entries: Record<string, unknown>[] = [];
  let current: ChangesetDraft | undefined;
  for (let index = header + 1; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("//comment ")) {
      if (current !== undefined && trimmed.startsWith("//comment ")) {
        current.comment = trimmed.slice("//comment ".length);
      }
      continue;
    }
    const changeset = /^\/\/changeset\s+(\S+):(\S+)\s*$/.exec(trimmed);
    if (changeset !== null) {
      if (current !== undefined) {
        entries.push(draftToEntry(current));
      }
      current = {
        author: changeset[1] ?? "",
        id: changeset[2] ?? "",
        changes: [],
        rollback: [],
      };
      continue;
    }
    if (current === undefined) {
      throw new BsonlogError(`${file}:${String(index + 1)}:1: statement is outside a changeset`, EXIT_VALIDATION);
    }
    const rollback = /^\/\/rollback\s+(db\..+)$/.exec(trimmed);
    if (rollback !== null) {
      current.rollback.push(parseStatement(rollback[1] ?? "", file, index + 1));
      continue;
    }
    if (trimmed.startsWith("//dbms ")) {
      current.dbms = trimmed.slice("//dbms ".length).trim();
      continue;
    }
    if (trimmed.startsWith("//contexts ")) {
      current.contexts = splitList(trimmed.slice("//contexts ".length));
      continue;
    }
    if (trimmed.startsWith("//labels ")) {
      current.labels = splitList(trimmed.slice("//labels ".length));
      continue;
    }
    if (trimmed === "//runAlways true" || trimmed === "//runAlways false") {
      current.runAlways = trimmed.endsWith("true");
      continue;
    }
    if (trimmed === "//runOnChange true" || trimmed === "//runOnChange false") {
      current.runOnChange = trimmed.endsWith("true");
      continue;
    }
    if (trimmed.startsWith("//")) {
      throw new BsonlogError(`${file}:${String(index + 1)}:1: unsupported formatted header`, EXIT_VALIDATION);
    }
    current.changes.push(parseStatement(trimmed, file, index + 1));
  }
  if (current !== undefined) {
    entries.push(draftToEntry(current));
  }
  if (entries.length === 0) {
    throw new BsonlogError(`${file}:1:1: databaseChangeLog is empty`, EXIT_VALIDATION);
  }
  return stringify({ databaseChangeLog: entries });
}

interface ChangesetDraft {
  id: string;
  author: string;
  changes: Record<string, unknown>[];
  rollback: Record<string, unknown>[];
  comment?: string;
  dbms?: string;
  contexts?: string[];
  labels?: string[];
  runAlways?: boolean;
  runOnChange?: boolean;
}

function draftToEntry(draft: ChangesetDraft): Record<string, unknown> {
  const body: Record<string, unknown> = {
    id: draft.id,
    author: draft.author,
    changes: draft.changes,
  };
  if (draft.comment !== undefined) {
    body["comment"] = draft.comment;
  }
  if (draft.dbms !== undefined) {
    body["dbms"] = draft.dbms;
  }
  if (draft.contexts !== undefined) {
    body["contexts"] = draft.contexts;
  }
  if (draft.labels !== undefined) {
    body["labels"] = draft.labels;
  }
  if (draft.runAlways !== undefined) {
    body["runAlways"] = draft.runAlways;
  }
  if (draft.runOnChange !== undefined) {
    body["runOnChange"] = draft.runOnChange;
  }
  if (draft.rollback.length > 0) {
    body["rollback"] = draft.rollback;
  }
  return { changeSet: body };
}

function parseStatement(statement: string, file: string, line: number): Record<string, unknown> {
  const create = /^db\.createCollection\("([^"]+)"\)$/.exec(statement);
  if (create !== null) {
    return { createCollection: { collectionName: create[1] } };
  }
  const drop = /^db\.dropCollection\("([^"]+)"\)$/.exec(statement);
  if (drop !== null) {
    return { dropCollection: { collectionName: drop[1] } };
  }
  const index = /^db\.(?:getCollection\("([^"]+)"\)|([A-Za-z_][A-Za-z0-9_]*))\.createIndex\((.*)\)$/.exec(
    statement,
  );
  if (index !== null) {
    const collectionName = index[1] ?? index[2];
    const objects = jsonObjects(index[3] ?? "", file, line);
    const keys = objects[0];
    const options = objects[1] ?? {};
    if (collectionName === undefined || !isObject(keys) || !isObject(options)) {
      throw new BsonlogError(`${file}:${String(line)}:1: invalid createIndex statement`, EXIT_VALIDATION);
    }
    return { createIndex: { collectionName, keys, options } };
  }
  const dropIndex = /^db\.(?:getCollection\("([^"]+)"\)|([A-Za-z_][A-Za-z0-9_]*))\.dropIndex\("([^"]+)"\)$/.exec(
    statement,
  );
  if (dropIndex !== null) {
    const collectionName = dropIndex[1] ?? dropIndex[2];
    return { dropIndex: { collectionName, indexName: dropIndex[3] } };
  }
  const command = /^db\.runCommand\((.*)\)$/.exec(statement);
  if (command !== null) {
    const objects = jsonObjects(command[1] ?? "", file, line);
    const body = objects[0];
    if (!isObject(body)) {
      throw new BsonlogError(`${file}:${String(line)}:1: runCommand requires a JSON object`, EXIT_VALIDATION);
    }
    const names = Object.keys(body);
    const name = names[0];
    if (name === undefined) {
      throw new BsonlogError(`${file}:${String(line)}:1: runCommand object is empty`, EXIT_VALIDATION);
    }
    const argumentValue = body[name];
    const collectionName = typeof argumentValue === "string" ? argumentValue : undefined;
    const args: Record<string, unknown> = {};
    for (const key of names.slice(1)) {
      args[key] = body[key];
    }
    return {
      runCommand: {
        command: name,
        ...(collectionName !== undefined ? { collectionName } : {}),
        arguments: args,
      },
    };
  }
  throw new BsonlogError(
    `${file}:${String(line)}:1: unsupported formatted statement. Parsing does not execute JavaScript.`,
    EXIT_VALIDATION,
  );
}

function jsonObjects(source: string, file: string, line: number): unknown[] {
  const values: unknown[] = [];
  let index = 0;
  while (index < source.length) {
    if (source[index] === "{") {
      const end = matchBrace(source, index);
      try {
        values.push(parseJson(source.slice(index, end + 1)));
      } catch {
        throw new BsonlogError(`${file}:${String(line)}:1: invalid JSON in statement`, EXIT_VALIDATION);
      }
      index = end + 1;
      continue;
    }
    index += 1;
  }
  return values;
}

function matchBrace(source: string, start: number): number {
  let depth = 0;
  let quote = false;
  for (let index = start; index < source.length; index += 1) {
    const char = source[index];
    if (char === '"' && source[index - 1] !== "\\") {
      quote = !quote;
    }
    if (quote) {
      continue;
    }
    if (char === "{") {
      depth += 1;
    }
    if (char === "}") {
      depth -= 1;
      if (depth === 0) {
        return index;
      }
    }
  }
  return source.length - 1;
}

function splitList(value: string): string[] {
  return value
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

interface XmlNode {
  name: string;
  attrs: Record<string, string>;
  children: XmlNode[];
}

function parseXml(text: string, file: string): XmlNode {
  const source = text.replace(/<\?[\s\S]*?\?>/g, "").replace(/<!--[\s\S]*?-->/g, "").trim();
  const [node, index] = readElement(source, 0, file);
  if (source.slice(index).trim() !== "") {
    throw new BsonlogError(`${file}: trailing XML after the root element`, EXIT_VALIDATION);
  }
  return node;
}

function readElement(source: string, start: number, file: string): [XmlNode, number] {
  if (source[start] !== "<") {
    throw new BsonlogError(`${file}: expected an XML element`, EXIT_VALIDATION);
  }
  const close = source.indexOf(">", start);
  if (close === -1) {
    throw new BsonlogError(`${file}: unclosed XML tag`, EXIT_VALIDATION);
  }
  const raw = source.slice(start + 1, close).trim();
  const selfClosing = raw.endsWith("/");
  const body = selfClosing ? raw.slice(0, -1).trim() : raw;
  const space = body.search(/\s/);
  const name = space === -1 ? body : body.slice(0, space);
  const attrText = space === -1 ? "" : body.slice(space);
  if (!/^[A-Za-z_][A-Za-z0-9_-]*$/.test(name)) {
    throw new BsonlogError(`${file}: invalid XML element`, EXIT_VALIDATION);
  }
  const node: XmlNode = { name, attrs: readAttrs(attrText, file), children: [] };
  if (selfClosing) {
    return [node, close + 1];
  }
  let index = close + 1;
  while (index < source.length) {
    while (source[index] !== undefined && /\s/.test(source[index] ?? "")) {
      index += 1;
    }
    if (source.startsWith(`</${name}>`, index)) {
      return [node, index + name.length + 3];
    }
    const [child, next] = readElement(source, index, file);
    node.children.push(child);
    index = next;
  }
  throw new BsonlogError(`${file}: missing end tag ${name}`, EXIT_VALIDATION);
}

function readAttrs(text: string, file: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const pattern = /([A-Za-z_][A-Za-z0-9_-]*)\s*=\s*"([^"]*)"/g;
  let matched = pattern.exec(text);
  while (matched !== null) {
    const key = matched[1];
    const value = matched[2];
    if (key !== undefined && value !== undefined) {
      attrs[key] = decodeXml(value);
    }
    matched = pattern.exec(text);
  }
  const leftover = text.replace(pattern, "").trim();
  if (leftover !== "") {
    throw new BsonlogError(`${file}: invalid XML attribute`, EXIT_VALIDATION);
  }
  return attrs;
}

function decodeXml(value: string): string {
  return value
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

function xmlEntry(node: XmlNode, file: string): Record<string, unknown> {
  if (node.name === "include") {
    const fileName = node.attrs["file"];
    if (fileName === undefined) {
      throw new BsonlogError(`${file}: include requires file`, EXIT_VALIDATION);
    }
    return { include: { file: fileName } };
  }
  if (node.name === "includeAll") {
    const path = node.attrs["path"];
    if (path === undefined) {
      throw new BsonlogError(`${file}: includeAll requires path`, EXIT_VALIDATION);
    }
    return { includeAll: { path } };
  }
  if (node.name !== "changeSet") {
    throw new BsonlogError(`${file}: unsupported XML element ${node.name}`, EXIT_VALIDATION);
  }
  const id = node.attrs["id"];
  const author = node.attrs["author"];
  if (id === undefined || author === undefined) {
    throw new BsonlogError(`${file}: changeSet requires id and author`, EXIT_VALIDATION);
  }
  const changes: Record<string, unknown>[] = [];
  let rollback: Record<string, unknown>[] | undefined;
  for (const child of node.children) {
    if (child.name === "rollback") {
      rollback = child.children.map((item) => xmlChange(item, file));
      continue;
    }
    changes.push(xmlChange(child, file));
  }
  const body: Record<string, unknown> = { id, author, changes };
  copyAttr(body, node, "comment");
  copyAttr(body, node, "dbms");
  if (node.attrs["contexts"] !== undefined) {
    body["contexts"] = splitList(node.attrs["contexts"]);
  }
  if (node.attrs["labels"] !== undefined) {
    body["labels"] = splitList(node.attrs["labels"]);
  }
  if (node.attrs["runAlways"] !== undefined) {
    body["runAlways"] = node.attrs["runAlways"] === "true";
  }
  if (node.attrs["runOnChange"] !== undefined) {
    body["runOnChange"] = node.attrs["runOnChange"] === "true";
  }
  if (rollback !== undefined) {
    body["rollback"] = rollback;
  }
  return { changeSet: body };
}

function copyAttr(body: Record<string, unknown>, node: XmlNode, key: string): void {
  const value = node.attrs[key];
  if (value !== undefined) {
    body[key] = value;
  }
}

function xmlChange(node: XmlNode, file: string): Record<string, unknown> {
  if (node.name === "createCollection" || node.name === "dropCollection") {
    return { [node.name]: { collectionName: requiredAttr(node, "collectionName", file) } };
  }
  if (node.name === "createIndex") {
    const keys: Record<string, number> = {};
    for (const child of node.children) {
      if (child.name !== "key") {
        throw new BsonlogError(`${file}: createIndex children must be key elements`, EXIT_VALIDATION);
      }
      const field = requiredAttr(child, "field", file);
      const direction = requiredAttr(child, "direction", file);
      keys[field] = Number(direction);
    }
    const options: Record<string, unknown> = {};
    if (node.attrs["unique"] !== undefined) {
      options["unique"] = node.attrs["unique"] === "true";
    }
    if (node.attrs["name"] !== undefined) {
      options["name"] = node.attrs["name"];
    }
    return {
      createIndex: {
        collectionName: requiredAttr(node, "collectionName", file),
        keys,
        options,
      },
    };
  }
  if (node.name === "dropIndex") {
    return {
      dropIndex: {
        collectionName: requiredAttr(node, "collectionName", file),
        indexName: requiredAttr(node, "indexName", file),
      },
    };
  }
  if (node.name === "renameCollection") {
    return {
      renameCollection: {
        collectionName: requiredAttr(node, "collectionName", file),
        newName: requiredAttr(node, "newName", file),
      },
    };
  }
  if (node.name === "runCommand") {
    return {
      runCommand: {
        command: requiredAttr(node, "command", file),
        ...(node.attrs["collectionName"] !== undefined
          ? { collectionName: node.attrs["collectionName"] }
          : {}),
        arguments: node.attrs["arguments"] !== undefined ? parseJson(node.attrs["arguments"]) : {},
      },
    };
  }
  if (node.name === "insert" || node.name === "update" || node.name === "delete" || node.name === "collectionValidator") {
    throw new BsonlogError(
      `${file}: XML does not represent ${node.name}. Use YAML or JSON for that change.`,
      EXIT_VALIDATION,
    );
  }
  throw new BsonlogError(`${file}: unsupported XML change ${node.name}`, EXIT_VALIDATION);
}

function requiredAttr(node: XmlNode, key: string, file: string): string {
  const value = node.attrs[key];
  if (value === undefined || value.trim() === "") {
    throw new BsonlogError(`${file}: ${node.name} requires ${key}`, EXIT_VALIDATION);
  }
  return value;
}

function parseJson(text: string): unknown {
  return JSON.parse(text) as unknown;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
