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
  return db.collection<LedgerEntry>(LEDGER_COLLECTION).find({}).sort({ executedAt: 1 }).toArray();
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
