import type { Db } from "mongodb";
import { BsonlogError, EXIT_VALIDATION } from "../errors.js";
import type { ChangeSet } from "../model/changeset.js";
import { withDatabase } from "../mongo/client.js";
import {
  deleteLedger,
  insertLedger,
  insertTag,
  readLedger,
  readTags,
  writeChecksum,
  type TagRecord,
} from "../mongo/ledger.js";
import { parseChangelog } from "../parse/load.js";
import { changesetChecksum } from "../checksum.js";
import { currentActor, readToolVersion } from "../runtime.js";
import { enforcePolicy } from "../policy.js";
import { applyChange } from "./change.js";
import { withMigrationLock } from "./session.js";

export interface MaintenanceOptions {
  readonly changelogPath: string;
  readonly url: string;
  readonly database: string;
  readonly parameters?: Readonly<Record<string, string>>;
  readonly count?: number;
  readonly tag?: string;
  readonly changeSetId?: string;
  readonly allowDestructive?: boolean;
  readonly policySeverity?: "warn" | "fail";
}

export interface RollbackResult {
  readonly id: string;
  readonly outcome: "rolled-back";
}

const TAG_PREFIX = "bsonlog-tag:";

function parameterOptions(parameters: Readonly<Record<string, string>> | undefined): {
  parameters?: Readonly<Record<string, string>>;
} {
  if (parameters === undefined) {
    return {};
  }
  return { parameters };
}

export async function runRollback(options: MaintenanceOptions): Promise<RollbackResult[]> {
  const changeSets = parseChangelog(options.changelogPath, parameterOptions(options.parameters));
  return withDatabase(options.url, options.database, async ({ db }) => {
    return withMigrationLock(db, async () => {
      const ledger = await readLedger(db);
      const byId = new Map(changeSets.map((changeSet) => [changeSet.id, changeSet]));
      const targets = await selectRollbackTargets(db, ledger, options);
      const results: RollbackResult[] = [];
      for (const row of targets) {
        const changeSet = byId.get(row.changeSetId);
        if (changeSet === undefined) {
          throw new BsonlogError(`unknown changeset ${row.changeSetId}`, EXIT_VALIDATION);
        }
        if (changeSet.rollback === undefined || changeSet.rollback.length === 0) {
          throw new BsonlogError(`changeset ${changeSet.id} has no rollback block`, EXIT_VALIDATION);
        }
        enforcePolicy(
          [
            {
              ...changeSet,
              changes: changeSet.rollback,
            },
          ],
          {
            allowDestructive: options.allowDestructive === true,
            severity: options.policySeverity ?? "fail",
          },
        );
        for (const change of changeSet.rollback) {
          await applyChange(db, changeSet.id, change, undefined, {
            url: options.url,
            changelogFile: changeSet.file,
          });
        }
        await deleteLedger(db, changeSet.id);
        results.push({ id: changeSet.id, outcome: "rolled-back" });
      }
      return results;
    });
  });
}

export async function runMarkRan(options: MaintenanceOptions): Promise<string[]> {
  const changeSets = parseChangelog(options.changelogPath, parameterOptions(options.parameters));
  return withDatabase(options.url, options.database, async ({ db }) => {
    return withMigrationLock(db, async () => {
      const wanted = selectMarkTargets(changeSets, options.changeSetId);
      const applied = new Set((await readLedger(db)).map((row) => row.changeSetId));
      const marked: string[] = [];
      for (const changeSet of wanted) {
        if (applied.has(changeSet.id)) {
          continue;
        }
        await insertLedger(db, {
          schemaVersion: 1,
          changeSetId: changeSet.id,
          author: changeSet.author,
          checksum: changesetChecksum(changeSet),
          changelogFile: options.changelogPath,
          executedAt: new Date(),
          outcome: "executed",
          toolVersion: readToolVersion(),
          actor: currentActor(),
          error: null,
        });
        marked.push(changeSet.id);
      }
      return marked;
    });
  });
}

export async function runClearChecksums(options: MaintenanceOptions): Promise<string[]> {
  const changeSets = parseChangelog(options.changelogPath, parameterOptions(options.parameters));
  return withDatabase(options.url, options.database, async ({ db }) => {
    return withMigrationLock(db, async () => {
      const cleared: string[] = [];
      for (const changeSet of changeSets) {
        const wrote = await writeChecksum(db, changeSet.id, changesetChecksum(changeSet));
        if (wrote) {
          cleared.push(changeSet.id);
        }
      }
      return cleared;
    });
  });
}

export async function runTag(options: MaintenanceOptions): Promise<string> {
  const tag = options.tag;
  if (tag === undefined || tag.trim() === "") {
    throw new BsonlogError("tag requires a name", EXIT_VALIDATION);
  }
  return withDatabase(options.url, options.database, async ({ db }) => {
    return withMigrationLock(db, async () => {
      const existing = await readTags(db);
      if (existing.some((row) => row.tag === tag)) {
        throw new BsonlogError(`tag ${tag} already exists`, EXIT_VALIDATION);
      }
      const ledger = await readLedger(db);
      const latest = ledger[ledger.length - 1];
      if (latest === undefined) {
        throw new BsonlogError("no changeset to tag", EXIT_VALIDATION);
      }
      const record: TagRecord = {
        schemaVersion: 1,
        recordType: "tag",
        changeSetId: `${TAG_PREFIX}${tag}`,
        tag,
        taggedChangeSetId: latest.changeSetId,
        executedAt: new Date(),
      };
      await insertTag(db, record);
      return tag;
    });
  });
}

async function selectRollbackTargets(
  db: Db,
  ledger: readonly { changeSetId: string; executedAt: Date }[],
  options: MaintenanceOptions,
): Promise<readonly { changeSetId: string; executedAt: Date }[]> {
  const ordered = [...ledger].sort((left, right) => right.executedAt.getTime() - left.executedAt.getTime());
  if (options.tag !== undefined) {
    const tags = await readTags(db);
    const found = tags.find((row) => row.tag === options.tag);
    if (found === undefined) {
      throw new BsonlogError(`unknown tag ${options.tag}`, EXIT_VALIDATION);
    }
    const tagged = ledger.find((row) => row.changeSetId === found.taggedChangeSetId);
    if (tagged === undefined) {
      throw new BsonlogError(`unknown changeset ${found.taggedChangeSetId}`, EXIT_VALIDATION);
    }
    return ordered.filter((row) => row.executedAt.getTime() > tagged.executedAt.getTime());
  }
  const count = options.count ?? 1;
  if (!Number.isInteger(count) || count < 1) {
    throw new BsonlogError("rollback count must be a positive integer", EXIT_VALIDATION);
  }
  return ordered.slice(0, count);
}

function selectMarkTargets(changeSets: readonly ChangeSet[], changeSetId: string | undefined): readonly ChangeSet[] {
  if (changeSetId === undefined) {
    return changeSets;
  }
  const found = changeSets.find((changeSet) => changeSet.id === changeSetId);
  if (found === undefined) {
    throw new BsonlogError(`unknown changeset ${changeSetId}`, EXIT_VALIDATION);
  }
  return [found];
}
