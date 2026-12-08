import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { changesetChecksum } from "../src/checksum.js";
import { BsonlogError } from "../src/errors.js";
import { assertExplicitRollback } from "../src/execute/change.js";
import { parseChangelog } from "../src/parse/load.js";
import { buildPlan } from "../src/plan/plan.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "../../test/fixture");

test("yaml json and xml resolve to the same plan", () => {
  const yaml = parseChangelog(join(root, "changelog.yaml"));
  const json = parseChangelog(join(root, "changelog.json"));
  const xml = parseChangelog(join(root, "changelog.xml"));
  const formatted = parseChangelog(join(root, "changelog.js"));
  const plans = [yaml, json, xml, formatted].map((changeSets) =>
    buildPlan(changeSets, []).map((item) => ({
      id: item.changeSet.id,
      author: item.changeSet.author,
      action: item.action,
      checksum: item.checksum,
      changes: item.changeSet.changes,
    })),
  );
  assert.deepEqual(plans[1], plans[0]);
  assert.deepEqual(plans[2], plans[0]);
  assert.deepEqual(plans[3], plans[0]);
  assert.equal(plans[0]?.[0]?.checksum, changesetChecksum(yaml[0]!));
});

test("include cycle and path escape fail", () => {
  const dir = mkdtempSync(join(tmpdir(), "bsonlog-include-"));
  writeFileSync(
    join(dir, "a.yaml"),
    `databaseChangeLog:
  - include:
      file: b.yaml
`,
  );
  writeFileSync(
    join(dir, "b.yaml"),
    `databaseChangeLog:
  - include:
      file: a.yaml
`,
  );
  assert.throws(
    () => parseChangelog(join(dir, "a.yaml")),
    (error: unknown) => error instanceof BsonlogError && error.message.includes("include cycle"),
  );
  writeFileSync(
    join(dir, "escape.yaml"),
    `databaseChangeLog:
  - include:
      file: ../outside.yaml
`,
  );
  assert.throws(
    () => parseChangelog(join(dir, "escape.yaml")),
    (error: unknown) => error instanceof BsonlogError && error.message.includes("escapes changelog directory"),
  );
});

test("missing parameter fails and a supplied parameter parses", () => {
  const dir = mkdtempSync(join(tmpdir(), "bsonlog-param-"));
  const file = join(dir, "changelog.yaml");
  writeFileSync(
    file,
    `databaseChangeLog:
  - changeSet:
      id: "\${changeId}"
      author: platform
      changes:
        - createCollection:
            collectionName: users
`,
  );
  assert.throws(
    () => parseChangelog(file),
    (error: unknown) => error instanceof BsonlogError && error.message.includes("missing parameter changeId"),
  );
  const parsed = parseChangelog(file, { parameters: { changeId: "001-users" } });
  assert.equal(parsed[0]?.id, "001-users");
});

test("dbms other than mongodb is skipped and runOnChange avoids a checksum failure", () => {
  const dir = mkdtempSync(join(tmpdir(), "bsonlog-filter-"));
  const file = join(dir, "changelog.yaml");
  writeFileSync(
    file,
    `databaseChangeLog:
  - changeSet:
      id: sql-one
      author: platform
      dbms: postgresql
      changes:
        - createCollection:
            collectionName: users
  - changeSet:
      id: mongo-one
      author: platform
      dbms: mongodb
      runOnChange: true
      contexts: [app]
      changes:
        - createCollection:
            collectionName: users
`,
  );
  const changeSets = parseChangelog(file);
  const plan = buildPlan(changeSets, [{ changeSetId: "mongo-one", checksum: "stale" }], { contexts: ["app"] });
  assert.equal(plan[0]?.action, "skipped");
  assert.equal(plan[1]?.action, "pending");
  const hidden = buildPlan(changeSets, [], { contexts: ["other"] });
  assert.equal(hidden[1]?.action, "skipped");
});

test("data changes without rollback are refused", () => {
  const dir = mkdtempSync(join(tmpdir(), "bsonlog-rollback-"));
  const file = join(dir, "changelog.yaml");
  writeFileSync(
    file,
    `databaseChangeLog:
  - changeSet:
      id: seed
      author: platform
      changes:
        - insert:
            collectionName: users
            documents:
              - { _id: 1, name: ada }
`,
  );
  const changeSets = parseChangelog(file);
  assert.throws(
    () => assertExplicitRollback(changeSets),
    (error: unknown) => error instanceof BsonlogError && error.message.includes("requires an explicit rollback"),
  );
});

test("unknown runCommand is rejected at parse time", () => {
  const dir = mkdtempSync(join(tmpdir(), "bsonlog-cmd-"));
  const file = join(dir, "changelog.yaml");
  writeFileSync(
    file,
    `databaseChangeLog:
  - changeSet:
      id: bad-cmd
      author: platform
      changes:
        - runCommand:
            command: eval
`,
  );
  assert.throws(
    () => parseChangelog(file),
    (error: unknown) => error instanceof BsonlogError && error.message.includes("not allowlisted"),
  );
});
