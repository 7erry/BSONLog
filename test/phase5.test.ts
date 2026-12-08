import assert from "node:assert/strict";
import { test } from "node:test";
import type { CollectionSnapshot, DatabaseSnapshot } from "../src/snapshot/snapshot.js";
import { changelogYaml, diffSnapshots, normalizeSnapshot, serializeSnapshot } from "../src/snapshot/snapshot.js";
import { parseChangelogText } from "../src/parse/yaml.js";

function collection(name: string): CollectionSnapshot {
  return {
    name,
    validator: null,
    validationLevel: null,
    validationAction: null,
    indexes: [
      { name: "_id_", keys: { _id: 1 }, unique: false },
      { name: "users_email_unique", keys: { email: 1 }, unique: true },
    ],
  };
}

function snap(collections: CollectionSnapshot[], unsupported: string[] = []): DatabaseSnapshot {
  return normalizeSnapshot({ database: "app", collections, unsupported });
}

test("diff direction follows rename and lists an unsupported object", () => {
  const forward = diffSnapshots(snap([collection("users")]), snap([collection("people")], ["view stats is not representable"]));
  const backward = diffSnapshots(snap([collection("people")]), snap([collection("users")]));
  assert.equal(forward.changes[0]?.type, "renameCollection");
  if (forward.changes[0]?.type === "renameCollection") {
    assert.equal(forward.changes[0].collectionName, "users");
    assert.equal(forward.changes[0].newName, "people");
  }
  assert.equal(backward.changes[0]?.type, "renameCollection");
  if (backward.changes[0]?.type === "renameCollection") {
    assert.equal(backward.changes[0].collectionName, "people");
    assert.equal(backward.changes[0].newName, "users");
  }
  assert.ok(forward.unsupported.some((item) => item.includes("view stats")));
});

test("generated changelog round-trips createCollection and createIndex", () => {
  const from = snap([]);
  const to = snap([collection("users")]);
  const yaml = changelogYaml(diffSnapshots(from, to));
  const parsed = parseChangelogText(yaml, "generated.yaml");
  const types = parsed.flatMap((changeSet) => changeSet.changes.map((change) => change.type));
  assert.deepEqual(types, ["createCollection", "createIndex"]);
});

test("snapshot key order is stable", () => {
  const left = serializeSnapshot({
    database: "app",
    collections: [
      {
        name: "users",
        validator: { b: 1, a: { d: 1, c: 1 } },
        validationLevel: null,
        validationAction: null,
        indexes: [{ name: "b", keys: { z: 1, a: -1 }, unique: false }],
      },
    ],
    unsupported: [],
  });
  const right = serializeSnapshot({
    database: "app",
    collections: [
      {
        name: "users",
        validator: { a: { c: 1, d: 1 }, b: 1 },
        validationLevel: null,
        validationAction: null,
        indexes: [{ name: "b", keys: { a: -1, z: 1 }, unique: false }],
      },
    ],
    unsupported: [],
  });
  assert.equal(left, right);
});
