import { randomUUID } from "node:crypto";
import os from "node:os";
import type { Db } from "mongodb";
import { ensureLedgerIndex } from "../mongo/ledger.js";
import { DEFAULT_LEASE_MS, acquireLock, releaseLock, startHeartbeat } from "../mongo/lock.js";

export async function withMigrationLock<T>(db: Db, fn: () => Promise<T>): Promise<T> {
  const owner = `${os.hostname()}:${String(process.pid)}:${randomUUID()}`;
  await acquireLock(db, owner);
  const stopHeartbeat = startHeartbeat(db, owner, DEFAULT_LEASE_MS);
  try {
    await ensureLedgerIndex(db);
    return await fn();
  } finally {
    stopHeartbeat();
    await releaseLock(db, owner);
  }
}
