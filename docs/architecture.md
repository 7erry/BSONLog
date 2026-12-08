# BSONLog architecture (Phase 0–1)

BSONLog applies ordered YAML changelogs to MongoDB. This version is a vertical slice: YAML changelogs, `createCollection`, `createIndex`, `validate`, `status`, `update`, `history`, a ledger, and a lease lock. It is not Liquibase feature parity.

## Runtime

- You run BSONLog on Node.js 22 as an ESM TypeScript program.
- Every control-plane call uses the official `mongodb` driver.
- BSONLog does not use `mongosh`. Parsing a changelog does not run JavaScript.
- BSONLog does not emit SQL and does not model a relational schema.

## Targets

The driver can reach a standalone server, a replica set, a sharded cluster, or Atlas. Atlas uses the same wire protocol. BSONLog does not start a transaction and does not require a replica set.

`createCollection`, `createIndexes`, `listCollections`, `listIndexes`, `hello`, and `buildInfo` exist on MongoDB 7.0 and 8.0. That is the test matrix. Older servers are untested.

## Ledger schema version 1

Both collections live in the target database. This version uses fixed names: `bsonlogChangeLog` and `bsonlogLock`.

`bsonlogChangeLog` stores one document for each changeset that was applied successfully.

| Field | Meaning |
| --- | --- |
| `schemaVersion` | `1` |
| `changeSetId`, `author`, `checksum` | Identity and the SHA-256 of canonical `{id, author, changes}` |
| `changelogFile` | Path you passed to the CLI |
| `executedAt` | Time the ledger row was written |
| `outcome` | `executed` when this run created every object; `reconciled` when at least one object was already present |
| `toolVersion` | BSONLog package version |
| `actor` | OS user, or `unknown` |
| `error` | `null` on success |

BSONLog does not write a ledger row for a failed attempt. A failed row would block a retry. The error goes to stderr. A unique index on `changeSetId` keeps one row per id.

`bsonlogLock` stores one document, `_id: "bsonlog"`, with `owner`, `acquiredAt`, and `expiresAt`.

## Checksum

The checksum is SHA-256 hex of canonical JSON. Object keys are sorted at every level. The hash covers `id`, `author`, and the normalized `changes`. `comment` and `rollback` stay out of the hash.

A stored hash that differs from the file fails `update` and `status`. The error includes the changeset id. BSONLog does not rewrite a stored hash.

## No implicit transaction

A changeset with two changes can leave the first change applied when the second fails. The next `update` is at-least-once. Objects that already match count as success (`outcome: reconciled`). BSONLog writes the ledger row only after every change in the changeset succeeds and the ledger insert succeeds.

When the ledger insert fails after the commands succeed, the next run reconciles the existing objects and inserts the row. This is not exactly-once.

## Lock

`update` acquires the lock before any migration write. Dry run does not acquire the lock and does not write.

BSONLog takes over a lock only when `expiresAt` is in the past, or when the same owner refreshes it. An unexpired lock owned by someone else is never cleared.

While `update` runs, a heartbeat extends the lease. Release deletes the document only when `owner` matches. If the process dies, the lease expires and another run can take the lock.

The default lease is 60 seconds. The default acquire timeout is 15 seconds (exit code 2). The lease uses the client clock.

## Concurrent changelogs

Two invocations against the same database share one lock, so they cannot apply changesets at the same time. They do not coordinate changeset identity across files. Different files with the same changeset id share one ledger row. The checksum check fails when the bodies differ.

## Rollback

An optional `rollback` field is parsed and kept on the model so a later phase can read it. This version does not execute it and does not invent an inverse. Destructive rollback is unsupported.

## Dry run

Dry run reads the ledger and lists collections and indexes. It writes nothing. It reports whether each object already exists. It cannot prove that a later `update` will succeed.

## Secrets

Logged connection URLs replace userinfo with `***`. Error text passed through the logger removes the raw URL and password. Ledger documents do not store the URL.

## Native scripts

BSONLog does not accept native scripts. Changelog fields do not run a shell command.

## Trust boundary

The changelog is local input, and BSONLog still validates it before any write. Unknown keys, duplicate ids, empty changes, and invalid names fail validation. Collection names `bsonlogChangeLog` and `bsonlogLock` are rejected.

## CLI

```text
bsonlog validate --changelog <file> [--url <uri>] [--database <name>]
bsonlog status   --changelog <file> --url <uri> --database <name> [--json]
bsonlog update   --changelog <file> --url <uri> --database <name> [--dry-run]
bsonlog history  --url <uri> --database <name> [--json]
```

`validate` reads the file only. URL and database are accepted so the command shape can grow, and they are unused.

Exit codes: `0` success, `1` validation or migration error, `2` lock not acquired, `3` usage error.

## Baseline commands

```bash
npm run typecheck
npm test
```

`npm test` compiles with `tsc` and runs `node --test`. Integration tests use `MONGODB_URL` (default `mongodb://127.0.0.1:27017`) and skip when the server is unreachable. They create a throwaway database and drop it afterward.

## Capability labels

Supported in this version:

- Ordered YAML changesets with a stable id, author, path, checksum, and optional comment
- `createCollection` and `createIndex`
- `validate`, `status`, `update`, `history`, and `--dry-run`
- Ledger, lease lock, JSON logs on stderr, and secret redaction

Deferred:

- JSON, XML, and formatted Mongo changelogs
- `include` and `includeAll`
- Contexts, labels, parameters, `runAlways`, `runOnChange`, dbms filters, and `failOnError`
- Preconditions
- `update-count`, `rollback`, `rollback-count`, `rollback-one`, `mark-ran`, `clear-checksums`, and `tag`
- Further change types (drop, validator, rename, `runCommand`, data changes, native script)
- Snapshot, diff, drift, and changelog generation
- Policy engine, secret-provider plugins, installers, and shell completion

Unsupported:

- SQL output and any SQL-only Liquibase command
- Implicit whole-changelog or whole-changeset transactions
- Auto-generated rollback for destructive changes
- Executing changelog `rollback` blocks (parsed only, not run)
- Arbitrary OS commands from changelog fields

## Module map

| Module | Role |
| --- | --- |
| `src/model/changeset.ts` | Normalized changeset and change types |
| `src/parse/yaml.ts` | YAML parse and structural validation |
| `src/checksum.ts` | Canonical JSON and SHA-256 |
| `src/plan/plan.ts` | Order, skip applied ids, checksum compare |
| `src/mongo/client.ts` | Connect, version, topology |
| `src/mongo/lock.ts` | Lease acquire, heartbeat, release |
| `src/mongo/ledger.ts` | Read history, insert outcome |
| `src/execute/update.ts` | Idempotent create collection and index, and the update flow |
| `src/cli.ts` | CLI |
| `src/log.ts` | JSON logs |
| `src/redact.ts` | URL and secret redaction |
