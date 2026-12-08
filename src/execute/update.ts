import type { Db } from "mongodb";
import { BsonlogError, EXIT_VALIDATION, assertNever } from "../errors.js";
import type { ChangeSet, ExecutionOptions } from "../model/changeset.js";
import { withDatabase, type ServerInfo } from "../mongo/client.js";
import { insertLedger, readLedger, saveLedger, type LedgerOutcome } from "../mongo/ledger.js";
import { parseChangelog } from "../parse/load.js";
import { buildPlan, type PlanItem } from "../plan/plan.js";
import { enforcePolicy, type PolicyOptions } from "../policy.js";
import { currentActor, readToolVersion } from "../runtime.js";
import { applyChange, assertExplicitRollback, existenceFor, unknownOutcome, type NativeCall } from "./change.js";
import { evaluatePreconditions } from "./preconditions.js";
import { withMigrationLock } from "./session.js";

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
  const changeSets = parseChangelog(options.changelogPath, options.parameters === undefined ? {} : { parameters: options.parameters });
  return withDatabase(options.url, options.database, async ({ db, server }) => {
    const applied = await readApplied(db);
    const plan = buildPlan(changeSets, applied, {
      ...(options.contexts !== undefined ? { contexts: options.contexts } : {}),
      ...(options.labels !== undefined ? { labels: options.labels } : {}),
    });
    assertNoChecksumMismatch(plan);
    const runnable = plan.filter((item) => item.action === "pending");
    enforcePolicy(runnable.map((item) => item.changeSet), policyOptions(options));
    assertExplicitRollback(runnable.map((item) => item.changeSet));
    if (options.dryRun) {
      const checks: ExistenceCheck[] = [];
      for (const item of runnable) {
        checks.push(...(await existenceChecks(db, item.changeSet)));
      }
      return { server, results: plan.map((item) => dryRunResult(item)), checks };
    }
    return withMigrationLock(db, async () => {
      const fresh = buildPlan(changeSets, await readApplied(db), {
        ...(options.contexts !== undefined ? { contexts: options.contexts } : {}),
        ...(options.labels !== undefined ? { labels: options.labels } : {}),
      });
      assertNoChecksumMismatch(fresh);
      const results: AppliedOutcome[] = [];
      let remaining = options.count ?? Number.POSITIVE_INFINITY;
      for (const item of fresh) {
        if (item.action === "pending") {
          if (remaining <= 0) {
            break;
          }
          remaining -= 1;
          results.push(await applyPlanItem(db, item, options));
          continue;
        }
        results.push(await applyPlanItem(db, item, options));
      }
      return { server, results, checks: [] };
    });
  });
}

async function readApplied(db: Db): Promise<{ changeSetId: string; checksum: string }[]> {
  return readLedger(db);
}

async function existenceChecks(db: Db, changeSet: ChangeSet): Promise<ExistenceCheck[]> {
  const checks: ExistenceCheck[] = [];
  for (const change of changeSet.changes) {
    const check = await existenceFor(db, changeSet.id, change);
    checks.push({ id: changeSet.id, ...check });
  }
  return checks;
}

function dryRunResult(item: PlanItem): AppliedOutcome {
  switch (item.action) {
    case "pending":
      return { id: item.changeSet.id, outcome: "dry-run" };
    case "applied":
    case "skipped":
      return { id: item.changeSet.id, outcome: "skipped" };
    case "checksum-mismatch":
      throw checksumError(item);
    default:
      return assertNever(item.action);
  }
}

async function applyPlanItem(db: Db, item: PlanItem, options: ExecutionOptions): Promise<AppliedOutcome> {
  switch (item.action) {
    case "applied":
    case "skipped":
      return { id: item.changeSet.id, outcome: "skipped" };
    case "checksum-mismatch":
      throw checksumError(item);
    case "pending": {
      const decision = await evaluatePreconditions(db, item.changeSet);
      if (decision === "skip") {
        return { id: item.changeSet.id, outcome: "skipped" };
      }
      const outcome = decision === "mark-ran" ? "executed" : await applyChangeSet(db, item.changeSet, options);
      if (options.fault === "ledger-write") {
        throw unknownOutcome(item.changeSet.id);
      }
      const entry = {
        schemaVersion: 1 as const,
        changeSetId: item.changeSet.id,
        author: item.changeSet.author,
        checksum: item.checksum,
        changelogFile: options.changelogPath,
        executedAt: new Date(),
        outcome,
        toolVersion: readToolVersion(),
        actor: currentActor(),
        error: null,
      };
      try {
        if (item.storedChecksum === undefined) {
          await insertLedger(db, entry);
        } else {
          await saveLedger(db, entry);
        }
      } catch (error) {
        if (error instanceof BsonlogError) {
          throw error;
        }
        throw unknownOutcome(item.changeSet.id);
      }
      return { id: item.changeSet.id, outcome };
    }
    default:
      return assertNever(item.action);
  }
}

async function applyChangeSet(db: Db, changeSet: ChangeSet, options: ExecutionOptions): Promise<LedgerOutcome> {
  let reconciled = false;
  const native: NativeCall = {
    url: options.url,
    changelogFile: changeSet.file,
    ...(options.runner !== undefined ? { runner: options.runner } : {}),
  };
  for (const change of changeSet.changes) {
    const presence = await applyChange(db, changeSet.id, change, options.fault, native);
    if (presence === "existed") {
      reconciled = true;
    }
  }
  return reconciled ? "reconciled" : "executed";
}

function policyOptions(options: ExecutionOptions): PolicyOptions {
  return {
    allowDestructive: options.allowDestructive === true,
    severity: options.policySeverity ?? "fail",
    ...(options.naming !== undefined ? { naming: new RegExp(options.naming) } : {}),
  };
}

function checksumError(item: PlanItem): BsonlogError {
  return new BsonlogError(`checksum mismatch for changeset ${item.changeSet.id}`, EXIT_VALIDATION);
}

function assertNoChecksumMismatch(plan: readonly PlanItem[]): void {
  for (const item of plan) {
    if (item.action === "checksum-mismatch") {
      throw checksumError(item);
    }
  }
}
