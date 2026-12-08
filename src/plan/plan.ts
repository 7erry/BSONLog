import { changesetChecksum } from "../checksum.js";
import type { ChangeSet } from "../model/changeset.js";

export type PlanAction = "pending" | "applied" | "checksum-mismatch" | "skipped";

export interface AppliedChangeSet {
  readonly changeSetId: string;
  readonly checksum: string;
}

export interface PlanItem {
  readonly changeSet: ChangeSet;
  readonly checksum: string;
  readonly action: PlanAction;
  readonly storedChecksum?: string;
}

export interface PlanFilter {
  readonly contexts?: readonly string[];
  readonly labels?: readonly string[];
}

export function buildPlan(
  changeSets: readonly ChangeSet[],
  applied: readonly AppliedChangeSet[],
  filter?: PlanFilter,
): PlanItem[] {
  const stored = new Map<string, string>();
  for (const row of applied) {
    stored.set(row.changeSetId, row.checksum);
  }
  return changeSets.map((changeSet) => {
    const checksum = changesetChecksum(changeSet);
    if (!selected(changeSet, filter)) {
      return { changeSet, checksum, action: "skipped" };
    }
    const storedChecksum = stored.get(changeSet.id);
    if (storedChecksum === undefined) {
      return { changeSet, checksum, action: "pending" };
    }
    if (storedChecksum !== checksum) {
      if (changeSet.runOnChange === true || changeSet.runAlways === true) {
        return { changeSet, checksum, action: "pending", storedChecksum };
      }
      return { changeSet, checksum, action: "checksum-mismatch", storedChecksum };
    }
    if (changeSet.runAlways === true) {
      return { changeSet, checksum, action: "pending", storedChecksum };
    }
    return { changeSet, checksum, action: "applied", storedChecksum };
  });
}

function selected(changeSet: ChangeSet, filter: PlanFilter | undefined): boolean {
  if (changeSet.dbms !== undefined && changeSet.dbms.toLowerCase() !== "mongodb") {
    return false;
  }
  if (!matches(filter?.contexts, changeSet.contexts)) {
    return false;
  }
  return matches(filter?.labels, changeSet.labels);
}

function matches(filter: readonly string[] | undefined, value: readonly string[] | undefined): boolean {
  if (filter === undefined || filter.length === 0) {
    return true;
  }
  if (value === undefined || value.length === 0) {
    return true;
  }
  return value.some((item) => filter.includes(item));
}
