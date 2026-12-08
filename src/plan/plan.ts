import { changesetChecksum } from "../checksum.js";
import type { ChangeSet } from "../model/changeset.js";

export type PlanAction = "pending" | "applied" | "checksum-mismatch";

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

export function buildPlan(
  changeSets: readonly ChangeSet[],
  applied: readonly AppliedChangeSet[],
): PlanItem[] {
  const stored = new Map<string, string>();
  for (const row of applied) {
    stored.set(row.changeSetId, row.checksum);
  }
  return changeSets.map((changeSet) => {
    const checksum = changesetChecksum(changeSet);
    const storedChecksum = stored.get(changeSet.id);
    if (storedChecksum === undefined) {
      return { changeSet, checksum, action: "pending" };
    }
    if (storedChecksum !== checksum) {
      return { changeSet, checksum, action: "checksum-mismatch", storedChecksum };
    }
    return { changeSet, checksum, action: "applied", storedChecksum };
  });
}
