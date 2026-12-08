import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { MongoClient } from "mongodb";
import { BsonlogError } from "../src/errors.js";
import { assertExplicitRollback } from "../src/execute/change.js";
import { runUpdate } from "../src/execute/update.js";
import { runWatch } from "../src/execute/watch.js";
import { readLedger } from "../src/mongo/ledger.js";
import { readServerInfo } from "../src/mongo/client.js";
import { parseChangelogText } from "../src/parse/yaml.js";

const url = process.env["MONGODB_URL"] ?? "mongodb://127.0.0.1:27017";

const pipelineChangelog = `databaseChangeLog:
  - changeSet:
      id: "010-split-name"
      author: "platform"
      changes:
        - updatePipeline:
            collectionName: people
            filter: {}
            many: true
            pipeline:
              - $set:
                  firstName:
                    $ifNull:
                      - "$firstName"
                      - $arrayElemAt:
                          - $split: ["$fullName", " "]
                          - 0
                  lastName:
                    $ifNull:
                      - "$lastName"
                      - $arrayElemAt:
                          - $split: ["$fullName", " "]
                          - 1
      rollback:
        - update:
            collectionName: people
            filter: {}
            many: true
            update:
              $unset:
                firstName: ""
                lastName: ""
`;

test("rejects an update pipeline stage that writes elsewhere", () => {
  assert.throws(
    () =>
      parseChangelogText(
        `databaseChangeLog:
  - changeSet:
      id: "bad"
      author: "platform"
      changes:
        - updatePipeline:
            collectionName: people
            filter: {}
            pipeline:
              - $merge: { into: "other" }
      rollback:
        - update:
            collectionName: people
            filter: {}
            many: true
            update: { $set: { ok: true } }
`,
        "bad.yaml",
      ),
    /pipeline stage \$merge is not allowed/,
  );
});

test("accepts $toDate inside $set and requires a pipeline rollback", () => {
  const changeSets = parseChangelogText(
    `databaseChangeLog:
  - changeSet:
      id: "dates"
      author: "platform"
      changes:
        - updatePipeline:
            collectionName: people
            filter: {}
            pipeline:
              - $set:
                  createdAt:
                    $ifNull: ["$createdAt", { $toDate: "$createdAtText" }]
      rollback:
        - updatePipeline:
            collectionName: people
            filter: {}
            pipeline:
              - $unset: ["createdAt"]
`,
    "dates.yaml",
  );
  const first = changeSets[0];
  assert.ok(first);
  assert.equal(first.changes[0]?.type, "updatePipeline");
  const { rollback: _rollback, ...withoutRollback } = first;
  assert.throws(() => assertExplicitRollback([withoutRollback]), /requires an explicit rollback block/);
});

test("updatePipeline splits a name and a second run does not add a ledger row", async (t) => {
  const client = await reachableClient();
  if (client === null) {
    t.skip(`MongoDB is not reachable at ${url}`);
    return;
  }
  const database = `bsonlog_${randomUUID().replaceAll("-", "")}`;
  const file = writeTemp(pipelineChangelog);
  try {
    await client.db(database).collection("people").insertOne({ fullName: "Ada Lovelace" });
    await runUpdate({ changelogPath: file, url, database, dryRun: false, allowDestructive: true });
    const doc = await client.db(database).collection("people").findOne({});
    assert.equal(doc?.["firstName"], "Ada");
    assert.equal(doc?.["lastName"], "Lovelace");
    await runUpdate({ changelogPath: file, url, database, dryRun: false, allowDestructive: true });
    const ledger = await readLedger(client.db(database));
    assert.equal(ledger.length, 1);
    const changed = pipelineChangelog.replace("$fullName", "$otherName");
    await assert.rejects(
      () => runUpdate({ changelogPath: writeTemp(changed), url, database, dryRun: false, allowDestructive: true }),
      (error: unknown) => error instanceof BsonlogError && /checksum mismatch/.test(error.message),
    );
  } finally {
    await client.db(database).dropDatabase();
    await client.close();
  }
});

test("watch refuses a standalone server and resumes on a replica set", async (t) => {
  await assert.rejects(
    () =>
      runWatch({} as never, { version: "9.0.2", topology: "standalone" }, {
        database: "unused",
        audit: true,
        drift: true,
        fullDocument: false,
        fromNow: false,
        maxEvents: 1,
      }),
    /change streams are unavailable/,
  );
  const client = await reachableClient();
  if (client === null) {
    t.skip(`MongoDB is not reachable at ${url}`);
    return;
  }
  try {
    const server = await readServerInfo(client);
    if (server.topology === "standalone") {
      t.skip("change stream integration requires a replica set");
      return;
    }
    const database = `bsonlog_${randomUUID().replaceAll("-", "")}`;
    const db = client.db(database);
    const watching = runWatch(db, server, {
      database,
      collection: "events",
      audit: true,
      drift: false,
      fullDocument: false,
      fromNow: true,
      maxEvents: 1,
    });
    await db.collection("events").insertOne({ n: 1 });
    assert.equal(await watching, 1);
    const audit = await db.collection("bsonlogAudit").findOne({});
    assert.equal(audit?.["operationType"], "insert");
    const again = runWatch(db, server, {
      database,
      collection: "events",
      audit: true,
      drift: false,
      fullDocument: false,
      fromNow: false,
      maxEvents: 1,
    });
    await db.collection("events").insertOne({ n: 2 });
    assert.equal(await again, 1);
    assert.equal(await db.collection("bsonlogAudit").countDocuments(), 2);
    await db.dropDatabase();
  } finally {
    await client.close();
  }
});

async function reachableClient(): Promise<MongoClient | null> {
  const client = new MongoClient(url, { serverSelectionTimeoutMS: 2000 });
  try {
    await client.connect();
    await client.db("admin").command({ ping: 1 });
    return client;
  } catch {
    await client.close().catch(() => undefined);
    return null;
  }
}

function writeTemp(text: string): string {
  const dir = mkdtempSync(join(tmpdir(), "bsonlog-v1-"));
  const file = join(dir, "changelog.yaml");
  writeFileSync(file, text, "utf8");
  return file;
}
