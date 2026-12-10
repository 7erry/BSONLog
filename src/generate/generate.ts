import { stringify } from "yaml";
import type { Db, Document } from "mongodb";
import type { Change, JsonObject, JsonValue } from "../model/changeset.js";

export interface GenerateOptions {
  readonly collection?: string | undefined;
  readonly all?: boolean | undefined;
  readonly sample?: number | undefined;
}

export interface GeneratedSchema {
  readonly collection: string;
  readonly validator: JsonObject | null;
  readonly inferredSchema: JsonObject | null;
  readonly indexes: ReadonlyArray<{
    readonly name: string;
    readonly keys: Readonly<Record<string, number>>;
    readonly unique: boolean;
  }>;
}

export interface GenerateReport {
  readonly schemas: readonly GeneratedSchema[];
  readonly changelog: string;
  readonly unsupported: readonly string[];
}

const CONTROL = new Set(["bsonlogChangeLog", "bsonlogLock", "bsonlogStream", "bsonlogAudit"]);

function isSystemCollection(name: string): boolean {
  return name.startsWith("system.");
}

export async function generateFromDatabase(
  db: Db,
  options: GenerateOptions,
): Promise<GenerateReport> {
  const schemas: GeneratedSchema[] = [];
  const unsupported: string[] = [];
  const sampleSize = options.sample ?? 100;

  const collections = await listTargetCollections(db, options, unsupported);

  for (const name of collections) {
    const schema = await generateCollectionSchema(db, name, sampleSize, unsupported);
    if (schema !== null) {
      schemas.push(schema);
    }
  }

  const changelog = generateChangelog(schemas);
  return { schemas, changelog, unsupported };
}

async function listTargetCollections(db: Db, options: GenerateOptions, unsupported: string[]): Promise<string[]> {
  if (options.collection !== undefined) {
    const name = options.collection;
    if (CONTROL.has(name)) {
      unsupported.push(`${name} is an internal BSONLog collection and cannot be generated`);
      return [];
    }
    if (isSystemCollection(name)) {
      unsupported.push(`${name} is a MongoDB system collection and cannot be generated`);
      return [];
    }
    const info = await db.listCollections({ name }, { nameOnly: false }).toArray();
    const entry = info[0];
    if (entry === undefined) {
      unsupported.push(`collection ${name} not found`);
      return [];
    }
    const entryRecord = entry as unknown as Record<string, unknown>;
    const type = typeof entryRecord["type"] === "string" ? entryRecord["type"] : "collection";
    if (type === "view") {
      unsupported.push(`view ${name} is not representable`);
      return [];
    }
    if (type === "timeseries") {
      unsupported.push(`time-series collection ${name} is not representable`);
      return [];
    }
    const entryOptions = isRecord(entryRecord["options"]) ? entryRecord["options"] : {};
    if (entryOptions["timeseries"] !== undefined) {
      unsupported.push(`time-series collection ${name} is not representable`);
      return [];
    }
    if (entryOptions["capped"] === true) {
      unsupported.push(`capped collection ${name} is not representable`);
      return [];
    }
    return [name];
  }

  const listed = await db.listCollections({}, { nameOnly: false }).toArray();
  const result: string[] = [];
  const seenTimeSeries = new Set<string>();

  for (const entry of listed) {
    const name = typeof entry["name"] === "string" ? entry["name"] : "";
    if (name === "" || CONTROL.has(name) || isSystemCollection(name)) {
      continue;
    }
    const entryRecord = entry as unknown as Record<string, unknown>;
    const type = typeof entryRecord["type"] === "string" ? entryRecord["type"] : "collection";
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
    const entryOptions = isRecord(entryRecord["options"]) ? entryRecord["options"] : {};
    if (entryOptions["timeseries"] !== undefined) {
      if (!seenTimeSeries.has(name)) {
        seenTimeSeries.add(name);
        unsupported.push(`time-series collection ${name} is not representable`);
      }
      continue;
    }
    if (entryOptions["capped"] === true) {
      unsupported.push(`capped collection ${name} is not representable`);
      continue;
    }
    result.push(name);
  }

  return result.sort();
}

async function generateCollectionSchema(
  db: Db,
  name: string,
  sampleSize: number,
  unsupported: string[],
): Promise<GeneratedSchema | null> {
  const info = await db.listCollections({ name }, { nameOnly: false }).toArray();
  const entry = info[0];
  if (entry === undefined) {
    unsupported.push(`collection ${name} not found`);
    return null;
  }

  const entryRecord = entry as unknown as Record<string, unknown>;
  const type = typeof entryRecord["type"] === "string" ? entryRecord["type"] : "collection";
  if (type !== "collection") {
    unsupported.push(`${type} ${name} is not a collection`);
    return null;
  }

  const options = isRecord(entryRecord["options"]) ? entryRecord["options"] : {};
  if (options["capped"] === true) {
    unsupported.push(`capped collection ${name} is not representable`);
    return null;
  }
  if (options["collation"] !== undefined) {
    unsupported.push(`collation on collection ${name} is not representable`);
  }

  const validator = jsonObjectOrNull(options["validator"]);
  let inferredSchema: JsonObject | null = null;

  if (validator === null) {
    inferredSchema = await inferSchemaFromSample(db, name, sampleSize);
  }

  const indexes = await readIndexes(db, name, unsupported);

  return { collection: name, validator, inferredSchema, indexes };
}

async function inferSchemaFromSample(
  db: Db,
  collectionName: string,
  sampleSize: number,
): Promise<JsonObject | null> {
  const docs = await db.collection(collectionName).find({}).limit(sampleSize).toArray();
  if (docs.length === 0) {
    return null;
  }

  const properties: Record<string, JsonObject> = {};
  const required = new Set<string>();
  const fieldCounts: Record<string, number> = {};

  for (const doc of docs) {
    for (const [key, value] of Object.entries(doc)) {
      fieldCounts[key] = (fieldCounts[key] ?? 0) + 1;
      const existing = properties[key];
      const inferred = inferFieldType(value);
      if (existing === undefined) {
        properties[key] = inferred;
      } else {
        properties[key] = mergeTypes(existing, inferred);
      }
    }
  }

  for (const [key, count] of Object.entries(fieldCounts)) {
    if (count === docs.length) {
      required.add(key);
    }
  }

  return {
    bsonType: "object",
    properties: properties as JsonObject,
    required: [...required].sort() as unknown as JsonValue,
  };
}

function inferFieldType(value: unknown): JsonObject {
  if (value === null) {
    return { bsonType: "null" };
  }
  if (typeof value === "string") {
    return { bsonType: "string" };
  }
  if (typeof value === "number") {
    return Number.isInteger(value) ? { bsonType: "int" } : { bsonType: "double" };
  }
  if (typeof value === "boolean") {
    return { bsonType: "bool" };
  }
  if (value instanceof Date) {
    return { bsonType: "date" };
  }
  if (Array.isArray(value)) {
    if (value.length === 0) {
      return { bsonType: "array" };
    }
    const itemTypes = value.map(inferFieldType);
    const merged = itemTypes.reduce(mergeTypes, itemTypes[0] ?? { bsonType: "null" });
    return { bsonType: "array", items: merged as JsonValue };
  }
  if (isObjectId(value)) {
    return { bsonType: "objectId" };
  }
  if (isRecord(value)) {
    const nestedProps: Record<string, JsonObject> = {};
    for (const [k, v] of Object.entries(value)) {
      nestedProps[k] = inferFieldType(v);
    }
    return { bsonType: "object", properties: nestedProps as JsonObject };
  }
  return { bsonType: "string" };
}

function mergeTypes(a: JsonObject, b: JsonObject): JsonObject {
  const aType = a["bsonType"];
  const bType = b["bsonType"];

  if (aType === bType) {
    if (aType === "object" && isRecord(a["properties"]) && isRecord(b["properties"])) {
      const merged: Record<string, JsonObject> = { ...a["properties"] as Record<string, JsonObject> };
      for (const [key, value] of Object.entries(b["properties"] as Record<string, JsonObject>)) {
        const existing = merged[key];
        merged[key] = existing !== undefined ? mergeTypes(existing, value) : value;
      }
      return { bsonType: "object", properties: merged as JsonObject };
    }
    if (aType === "array" && isRecord(a["items"]) && isRecord(b["items"])) {
      return {
        bsonType: "array",
        items: mergeTypes(a["items"] as JsonObject, b["items"] as JsonObject) as JsonValue,
      };
    }
    return a;
  }

  if (aType === "int" && bType === "double") {
    return { bsonType: "number" };
  }
  if (aType === "double" && bType === "int") {
    return { bsonType: "number" };
  }

  const types = new Set<string>();
  if (Array.isArray(aType)) {
    for (const t of aType) types.add(String(t));
  } else {
    types.add(String(aType));
  }
  if (Array.isArray(bType)) {
    for (const t of bType) types.add(String(t));
  } else {
    types.add(String(bType));
  }

  return { bsonType: [...types].sort() as unknown as JsonValue };
}

async function readIndexes(
  db: Db,
  name: string,
  unsupported: string[],
): Promise<Array<{ name: string; keys: Record<string, number>; unique: boolean }>> {
  const docs = await db.collection(name).listIndexes().toArray();
  const indexes: Array<{ name: string; keys: Record<string, number>; unique: boolean }> = [];

  for (const doc of docs) {
    const indexName = typeof doc["name"] === "string" ? doc["name"] : "";
    if (indexName === "_id_") {
      continue;
    }
    if (doc["collation"] !== undefined) {
      unsupported.push(`index ${name}.${indexName} collation is not representable`);
    }
    if (doc["expireAfterSeconds"] !== undefined) {
      unsupported.push(`index ${name}.${indexName} TTL is not representable`);
    }
    if (doc["partialFilterExpression"] !== undefined) {
      unsupported.push(`index ${name}.${indexName} partial filter is not representable`);
    }

    const keys: Record<string, number> = {};
    const raw = doc["key"];
    if (isRecord(raw)) {
      for (const [field, direction] of Object.entries(raw)) {
        if (typeof direction === "number") {
          keys[field] = direction;
        }
      }
    }

    indexes.push({ name: indexName, keys, unique: doc["unique"] === true });
  }

  return indexes;
}

function generateChangelog(schemas: readonly GeneratedSchema[]): string {
  const entries: Array<{ changeSet: Record<string, unknown> }> = [];
  let index = 1;

  for (const schema of schemas) {
    const changes: Array<Record<string, unknown>> = [];
    const rollback: Array<Record<string, unknown>> = [];

    changes.push({ createCollection: { collectionName: schema.collection } });
    rollback.push({ dropCollection: { collectionName: schema.collection } });

    // Only an existing validator is reproduced. An inferred schema is written to
    // --schema-out only, so the changelog recreates the collection as it exists.
    const validator = schema.validator;
    if (validator !== null) {
      changes.push({
        collectionValidator: {
          collectionName: schema.collection,
          validator: validatorDocument(validator),
          validationLevel: "strict",
          validationAction: "error",
        },
      });
    }

    for (const idx of schema.indexes) {
      const keys: Record<string, 1 | -1> = {};
      for (const [field, direction] of Object.entries(idx.keys)) {
        keys[field] = direction < 0 ? -1 : 1;
      }
      changes.push({
        createIndex: {
          collectionName: schema.collection,
          keys,
          options: { name: idx.name, unique: idx.unique },
        },
      });
    }

    entries.push({
      changeSet: {
        id: `generated-${String(index).padStart(3, "0")}-${schema.collection}`,
        author: "bsonlog-generate",
        comment: `Generated from existing collection ${schema.collection}`,
        changes,
        rollback,
      },
    });
    index++;
  }

  if (entries.length === 0) {
    return "";
  }

  return stringify({ databaseChangeLog: entries });
}

const VALIDATOR_OPERATORS = new Set(["$jsonSchema", "$expr", "$and", "$or", "$nor"]);

// MongoDB stores a validator as a full validator document (e.g. { $jsonSchema: {...} }).
// Wrap only a bare JSON schema.
function validatorDocument(validator: JsonObject): JsonObject {
  const keys = Object.keys(validator);
  if (keys.some((key) => VALIDATOR_OPERATORS.has(key))) {
    return validator;
  }
  return { $jsonSchema: validator };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isObjectId(value: unknown): boolean {
  return isRecord(value) && typeof value["_bsontype"] === "string" && value["_bsontype"] === "ObjectId";
}

function jsonObjectOrNull(value: unknown): JsonObject | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (!isRecord(value)) {
    return null;
  }
  return value as JsonObject;
}
