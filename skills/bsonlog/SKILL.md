---
name: bsonlog
description: Apply an ordered MongoDB changelog with BSONLog. Use when writing, validating, or applying a BSONLog YAML or JSON changelog, or when checking ledger status, snapshot drift, or rollback. Compare status (and drift when a snapshot exists) before editing. Prefer updatePipeline over a native script. Write an explicit rollback for data changes, drops, renames, and validators. Pass --allow-destructive for destructive update. Validate the file, dry-run update, and run update only after the user confirms. Do not invent a rollback.
---

# BSONLog

BSONLog is a schema changelog tool. It applies an ordered changelog of collections, indexes, and validators to one MongoDB database and records each changeset in `bsonlogChangeLog`. Connection string: `--url` or `MONGODB_URL`.

## 1. Compare before editing

```bash
bsonlog status --changelog changelog.yaml --database app
```

When a snapshot file exists, compare the live database to it:

```bash
bsonlog drift --database app --snapshot snapshot.json
```

`drift` diffs the snapshot. It does not watch a change stream. A checksum mismatch on `status` stops the work until the file and the ledger match.

## 2. Author the changelog

Write YAML or JSON. Shape and allowed change types: [references/changelog-schema.md](references/changelog-schema.md).

Prefer `updatePipeline` over `native`. A `native` change needs `mongosh` and a script you wrote.

Write the rollback yourself. BSONLog does not invent one. Data changes, drops, renames, and validators need an explicit `rollback` sequence. Patterns: [references/rollback-patterns.md](references/rollback-patterns.md).

`update`, `updatePipeline`, `delete`, `dropCollection`, `dropIndex`, `renameCollection`, and `collectionValidator` are destructive. `update` refuses them unless you pass `--allow-destructive`.

## 3. Validate before any write

```bash
bsonlog validate --changelog changelog.yaml
```

`validate` reads the file only. It does not connect to MongoDB.

## 4. Dry-run, then update after confirmation

```bash
bsonlog update --changelog changelog.yaml --database app --dry-run
```

`--dry-run` does not lock and does not write. Run the real update only after the user confirms:

```bash
bsonlog update --changelog changelog.yaml --database app
```

Add `--allow-destructive` when the pending changes include a destructive change. The CLI command is `update`. There is no `bsonlog apply` command.

When an MCP client is already connected, the same steps map to `bsonlog_status`, `bsonlog_drift`, `bsonlog_validate`, `bsonlog_plan`, and `bsonlog_apply` (after confirmation). Tool setup is in the README.
