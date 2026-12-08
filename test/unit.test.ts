import assert from "node:assert/strict";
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
