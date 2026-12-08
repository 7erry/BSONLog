import type { Db } from "mongodb";

export const LEDGER_COLLECTION = "bsonlogChangeLog";

export type LedgerOutcome = "executed" | "reconciled";

export interface LedgerEntry {
  readonly schemaVersion: 1;
  readonly changeSetId: string;
  readonly author: string;
  readonly checksum: string;
  readonly changelogFile: string;
  readonly executedAt: Date;
  readonly outcome: LedgerOutcome;
  readonly toolVersion: string;
  readonly actor: string;
  readonly error: null;
}

export async function readLedger(db: Db): Promise<LedgerEntry[]> {
  const exists = await db.listCollections({ name: LEDGER_COLLECTION }).hasNext();
  if (!exists) {
    return [];
  }
  return db
    .collection<LedgerEntry>(LEDGER_COLLECTION)
    .find({ recordType: { $ne: "tag" } })
    .sort({ executedAt: 1 })
    .toArray();
}

export async function ensureLedgerIndex(db: Db): Promise<void> {
  await db.collection(LEDGER_COLLECTION).createIndex(
    { changeSetId: 1 },
    { unique: true, name: "bsonlogChangeLog_changeSetId_unique" },
  );
}

export async function insertLedger(db: Db, entry: LedgerEntry): Promise<void> {
  await db.collection(LEDGER_COLLECTION).insertOne({ ...entry });
}

export async function saveLedger(db: Db, entry: LedgerEntry): Promise<void> {
  await db.collection(LEDGER_COLLECTION).updateOne(
    { changeSetId: entry.changeSetId, recordType: { $ne: "tag" } },
    { $set: { ...entry } },
    { upsert: true },
  );
}

export async function deleteLedger(db: Db, changeSetId: string): Promise<void> {
  await db.collection(LEDGER_COLLECTION).deleteOne({
    changeSetId,
    recordType: { $ne: "tag" },
  });
}

export async function writeChecksum(db: Db, changeSetId: string, checksum: string): Promise<boolean> {
  const result = await db.collection(LEDGER_COLLECTION).updateOne(
    { changeSetId, recordType: { $ne: "tag" } },
    { $set: { checksum } },
  );
  return result.matchedCount === 1;
}

export interface TagRecord {
  readonly schemaVersion: 1;
  readonly recordType: "tag";
  readonly changeSetId: string;
  readonly tag: string;
  readonly taggedChangeSetId: string;
  readonly executedAt: Date;
}

export async function readTags(db: Db): Promise<TagRecord[]> {
  const exists = await db.listCollections({ name: LEDGER_COLLECTION }).hasNext();
  if (!exists) {
    return [];
  }
  return db.collection<TagRecord>(LEDGER_COLLECTION).find({ recordType: "tag" }).sort({ executedAt: 1 }).toArray();
}

export async function insertTag(db: Db, tag: TagRecord): Promise<void> {
  await db.collection(LEDGER_COLLECTION).insertOne({ ...tag });
}
