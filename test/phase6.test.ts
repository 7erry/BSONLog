import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BsonlogError } from "../src/errors.js";
import { parseChangelog } from "../src/parse/load.js";
import { enforcePolicy, evaluatePolicy } from "../src/policy.js";
import { resolveMongoUrl } from "../src/mongo/url.js";

test("policy fails destructive changes and warns when asked", () => {
  const dir = mkdtempSync(join(tmpdir(), "bsonlog-policy-"));
  const file = join(dir, "changelog.yaml");
  writeFileSync(
    file,
    `databaseChangeLog:
  - changeSet:
      id: drop-users
      author: platform
      rollback:
        - createCollection:
            collectionName: users
      changes:
        - dropCollection:
            collectionName: users
  - changeSet:
      id: seed
      author: platform
      changes:
        - insert:
            collectionName: groups
            documents:
              - { _id: 1 }
`,
  );
  const changeSets = parseChangelog(file);
  assert.throws(
    () => enforcePolicy(changeSets, { allowDestructive: false, severity: "fail", naming: /^users$/ }),
    (error: unknown) => error instanceof BsonlogError && error.message.includes("destructive"),
  );
  const warnings = evaluatePolicy(changeSets, { allowDestructive: true, severity: "warn" });
  assert.ok(warnings.some((item) => item.rule === "rollback" && item.severity === "warn"));
  const named = evaluatePolicy([changeSets[0]!], {
    allowDestructive: true,
    severity: "fail",
    naming: /^users$/,
  });
  assert.equal(named.length, 0);
});

test("MONGODB_URL supplies the connection string", () => {
  const previous = process.env["MONGODB_URL"];
  process.env["MONGODB_URL"] = "mongodb://127.0.0.1:27017";
  try {
    assert.equal(resolveMongoUrl(undefined), "mongodb://127.0.0.1:27017");
    assert.equal(resolveMongoUrl("mongodb://explicit"), "mongodb://explicit");
  } finally {
    if (previous === undefined) {
      delete process.env["MONGODB_URL"];
    } else {
      process.env["MONGODB_URL"] = previous;
    }
  }
});

test("a large changelog parses within two seconds", () => {
  const changes = Array.from({ length: 300 }, (_value, index) => {
    const id = String(index + 1).padStart(3, "0");
    return `  - changeSet:
      id: "c${id}"
      author: platform
      changes:
        - createCollection:
            collectionName: col_${id}
`;
  }).join("");
  const started = Date.now();
  const parsed = parseChangelogText(changes);
  assert.equal(parsed.length, 300);
  assert.ok(Date.now() - started < 2_000);
});

function parseChangelogText(body: string): ReturnType<typeof parseChangelog> {
  const dir = mkdtempSync(join(tmpdir(), "bsonlog-perf-"));
  const file = join(dir, "changelog.yaml");
  writeFileSync(file, `databaseChangeLog:\n${body}`);
  return parseChangelog(file);
}
