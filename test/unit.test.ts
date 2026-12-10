import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { changesetChecksum } from "../src/checksum.js";
import { BsonlogError } from "../src/errors.js";
import { parseChangelog } from "../src/parse/load.js";
import { parseChangelogText } from "../src/parse/yaml.js";
import { redactText, redactUrl } from "../src/redact.js";

const fixture = join(dirname(fileURLToPath(import.meta.url)), "../../test/fixture/changelog.yaml");

test("parses the fixture changelog", () => {
  const changeSets = parseChangelog(fixture);
  assert.equal(changeSets.length, 1);
  const first = changeSets[0];
  assert.ok(first);
  assert.equal(first.id, "001-users");
  assert.equal(first.author, "platform");
  assert.equal(first.changes.length, 2);
  assert.equal(changesetChecksum(first).length, 64);
});

test("checksum ignores comment and changes when changes change", () => {
  const base = `databaseChangeLog:
  - changeSet:
      id: "001-users"
      author: "platform"
      comment: "ignored"
      rollback:
        - dropCollection:
            collectionName: users
      changes:
        - createCollection:
            collectionName: users
`;
  const withoutComment = `databaseChangeLog:
  - changeSet:
      id: "001-users"
      author: "platform"
      changes:
        - createCollection:
            collectionName: users
`;
  const changed = `databaseChangeLog:
  - changeSet:
      id: "001-users"
      author: "platform"
      changes:
        - createCollection:
            collectionName: other
`;
  const left = parseChangelogText(base, "base.yaml")[0];
  const right = parseChangelogText(withoutComment, "plain.yaml")[0];
  const other = parseChangelogText(changed, "changed.yaml")[0];
  assert.ok(left && right && other);
  assert.equal(changesetChecksum(left), changesetChecksum(right));
  assert.notEqual(changesetChecksum(left), changesetChecksum(other));
  assert.equal(left.comment, "ignored");
  assert.ok(left.rollback);
});

test("duplicate ids and unknown keys fail with a line", () => {
  assert.throws(
    () =>
      parseChangelogText(
        `databaseChangeLog:
  - changeSet:
      id: "a"
      author: "p"
      changes:
        - createCollection:
            collectionName: users
  - changeSet:
      id: "a"
      author: "p"
      changes:
        - createCollection:
            collectionName: groups
`,
        "dup.yaml",
      ),
    (error: unknown) => error instanceof BsonlogError && error.message.includes("dup.yaml:") && error.message.includes("duplicate"),
  );
  assert.throws(
    () =>
      parseChangelogText(
        `databaseChangeLog:
  - changeSet:
      id: "a"
      author: "p"
      unexpected: true
      changes:
        - createCollection:
            collectionName: users
`,
        "bad.yaml",
      ),
    (error: unknown) => error instanceof BsonlogError && /bad\.yaml:\d+:\d+: unknown key unexpected/.test(error.message),
  );
});

test("reserved collection names fail validation", () => {
  assert.throws(
    () =>
      parseChangelogText(
        `databaseChangeLog:
  - changeSet:
      id: "a"
      author: "p"
      changes:
        - createCollection:
            collectionName: bsonlogLock
`,
        "reserved.yaml",
      ),
    (error: unknown) => error instanceof BsonlogError && error.message.includes("reserved"),
  );
});

test("redacts URI userinfo and a repeated password", () => {
  const url = "mongodb://app:s3cret-bsonlog-pw@127.0.0.1:27017/admin";
  const redacted = redactUrl(url);
  assert.equal(redacted.includes("s3cret-bsonlog-pw"), false);
  assert.match(redacted, /mongodb:\/\/\*\*\*@127\.0\.0\.1:27017\/admin/);
  const text = redactText(`failed ${url} password s3cret-bsonlog-pw`);
  assert.equal(text.includes("s3cret-bsonlog-pw"), false);
});

test("validate --json returns structured output", () => {
  const cli = join(dirname(fileURLToPath(import.meta.url)), "../src/cli.js");
  const result = spawnSync(
    process.execPath,
    [cli, "validate", "--changelog", fixture, "--json"],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
  const parsed = JSON.parse(result.stdout) as { valid: boolean; changesets: number };
  assert.equal(parsed.valid, true);
  assert.equal(parsed.changesets, 1);
});

test("compound index key order affects checksum", () => {
  const userIdFirst = `databaseChangeLog:
  - changeSet:
      id: "001-compound"
      author: "platform"
      changes:
        - createIndex:
            collectionName: events
            keys:
              userId: 1
              createdAt: -1
            options:
              name: events_user_created
              unique: false
`;
  const createdAtFirst = `databaseChangeLog:
  - changeSet:
      id: "001-compound"
      author: "platform"
      changes:
        - createIndex:
            collectionName: events
            keys:
              createdAt: -1
              userId: 1
            options:
              name: events_user_created
              unique: false
`;
  const singleKey = `databaseChangeLog:
  - changeSet:
      id: "002-single"
      author: "platform"
      changes:
        - createIndex:
            collectionName: events
            keys:
              userId: 1
            options:
              name: events_user
              unique: false
`;
  const left = parseChangelogText(userIdFirst, "a.yaml")[0];
  const right = parseChangelogText(createdAtFirst, "b.yaml")[0];
  const single = parseChangelogText(singleKey, "c.yaml")[0];
  assert.ok(left && right && single);
  assert.notEqual(
    changesetChecksum(left),
    changesetChecksum(right),
    "different key order should produce different checksums",
  );
  assert.equal(changesetChecksum(single).length, 64, "single-key index checksum should be valid");
});
