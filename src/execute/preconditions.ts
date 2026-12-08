import type { Db } from "mongodb";
import { BsonlogError, EXIT_VALIDATION, assertNever } from "../errors.js";
import { log } from "../log.js";
import type { ChangeSet, PreconditionAction, PreconditionCheck } from "../model/changeset.js";
import { toDriverDocument } from "./document.js";

export type PreconditionDecision = "run" | "mark-ran" | "skip";

export async function evaluatePreconditions(db: Db, changeSet: ChangeSet): Promise<PreconditionDecision> {
  const preconditions = changeSet.preconditions;
  if (preconditions === undefined) {
    return "run";
  }
  for (const check of preconditions.checks) {
    let passed = false;
    try {
      passed = await runCheck(db, check);
    } catch (error) {
      if (error instanceof BsonlogError) {
        throw error;
      }
      return act(preconditions.onError, changeSet.id, "precondition error");
    }
    if (!passed) {
      const decision = act(preconditions.onFail, changeSet.id, `precondition failed: ${check.type}`);
      if (decision !== "run") {
        return decision;
      }
    }
  }
  return "run";
}

async function runCheck(db: Db, check: PreconditionCheck): Promise<boolean> {
  switch (check.type) {
    case "databaseExists": {
      const listed = await db.admin().command({ listDatabases: 1, nameOnly: true });
      const databases = listed["databases"];
      if (!Array.isArray(databases)) {
        return false;
      }
      return databases.some((entry) => isRecord(entry) && entry["name"] === check.name);
    }
    case "collectionExists":
      return db.listCollections({ name: check.collectionName }).hasNext();
    case "indexExists": {
      const present = await db.listCollections({ name: check.collectionName }).hasNext();
      if (!present) {
        return false;
      }
      const indexes = await db.collection(check.collectionName).listIndexes().toArray();
      return indexes.some((index) => index["name"] === check.indexName);
    }
    case "documentExists": {
      const found = await db.collection(check.collectionName).findOne(toDriverDocument(check.filter));
      return found !== null;
    }
    default:
      return assertNever(check);
  }
}

function act(action: PreconditionAction, changeSetId: string, detail: string): PreconditionDecision {
  switch (action) {
    case "HALT":
      throw new BsonlogError(`${detail} for changeset ${changeSetId}`, EXIT_VALIDATION);
    case "WARN":
      log("warn", `${detail} for changeset ${changeSetId}; continuing`);
      return "run";
    case "MARK_RAN":
      log("warn", `${detail} for changeset ${changeSetId}; marking ran`);
      return "mark-ran";
    case "CONTINUE":
      log("warn", `${detail} for changeset ${changeSetId}; skipping`);
      return "skip";
    default:
      return assertNever(action);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
