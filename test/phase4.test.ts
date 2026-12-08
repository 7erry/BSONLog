import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { MongoClient } from "mongodb";
import { BsonlogError } from "../src/errors.js";
import { runNativeChange, runProcess } from "../src/execute/native.js";
import { runUpdate } from "../src/execute/update.js";
import { connectMongo } from "../src/mongo/client.js";
import { parseChangelog } from "../src/parse/load.js";

const nativeChange = {
  type: "native" as const,
  executor: "mongosh" as const,
  timeoutMs: 50,
  script: "print(1)",
};

test("parsing a native script does not execute it", () => {
  const dir = mkdtempSync(join(tmpdir(), "bsonlog-native-"));
  const file = join(dir, "changelog.yaml");
  writeFileSync(
    file,
    `databaseChangeLog:
  - changeSet:
      id: scripted
      author: platform
      rollback:
        - native:
            executor: mongosh
            timeoutMs: 1000
            script: "throw new Error('rollback-ran')"
      changes:
        - native:
            executor: mongosh
            timeoutMs: 1000
            script: "throw new Error('forward-ran')"
`,
  );
  const parsed = parseChangelog(file);
  const change = parsed[0]?.changes[0];
  assert.equal(change?.type, "native");
  if (change?.type === "native") {
    assert.match(change.script ?? "", /forward-ran/);
  }
});

test("missing mongosh, bad exit, and timeout fail", async () => {
  await assert.rejects(
    () => runProcess("bsonlog-mongosh-missing", ["--version"], 1_000),
    (error: unknown) => error instanceof BsonlogError && error.message.includes("mongosh was not found"),
  );
  await assert.rejects(
    () =>
      runNativeChange(nativeChange, "changelog.yaml", "mongodb://app:s3cret-bsonlog-pw@127.0.0.1:27017", {
        run: () =>
          Promise.resolve({
            stdout: "",
            stderr: "Authentication failed s3cret-bsonlog-pw",
            exitCode: 1,
            timedOut: false,
          }),
      }),
    (error: unknown) =>
      error instanceof BsonlogError &&
      error.message.includes("mongosh failed") &&
      !error.message.includes("s3cret-bsonlog-pw"),
  );
  await assert.rejects(
    () =>
      runNativeChange(nativeChange, "changelog.yaml", "mongodb://127.0.0.1:27017", {
        run: () => Promise.resolve({ stdout: "", stderr: "", exitCode: null, timedOut: true }),
      }),
    (error: unknown) => error instanceof BsonlogError && error.message.includes("timed out"),
  );
});

const url = process.env["MONGODB_URL"] ?? "mongodb://127.0.0.1:27017";
const mongosh = spawnSync("mongosh", ["--version"], { encoding: "utf8", timeout: 5_000 });
const reachable = await canReach(url);
const nativeSkip =
  mongosh.status !== 0
    ? "mongosh is not on PATH; skipping native integration"
    : reachable
      ? false
      : `MongoDB is not reachable at ${url}; skipping native integration`;

test("mongosh runs an inline script", { skip: nativeSkip }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "bsonlog-native-it-"));
  const file = join(dir, "changelog.yaml");
  const database = `bsonlog_it_${randomUUID().replaceAll("-", "")}`;
  writeFileSync(
    file,
    `databaseChangeLog:
  - changeSet:
      id: hi
      author: platform
      rollback:
        - native:
            executor: mongosh
            timeoutMs: 20000
            script: "print('rolled')"
      changes:
        - native:
            executor: mongosh
            timeoutMs: 20000
            script: "print('bsonlog-native-ok')"
`,
  );
  const client = await connectMongo(url);
  try {
    const report = await runUpdate({ changelogPath: file, url, database, dryRun: false });
    assert.equal(report.results[0]?.outcome, "executed");
  } finally {
    await client.db(database).dropDatabase();
    await client.close();
  }
});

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
