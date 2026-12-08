import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import os from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MongoServerError, type CreateIndexesOptions, type Db, type Document } from "mongodb";
import { BsonlogError, EXIT_VALIDATION, assertNever } from "../errors.js";
import type { Change, ChangeSet, CreateIndexChange, ExecutionOptions } from "../model/changeset.js";
import { buildPlan, type PlanItem } from "../plan/plan.js";
import { parseChangelog } from "../parse/yaml.js";
import { withDatabase, type ServerInfo } from "../mongo/client.js";
import { ensureLedgerIndex, insertLedger, readLedger, type LedgerOutcome } from "../mongo/ledger.js";
import {
  DEFAULT_LEASE_MS,
  acquireLock,
  releaseLock,
  startHeartbeat,
} from "../mongo/lock.js";

export interface AppliedOutcome {
  readonly id: string;
  readonly outcome: LedgerOutcome | "skipped" | "dry-run";
}

export interface ExistenceCheck {
  readonly id: string;
  readonly operation: string;
  readonly target: string;
  readonly exists: boolean;
}

export interface UpdateReport {
  readonly server: ServerInfo;
  readonly results: readonly AppliedOutcome[];
  readonly checks: readonly ExistenceCheck[];
}

export async function runUpdate(options: ExecutionOptions): Promise<UpdateReport> {
  const changeSets = parseChangelog(options.changelogPath);
  return withDatabase(options.url, options.database, async ({ db, server }) => {
    if (options.dryRun) {
      const applied = await readLedger(db);
      const plan = buildPlan(changeSets, applied);
      assertNoChecksumMismatch(plan);
      const checks: ExistenceCheck[] = [];
      for (const item of plan) {
        if (item.action === "pending") {
          checks.push(...(await existenceChecks(db, item.changeSet)));
        }
      }
      return { server, results: plan.map((item) => dryRunResult(item)), checks };
    }
    const owner = `${os.hostname()}:${String(process.pid)}:${randomUUID()}`;
    await acquireLock(db, owner);
    const stopHeartbeat = startHeartbeat(db, owner, DEFAULT_LEASE_MS);
    try {
      await ensureLedgerIndex(db);
      const applied = await readLedger(db);
      const plan = buildPlan(changeSets, applied);
      assertNoChecksumMismatch(plan);
      const results: AppliedOutcome[] = [];
      for (const item of plan) {
        results.push(await applyPlanItem(db, item, options.changelogPath));
      }
      return { server, results, checks: [] };
    } finally {
      stopHeartbeat();
      await releaseLock(db, owner);
    }
  });
}

async function existenceChecks(db: Db, changeSet: ChangeSet): Promise<ExistenceCheck[]> {
  const checks: ExistenceCheck[] = [];
  for (const change of changeSet.changes) {
    switch (change.type) {
      case "createCollection":
        checks.push({
          id: changeSet.id,
          operation: change.type,
          target: change.collectionName,
          exists: await db.listCollections({ name: change.collectionName }).hasNext(),
        });
        break;
      case "createIndex": {
        const indexes = await listIndexes(db, change.collectionName);
        const name = indexName(change);
        checks.push({
          id: changeSet.id,
          operation: change.type,
          target: name,
          exists: indexes.some((index) => index.name === name),
        });
        break;
      }
      default:
        assertNever(change);
    }
  }
  return checks;
}

function dryRunResult(item: PlanItem): AppliedOutcome {
  switch (item.action) {
    case "pending":
      return { id: item.changeSet.id, outcome: "dry-run" };
    case "applied":
      return { id: item.changeSet.id, outcome: "skipped" };
    case "checksum-mismatch":
      throw checksumError(item);
    default:
      return assertNever(item.action);
  }
}

async function applyPlanItem(db: Db, item: PlanItem, changelogFile: string): Promise<AppliedOutcome> {
  switch (item.action) {
    case "applied":
      return { id: item.changeSet.id, outcome: "skipped" };
    case "checksum-mismatch":
      throw checksumError(item);
    case "pending": {
      const outcome = await applyChangeSet(db, item.changeSet);
      await insertLedger(db, {
        schemaVersion: 1,
        changeSetId: item.changeSet.id,
        author: item.changeSet.author,
        checksum: item.checksum,
        changelogFile,
        executedAt: new Date(),
        outcome,
        toolVersion: readToolVersion(),
        actor: currentActor(),
        error: null,
      });
      return { id: item.changeSet.id, outcome };
    }
    default:
      return assertNever(item.action);
  }
}

async function applyChangeSet(db: Db, changeSet: ChangeSet): Promise<LedgerOutcome> {
  let reconciled = false;
  for (const change of changeSet.changes) {
    const presence = await applyChange(db, changeSet.id, change);
    if (presence === "existed") {
      reconciled = true;
    }
  }
  return reconciled ? "reconciled" : "executed";
}

async function applyChange(
  db: Db,
  changeSetId: string,
  change: Change,
): Promise<"created" | "existed"> {
  switch (change.type) {
    case "createCollection":
      return applyCreateCollection(db, change.collectionName);
    case "createIndex":
      return applyCreateIndex(db, changeSetId, change);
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

interface ListedIndex {
  name: string;
  key: Record<string, number>;
  unique: boolean;
}

async function listIndexes(db: Db, collectionName: string): Promise<ListedIndex[]> {
  const present = await db.listCollections({ name: collectionName }).hasNext();
  if (!present) {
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

function keysMatch(
  existing: Record<string, number>,
  keys: Readonly<Record<string, 1 | -1>>,
): boolean {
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

function checksumError(item: PlanItem): BsonlogError {
  return new BsonlogError(
    `checksum mismatch for changeset ${item.changeSet.id}`,
    EXIT_VALIDATION,
  );
}

function assertNoChecksumMismatch(plan: readonly PlanItem[]): void {
  for (const item of plan) {
    if (item.action === "checksum-mismatch") {
      throw checksumError(item);
    }
  }
}

function currentActor(): string {
  try {
    const name = os.userInfo().username;
    return name.length > 0 ? name : "unknown";
  } catch {
    return "unknown";
  }
}

function readToolVersion(): string {
  const pkgPath = join(dirname(fileURLToPath(import.meta.url)), "../../../package.json");
  const parsed: unknown = JSON.parse(readFileSync(pkgPath, "utf8"));
  if (
    typeof parsed === "object" &&
    parsed !== null &&
    "version" in parsed &&
    typeof parsed.version === "string"
  ) {
    return parsed.version;
  }
  return "0.0.0";
}
