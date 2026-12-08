import { BsonlogError, EXIT_VALIDATION, assertNever } from "./errors.js";
import { log } from "./log.js";
import type { Change, ChangeSet } from "./model/changeset.js";

export type PolicySeverity = "warn" | "fail";

export interface PolicyViolation {
  readonly changeSetId: string;
  readonly rule: "rollback" | "destructive" | "naming";
  readonly severity: PolicySeverity;
  readonly message: string;
}

export interface PolicyOptions {
  readonly allowDestructive: boolean;
  readonly severity: PolicySeverity;
  readonly naming?: RegExp;
}

export function evaluatePolicy(changeSets: readonly ChangeSet[], options: PolicyOptions): PolicyViolation[] {
  const violations: PolicyViolation[] = [];
  for (const changeSet of changeSets) {
    for (const change of changeSet.changes) {
      if (needsRollback(change) && (changeSet.rollback === undefined || changeSet.rollback.length === 0)) {
        violations.push({
          changeSetId: changeSet.id,
          rule: "rollback",
          severity: options.severity,
          message: `changeset ${changeSet.id} requires an explicit rollback block`,
        });
      }
      if (isDestructive(change) && !options.allowDestructive) {
        violations.push({
          changeSetId: changeSet.id,
          rule: "destructive",
          severity: options.severity,
          message: `changeset ${changeSet.id} ${change.type} is destructive`,
        });
      }
      const name = collectionNameOf(change);
      if (options.naming !== undefined && name !== undefined && !options.naming.test(name)) {
        violations.push({
          changeSetId: changeSet.id,
          rule: "naming",
          severity: options.severity,
          message: `changeset ${changeSet.id} collection ${name} does not match the naming rule`,
        });
      }
    }
  }
  return violations;
}

export function enforcePolicy(changeSets: readonly ChangeSet[], options: PolicyOptions): PolicyViolation[] {
  const violations = evaluatePolicy(changeSets, options);
  for (const violation of violations) {
    if (violation.severity === "warn") {
      log("warn", violation.message);
    }
  }
  const failed = violations.filter((violation) => violation.severity === "fail");
  if (failed.length > 0) {
    throw new BsonlogError(failed.map((violation) => violation.message).join("; "), EXIT_VALIDATION);
  }
  return violations;
}

function needsRollback(change: Change): boolean {
  switch (change.type) {
    case "insert":
    case "update":
    case "updatePipeline":
    case "delete":
    case "native":
      return true;
    case "createCollection":
    case "createIndex":
    case "dropCollection":
    case "dropIndex":
    case "collectionValidator":
    case "renameCollection":
    case "runCommand":
      return false;
    default:
      return assertNever(change);
  }
}

function isDestructive(change: Change): boolean {
  switch (change.type) {
    case "dropCollection":
    case "dropIndex":
    case "renameCollection":
    case "delete":
    case "update":
    case "updatePipeline":
    case "collectionValidator":
      return true;
    case "createCollection":
    case "createIndex":
    case "insert":
    case "runCommand":
    case "native":
      return false;
    default:
      return assertNever(change);
  }
}

function collectionNameOf(change: Change): string | undefined {
  switch (change.type) {
    case "createCollection":
    case "dropCollection":
    case "createIndex":
    case "dropIndex":
    case "collectionValidator":
    case "renameCollection":
    case "insert":
    case "update":
    case "updatePipeline":
    case "delete":
      return change.collectionName;
    case "runCommand":
      return change.collectionName;
    case "native":
      return undefined;
    default:
      return assertNever(change);
  }
}
