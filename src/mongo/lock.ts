import { MongoServerError, type Db } from "mongodb";
import { BsonlogError, EXIT_LOCK } from "../errors.js";
import { log } from "../log.js";

export const LOCK_COLLECTION = "bsonlogLock";
export const LOCK_ID = "bsonlog";

interface LockDocument {
  _id: string;
  owner: string;
  acquiredAt: Date;
  expiresAt: Date;
}
export const DEFAULT_LEASE_MS = 60_000;
export const DEFAULT_ACQUIRE_TIMEOUT_MS = 15_000;

export async function acquireLock(
  db: Db,
  owner: string,
  options?: { leaseMs?: number; timeoutMs?: number },
): Promise<void> {
  const leaseMs = options?.leaseMs ?? DEFAULT_LEASE_MS;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_ACQUIRE_TIMEOUT_MS;
  const collection = db.collection<LockDocument>(LOCK_COLLECTION);
  const deadline = Date.now() + timeoutMs;
  // shortcut: lease uses the client clock, upgrade if hosts disagree on time
  while (Date.now() <= deadline) {
    const now = new Date();
    const expiresAt = new Date(now.getTime() + leaseMs);
    try {
      const updated = await collection.findOneAndUpdate(
        {
          _id: LOCK_ID,
          $or: [{ expiresAt: { $lte: now } }, { owner }],
        },
        { $set: { owner, acquiredAt: now, expiresAt } },
        { upsert: true, returnDocument: "after" },
      );
      if (updated !== null && updated["owner"] === owner) {
        return;
      }
    } catch (error) {
      if (!isDuplicateKey(error)) {
        throw error;
      }
    }
    await delay(100);
  }
  throw new BsonlogError("lock is held by another owner", EXIT_LOCK);
}

export function startHeartbeat(db: Db, owner: string, leaseMs: number): () => void {
  const timer = setInterval(() => {
    const expiresAt = new Date(Date.now() + leaseMs);
    void db
      .collection<LockDocument>(LOCK_COLLECTION)
      .updateOne({ _id: LOCK_ID, owner }, { $set: { expiresAt } })
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        log("error", `lock heartbeat failed: ${message}`);
      });
  }, Math.max(1_000, Math.floor(leaseMs / 3)));
  timer.unref();
  return () => {
    clearInterval(timer);
  };
}

export async function releaseLock(db: Db, owner: string): Promise<void> {
  await db.collection<LockDocument>(LOCK_COLLECTION).deleteOne({ _id: LOCK_ID, owner });
}

function isDuplicateKey(error: unknown): boolean {
  return error instanceof MongoServerError && error.code === 11000;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
