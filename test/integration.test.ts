import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { MongoClient } from "mongodb";
import { BsonlogError } from "../src/errors.js";
import { runRollback, runTag } from "../src/execute/admin.js";
import { runUpdate } from "../src/execute/update.js";
import { readLedger } from "../src/mongo/ledger.js";
import { acquireLock, releaseLock } from "../src/mongo/lock.js";
import { connectMongo } from "../src/mongo/client.js";

const url = process.env["MONGODB_URL"] ?? "mongodb://127.0.0.1:27017";
const skipReason = `MongoDB is not reachable at ${url}; skipping integration tests`;

const fixture = `databaseChangeLog:
  - changeSet:
      id: "001-users"
      author: "platform"
      changes:
        - createCollection:
            collectionName: users
        - createIndex:
            collectionName: users
            keys: { email: 1 }
            options: { unique: true, name: "users_email_unique" }
`;

const reachable = await canReach(url);

test("apply twice does not insert a second ledger row", { skip: reachable ? false : skipReason }, async () => {
  const database = dbName();
  const file = writeChangelog(fixture);
  const client = await connectMongo(url);
  try {
    await runUpdate({ changelogPath: file, url, database, dryRun: false });
    await runUpdate({ changelogPath: file, url, database, dryRun: false });
    const rows = await readLedger(client.db(database));
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.changeSetId, "001-users");
    assert.equal(rows[0]?.error, null);
  } finally {
    await client.db(database).dropDatabase();
    await client.close();
  }
});

test("checksum mismatch fails and names the changeset", { skip: reachable ? false : skipReason }, async () => {
  const database = dbName();
  const file = writeChangelog(fixture);
  const changed = writeChangelog(fixture.replace("unique: true", "unique: false"));
  const client = await connectMongo(url);
  try {
    await runUpdate({ changelogPath: file, url, database, dryRun: false });
    await assert.rejects(
      () => runUpdate({ changelogPath: changed, url, database, dryRun: false }),
      (error: unknown) =>
        error instanceof BsonlogError && error.message.includes("checksum mismatch for changeset 001-users"),
    );
    const rows = await readLedger(client.db(database));
    assert.equal(rows.length, 1);
  } finally {
    await client.db(database).dropDatabase();
    await client.close();
  }
});

test("a second owner cannot take an unexpired lock", { skip: reachable ? false : skipReason }, async () => {
  const database = dbName();
  const client = await connectMongo(url);
  try {
    const db = client.db(database);
    await acquireLock(db, "owner-a", { leaseMs: 60_000, timeoutMs: 1_000 });
    await assert.rejects(
      () => acquireLock(db, "owner-b", { leaseMs: 60_000, timeoutMs: 300 }),
      (error: unknown) => error instanceof BsonlogError && error.exitCode === 2,
    );
    const locks = db.collection<{ _id: string; owner: string }>("bsonlogLock");
    const lock = await locks.findOne({ _id: "bsonlog" });
    assert.equal(lock?.owner, "owner-a");
    await releaseLock(db, "owner-b");
    const stillHeld = await locks.findOne({ _id: "bsonlog" });
    assert.equal(stillHeld?.owner, "owner-a");
    await releaseLock(db, "owner-a");
  } finally {
    await client.db(database).dropDatabase();
    await client.close();
  }
});

test("dry run writes nothing", { skip: reachable ? false : skipReason }, async () => {
  const database = dbName();
  const file = writeChangelog(fixture);
  const client = await connectMongo(url);
  try {
    const report = await runUpdate({ changelogPath: file, url, database, dryRun: true });
    assert.equal(report.results[0]?.outcome, "dry-run");
    assert.equal(report.checks.some((check) => check.exists), false);
    const names = await client.db(database).listCollections().toArray();
    assert.equal(names.length, 0);
  } finally {
    await client.db(database).dropDatabase();
    await client.close();
  }
});

test("logs do not contain the password", { skip: reachable ? false : skipReason }, async () => {
  const password = "s3cret-bsonlog-pw";
  const withPassword = url.replace("://", `://bsonlog:${password}@`);
  const database = dbName();
  const file = writeChangelog(fixture);
  const chunks: string[] = [];
  const original = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string | Uint8Array) => {
    chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  }) as typeof process.stderr.write;
  try {
    try {
      await runUpdate({ changelogPath: file, url: withPassword, database, dryRun: true });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      chunks.push(message);
    }
    const output = chunks.join("\n");
    assert.equal(output.includes(password), false);
    assert.match(output, /\*\*\*/);
  } finally {
    process.stderr.write = original as typeof process.stderr.write;
    const client = await connectMongo(url);
    try {
      await client.db(database).dropDatabase();
    } finally {
      await client.close();
    }
  }
});

test("rollback runs an explicit drop and refuses a missing changeset", { skip: reachable ? false : skipReason }, async () => {
  const database = dbName();
  const file = writeChangelog(`databaseChangeLog:
  - changeSet:
      id: "001-users"
      author: "platform"
      rollback:
        - dropCollection:
            collectionName: users
      changes:
        - createCollection:
            collectionName: users
`);
  const client = await connectMongo(url);
  try {
    await runUpdate({ changelogPath: file, url, database, dryRun: false });
    const present = await client.db(database).listCollections({ name: "users" }).hasNext();
    assert.equal(present, true);
    const rolled = await runRollback({ changelogPath: file, url, database, count: 1, allowDestructive: true });
    assert.equal(rolled[0]?.outcome, "rolled-back");
    const after = await client.db(database).listCollections({ name: "users" }).hasNext();
    assert.equal(after, false);
    const rows = await readLedger(client.db(database));
    assert.equal(rows.length, 0);
    const other = writeChangelog(`databaseChangeLog:
  - changeSet:
      id: "other"
      author: "platform"
      changes:
        - createCollection:
            collectionName: groups
`);
    await runUpdate({ changelogPath: file, url, database, dryRun: false });
    await assert.rejects(
      () => runRollback({ changelogPath: other, url, database, count: 1, allowDestructive: true }),
      (error: unknown) => error instanceof BsonlogError && error.message.includes("unknown changeset"),
    );
    await runTag({ changelogPath: file, url, database, tag: "base" });
  } finally {
    await client.db(database).dropDatabase();
    await client.close();
  }
});

test("insert without rollback does not write", { skip: reachable ? false : skipReason }, async () => {
  const database = dbName();
  const file = writeChangelog(`databaseChangeLog:
  - changeSet:
      id: seed
      author: platform
      changes:
        - insert:
            collectionName: users
            documents:
              - { _id: 1, name: ada }
`);
  const client = await connectMongo(url);
  try {
    await assert.rejects(
      () => runUpdate({ changelogPath: file, url, database, dryRun: false }),
      (error: unknown) => error instanceof BsonlogError && error.message.includes("explicit rollback"),
    );
    const names = await client.db(database).listCollections().toArray();
    assert.equal(names.some((collection) => collection.name === "users"), false);
  } finally {
    await client.db(database).dropDatabase();
    await client.close();
  }
});

test("a stale lock can be taken and a live lock cannot", { skip: reachable ? false : skipReason }, async () => {
  const database = dbName();
  const client = await connectMongo(url);
  try {
    const db = client.db(database);
    const locks = db.collection<{ _id: string; owner: string; acquiredAt: Date; expiresAt: Date }>("bsonlogLock");
    await locks.insertOne({
      _id: "bsonlog",
      owner: "expired-owner",
      acquiredAt: new Date(Date.now() - 120_000),
      expiresAt: new Date(Date.now() - 1_000),
    });
    await acquireLock(db, "new-owner", { leaseMs: 60_000, timeoutMs: 2_000 });
    const taken = await locks.findOne({ _id: "bsonlog" });
    assert.equal(taken?.["owner"], "new-owner");
    await assert.rejects(
      () => acquireLock(db, "other-owner", { leaseMs: 60_000, timeoutMs: 300 }),
      (error: unknown) => error instanceof BsonlogError && error.exitCode === 2,
    );
    await releaseLock(db, "new-owner");
  } finally {
    await client.db(database).dropDatabase();
    await client.close();
  }
});

test("precondition HALT writes nothing", { skip: reachable ? false : skipReason }, async () => {
  const database = dbName();
  const file = writeChangelog(`databaseChangeLog:
  - changeSet:
      id: gated
      author: platform
      preConditions:
        onFail: HALT
        onError: HALT
        checks:
          - collectionExists:
              collectionName: missing
      changes:
        - createCollection:
            collectionName: users
`);
  const client = await connectMongo(url);
  try {
    await assert.rejects(
      () => runUpdate({ changelogPath: file, url, database, dryRun: false }),
      (error: unknown) => error instanceof BsonlogError && error.message.includes("precondition failed"),
    );
    assert.equal(await client.db(database).listCollections({ name: "users" }).hasNext(), false);
    assert.equal((await readLedger(client.db(database))).length, 0);
  } finally {
    await client.db(database).dropDatabase();
    await client.close();
  }
});

test("unknown faults do not exit as success", { skip: reachable ? false : skipReason }, async () => {
  const database = dbName();
  const file = writeChangelog(fixture);
  const client = await connectMongo(url);
  try {
    await assert.rejects(
      () => runUpdate({ changelogPath: file, url, database, dryRun: false, fault: "before-command" }),
      (error: unknown) => error instanceof BsonlogError && error.message.includes("outcome unknown"),
    );
    assert.equal(await client.db(database).listCollections({ name: "users" }).hasNext(), false);

    await assert.rejects(
      () => runUpdate({ changelogPath: file, url, database, dryRun: false, fault: "after-command" }),
      (error: unknown) => error instanceof BsonlogError && error.message.includes("Rerun update"),
    );
    assert.equal(await client.db(database).listCollections({ name: "users" }).hasNext(), true);
    assert.equal((await readLedger(client.db(database))).length, 0);

    await client.db(database).dropCollection("users");
    await assert.rejects(
      () => runUpdate({ changelogPath: file, url, database, dryRun: false, fault: "ledger-write" }),
      (error: unknown) => error instanceof BsonlogError && error.message.includes("outcome unknown"),
    );
    assert.equal((await readLedger(client.db(database))).length, 0);
    assert.equal(await client.db(database).listCollections({ name: "users" }).hasNext(), true);
  } finally {
    await client.db(database).dropDatabase();
    await client.close();
  }
});

test("update --json prints a result object", { skip: reachable ? false : skipReason }, () => {
  const database = dbName();
  const file = writeChangelog(fixture);
  const cli = join(dirname(fileURLToPath(import.meta.url)), "../src/cli.js");
  const result = spawnSync(
    process.execPath,
    [cli, "update", "--changelog", file, "--url", url, "--database", database, "--dry-run", "--json"],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
  const parsed: unknown = JSON.parse(result.stdout);
  assert.ok(typeof parsed === "object" && parsed !== null && "results" in parsed);
});

test("history lists applied changesets", { skip: reachable ? false : skipReason }, async () => {
  const database = dbName();
  const file = writeChangelog(fixture);
  const client = await connectMongo(url);
  const cli = join(dirname(fileURLToPath(import.meta.url)), "../src/cli.js");
  try {
    await runUpdate({ changelogPath: file, url, database, dryRun: false });
    const result = spawnSync(
      process.execPath,
      [cli, "history", "--url", url, "--database", database, "--json"],
      { encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stderr);
    const parsed = JSON.parse(result.stdout) as { entries: Array<{ changeSetId: string }> };
    assert.equal(parsed.entries.length, 1);
    assert.equal(parsed.entries[0]?.changeSetId, "001-users");
  } finally {
    await client.db(database).dropDatabase();
    await client.close();
  }
});

test("generate creates changelog from existing collection", { skip: reachable ? false : skipReason }, async () => {
  const database = dbName();
  const client = await connectMongo(url);
  const cli = join(dirname(fileURLToPath(import.meta.url)), "../src/cli.js");
  const dir = mkdtempSync(join(tmpdir(), "bsonlog-gen-"));
  const outFile = join(dir, "generated.yaml");
  try {
    const db = client.db(database);
    await db.createCollection("products");
    await db.collection("products").createIndex({ sku: 1 }, { unique: true, name: "products_sku_unique" });
    await db.collection("products").createIndex({ category: 1, price: -1 }, { name: "products_category_price" });
    await db.collection("products").insertOne({ sku: "ABC123", category: "electronics", price: 99.99 });

    const result = spawnSync(
      process.execPath,
      [cli, "generate", "--url", url, "--database", database, "--collection", "products", "--out", outFile, "--json"],
      { encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stderr);
    const parsed = JSON.parse(result.stdout) as { collections: string[]; changelogFile: string };
    assert.deepEqual(parsed.collections, ["products"]);
    assert.equal(parsed.changelogFile, outFile);

    const validateResult = spawnSync(
      process.execPath,
      [cli, "validate", "--changelog", outFile, "--json"],
      { encoding: "utf8" },
    );
    assert.equal(validateResult.status, 0, validateResult.stderr);
    const validateParsed = JSON.parse(validateResult.stdout) as { valid: boolean };
    assert.equal(validateParsed.valid, true);
  } finally {
    await client.db(database).dropDatabase();
    await client.close();
  }
});

test("generate keeps an existing validator intact and does not add inferred validators", { skip: reachable ? false : skipReason }, async () => {
  const database = dbName();
  const target = `${database}_target`;
  const client = await connectMongo(url);
  const cli = join(dirname(fileURLToPath(import.meta.url)), "../src/cli.js");
  const dir = mkdtempSync(join(tmpdir(), "bsonlog-gen-validator-"));
  const outFile = join(dir, "generated.yaml");
  const schemaFile = join(dir, "schemas.json");
  try {
    const db = client.db(database);
    const validator = {
      $jsonSchema: { bsonType: "object", required: ["sku"], properties: { sku: { bsonType: "string" } } },
    };
    await db.createCollection("products", { validator, validationLevel: "strict" });
    await db.collection("products").createIndex({ category: 1, price: -1 });
    await db.createCollection("events");
    await db.collection("events").insertOne({ type: "view" });

    const result = spawnSync(
      process.execPath,
      [cli, "generate", "--url", url, "--database", database, "--all", "--out", outFile, "--schema-out", schemaFile],
      { encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stderr);
    const changelog = readFileSync(outFile, "utf8");
    assert.doesNotMatch(changelog, /\$jsonSchema:\s*\n\s*\$jsonSchema:/);
    assert.equal(changelog.match(/collectionValidator:/g)?.length, 1);

    const apply = spawnSync(
      process.execPath,
      [cli, "update", "--url", url, "--changelog", outFile, "--database", target, "--allow-destructive"],
      { encoding: "utf8" },
    );
    assert.equal(apply.status, 0, apply.stderr);
    const products = (await client.db(target).listCollections({ name: "products" }).toArray())[0] as
      | { options?: { validator?: unknown } }
      | undefined;
    assert.deepEqual(products?.options?.validator, validator);
    const events = (await client.db(target).listCollections({ name: "events" }).toArray())[0] as
      | { options?: { validator?: unknown } }
      | undefined;
    assert.equal(events?.options?.validator, undefined);
  } finally {
    await client.db(database).dropDatabase();
    await client.db(target).dropDatabase();
    await client.close();
  }
});

test("generate and snapshot skip views, time-series, capped, and system collections", { skip: reachable ? false : skipReason }, async () => {
  const database = dbName();
  const client = await connectMongo(url);
  const cli = join(dirname(fileURLToPath(import.meta.url)), "../src/cli.js");
  const dir = mkdtempSync(join(tmpdir(), "bsonlog-special-"));
  const outFile = join(dir, "generated.yaml");
  const snapshotFile = join(dir, "snapshot.json");
  try {
    const db = client.db(database);
    await db.createCollection("regular");
    await db.createCollection("capped_col", { capped: true, size: 1024 });
    await db.createCollection("events", {
      timeseries: { timeField: "timestamp", metaField: "metadata" },
    });
    await db.createCollection("myview", {
      viewOn: "regular",
      pipeline: [{ $match: {} }],
    });

    const genResult = spawnSync(
      process.execPath,
      [cli, "generate", "--url", url, "--database", database, "--all", "--out", outFile, "--json"],
      { encoding: "utf8" },
    );
    assert.equal(genResult.status, 0, genResult.stderr);
    const genParsed = JSON.parse(genResult.stdout) as { collections: string[]; unsupported: string[] };
    assert.deepEqual(genParsed.collections, ["regular"]);
    assert.ok(genParsed.unsupported.some((u) => u.includes("view myview")));
    assert.ok(genParsed.unsupported.some((u) => u.includes("time-series") && u.includes("events")));
    assert.ok(genParsed.unsupported.some((u) => u.includes("capped") && u.includes("capped_col")));

    const changelog = readFileSync(outFile, "utf8");
    assert.ok(!changelog.includes("system."));
    assert.ok(!changelog.includes("capped_col"));
    assert.ok(!changelog.includes("myview"));
    assert.ok(changelog.includes("regular"));

    const snapResult = spawnSync(
      process.execPath,
      [cli, "snapshot", "--url", url, "--database", database, "--out", snapshotFile],
      { encoding: "utf8" },
    );
    assert.equal(snapResult.status, 0, snapResult.stderr);
    const snapshot = JSON.parse(readFileSync(snapshotFile, "utf8")) as {
      collections: Array<{ name: string }>;
      unsupported: string[];
    };
    const snapshotNames = snapshot.collections.map((c) => c.name);
    assert.ok(!snapshotNames.some((n) => n.startsWith("system.")));
    assert.ok(!snapshotNames.includes("capped_col"));
    assert.ok(!snapshotNames.includes("myview"));
    assert.ok(snapshotNames.includes("regular"));
  } finally {
    await client.db(database).dropDatabase();
    await client.close();
  }
});

test("generate-changelog exits 1 when snapshots differ only in unsupported ways", { skip: reachable ? false : skipReason }, async () => {
  const database = dbName();
  const client = await connectMongo(url);
  const cli = join(dirname(fileURLToPath(import.meta.url)), "../src/cli.js");
  const dir = mkdtempSync(join(tmpdir(), "bsonlog-unsupported-"));
  const snap1 = join(dir, "snap1.json");
  const snap2 = join(dir, "snap2.json");
  const outFile = join(dir, "changes.yaml");
  try {
    const db = client.db(database);
    await db.createCollection("regular");

    spawnSync(process.execPath, [cli, "snapshot", "--url", url, "--database", database, "--out", snap1], { encoding: "utf8" });

    await db.createCollection("capped_col", { capped: true, size: 1024 });

    spawnSync(process.execPath, [cli, "snapshot", "--url", url, "--database", database, "--out", snap2], { encoding: "utf8" });

    const diffResult = spawnSync(
      process.execPath,
      [cli, "diff", "--from", snap1, "--to", snap2, "--json"],
      { encoding: "utf8" },
    );
    assert.equal(diffResult.status, 0);
    const diffParsed = JSON.parse(diffResult.stdout) as { unsupported: string[] };
    assert.ok(diffParsed.unsupported.some((u) => u.includes("capped") && u.includes("added")));

    const genResult = spawnSync(
      process.execPath,
      [cli, "generate-changelog", "--from", snap1, "--to", snap2, "--out", outFile, "--json"],
      { encoding: "utf8" },
    );
    assert.equal(genResult.status, 1, "should exit 1 when only unsupported differences");
    const genParsed = JSON.parse(genResult.stdout) as { file: string | null; changes: number; unsupported: string[] };
    assert.equal(genParsed.file, null);
    assert.equal(genParsed.changes, 0);
    assert.ok(genParsed.unsupported.length > 0);
  } finally {
    await client.db(database).dropDatabase();
    await client.close();
  }
});

test("generate-changelog exits 0 when identical snapshots have unsupported items", { skip: reachable ? false : skipReason }, async () => {
  const database = dbName();
  const client = await connectMongo(url);
  const cli = join(dirname(fileURLToPath(import.meta.url)), "../src/cli.js");
  const dir = mkdtempSync(join(tmpdir(), "bsonlog-identical-"));
  const snap1 = join(dir, "snap1.json");
  const outFile = join(dir, "changes.yaml");
  try {
    const db = client.db(database);
    await db.createCollection("regular");
    await db.createCollection("capped_col", { capped: true, size: 1024 });
    await db.createCollection("myview", { viewOn: "regular", pipeline: [{ $match: {} }] });
    await db.createCollection("events", { timeseries: { timeField: "timestamp" } });

    spawnSync(process.execPath, [cli, "snapshot", "--url", url, "--database", database, "--out", snap1], { encoding: "utf8" });

    const diffResult = spawnSync(
      process.execPath,
      [cli, "diff", "--from", snap1, "--to", snap1, "--json"],
      { encoding: "utf8" },
    );
    assert.equal(diffResult.status, 0);
    const diffParsed = JSON.parse(diffResult.stdout) as { unsupported: string[] };
    assert.deepEqual(diffParsed.unsupported, [], "identical snapshots should have no unsupported differences");

    const genResult = spawnSync(
      process.execPath,
      [cli, "generate-changelog", "--from", snap1, "--to", snap1, "--out", outFile],
      { encoding: "utf8" },
    );
    assert.equal(genResult.status, 0, "identical snapshots should exit 0");
    assert.ok(genResult.stdout.includes("no changes"));
  } finally {
    await client.db(database).dropDatabase();
    await client.close();
  }
});

test("generate --collection rejects internal and system collections", { skip: reachable ? false : skipReason }, async () => {
  const database = dbName();
  const client = await connectMongo(url);
  const cli = join(dirname(fileURLToPath(import.meta.url)), "../src/cli.js");
  const dir = mkdtempSync(join(tmpdir(), "bsonlog-internal-"));
  const outFile = join(dir, "generated.yaml");
  try {
    const db = client.db(database);
    await db.createCollection("regular");

    const internalResult = spawnSync(
      process.execPath,
      [cli, "generate", "--url", url, "--database", database, "--collection", "bsonlogChangeLog", "--out", outFile, "--json"],
      { encoding: "utf8" },
    );
    assert.equal(internalResult.status, 1);
    const internalParsed = JSON.parse(internalResult.stdout) as { unsupported: string[] };
    assert.ok(internalParsed.unsupported.some((u) => u.includes("internal BSONLog collection")));

    const systemResult = spawnSync(
      process.execPath,
      [cli, "generate", "--url", url, "--database", database, "--collection", "system.views", "--out", outFile, "--json"],
      { encoding: "utf8" },
    );
    assert.equal(systemResult.status, 1);
    const systemParsed = JSON.parse(systemResult.stdout) as { unsupported: string[] };
    assert.ok(systemParsed.unsupported.some((u) => u.includes("system collection")));
  } finally {
    await client.db(database).dropDatabase();
    await client.close();
  }
});

test("generate --collection on view/capped prints specific error", { skip: reachable ? false : skipReason }, async () => {
  const database = dbName();
  const client = await connectMongo(url);
  const cli = join(dirname(fileURLToPath(import.meta.url)), "../src/cli.js");
  const dir = mkdtempSync(join(tmpdir(), "bsonlog-specific-"));
  const outFile = join(dir, "generated.yaml");
  try {
    const db = client.db(database);
    await db.createCollection("regular");
    await db.createCollection("myview", { viewOn: "regular", pipeline: [{ $match: {} }] });
    await db.createCollection("capped_col", { capped: true, size: 1024 });

    const viewResult = spawnSync(
      process.execPath,
      [cli, "generate", "--url", url, "--database", database, "--collection", "myview", "--out", outFile, "--json"],
      { encoding: "utf8" },
    );
    assert.equal(viewResult.status, 1);
    const viewParsed = JSON.parse(viewResult.stdout) as { unsupported: string[] };
    assert.ok(viewParsed.unsupported.some((u) => u.includes("view") && u.includes("myview") && u.includes("not representable")));

    const cappedResult = spawnSync(
      process.execPath,
      [cli, "generate", "--url", url, "--database", database, "--collection", "capped_col", "--out", outFile, "--json"],
      { encoding: "utf8" },
    );
    assert.equal(cappedResult.status, 1);
    const cappedParsed = JSON.parse(cappedResult.stdout) as { unsupported: string[] };
    assert.ok(cappedParsed.unsupported.some((u) => u.includes("capped") && u.includes("capped_col") && u.includes("not representable")));
  } finally {
    await client.db(database).dropDatabase();
    await client.close();
  }
});

function dbName(): string {
  return `bsonlog_it_${randomUUID().replaceAll("-", "")}`;
}

function writeChangelog(text: string): string {
  const dir = mkdtempSync(join(tmpdir(), "bsonlog-"));
  const file = join(dir, "changelog.yaml");
  writeFileSync(file, text, "utf8");
  return file;
}

async function canReach(target: string): Promise<boolean> {
  const client = new MongoClient(target, { serverSelectionTimeoutMS: 2_000 });
  try {
    await client.connect();
    await client.db("admin").command({ ping: 1 });
    return true;
  } catch {
    return false;
  } finally {
    await client.close();
  }
}
