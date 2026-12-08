import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { MongoNetworkError } from "mongodb";
import { BsonlogError } from "../src/errors.js";
import { withRetry } from "../src/execute/retry.js";
import { COMMAND_TIMEOUT_MS } from "../src/mongo/client.js";
import { parseChangelog } from "../src/parse/load.js";

test("retries transient failures and stops on other errors", async () => {
  let calls = 0;
  const value = await withRetry(async () => {
    calls += 1;
    if (calls < 3) {
      throw new MongoNetworkError("connection reset");
    }
    return "ok";
  }, 3);
  assert.equal(value, "ok");
  assert.equal(calls, 3);

  let once = 0;
  await assert.rejects(
    () =>
      withRetry(async () => {
        once += 1;
        throw new BsonlogError("no", 1);
      }, 3),
    (error: unknown) => error instanceof BsonlogError,
  );
  assert.equal(once, 1);
});

test("command timeout is bounded", () => {
  assert.equal(COMMAND_TIMEOUT_MS, 30_000);
});

test("parses precondition actions", () => {
  const dir = mkdtempSync(join(tmpdir(), "bsonlog-pre-"));
  const file = join(dir, "changelog.yaml");
  writeFileSync(
    file,
    `databaseChangeLog:
  - changeSet:
      id: gated
      author: platform
      preConditions:
        onFail: MARK_RAN
        onError: HALT
        checks:
          - collectionExists:
              collectionName: users
      changes:
        - createCollection:
            collectionName: groups
`,
  );
  const parsed = parseChangelog(file);
  assert.equal(parsed[0]?.preconditions?.onFail, "MARK_RAN");
  assert.equal(parsed[0]?.preconditions?.checks[0]?.type, "collectionExists");
});
