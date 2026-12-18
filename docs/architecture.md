# BSONLog architecture

## Safety semantics

BSONLog is a schema changelog tool. It applies ordered collection, index, and validator changes to MongoDB. It is not Liquibase feature parity. Parsing a changelog does not run JavaScript and does not start a transaction.

## Runtime

- You run BSONLog on Node.js 22 as an ESM TypeScript program.
- Every control-plane call uses the official `mongodb` driver.
- A `native` change runs `mongosh` with `shell: false`. The script path is an argument. Parsing does not run the script.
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

## Safety invariants

### Checksum

The checksum is SHA-256 hex of canonical JSON. Object keys are sorted at every level. The hash covers `id`, `author`, and the normalized `changes`. `comment` and `rollback` stay out of the hash.

A stored hash that differs from the file fails `update` and `status`. The error includes the changeset id. BSONLog does not rewrite a stored hash.

## No implicit transaction

A changeset with two changes can leave the first change applied when the second fails. The next `update` is at-least-once. Objects that already match count as success (`outcome: reconciled`). BSONLog writes the ledger row only after every change in the changeset succeeds and the ledger insert succeeds.

When the ledger insert fails after the commands succeed, the next run reconciles the existing objects and inserts the row. This is not exactly-once.

## Lock

`update` acquires the lock before any schema-changelog write. Dry run does not acquire the lock and does not write.

BSONLog takes over a lock only when `expiresAt` is in the past, or when the same owner refreshes it. An unexpired lock owned by someone else is never cleared.

While `update` runs, a heartbeat extends the lease. Release deletes the document only when `owner` matches. If the process dies, the lease expires and another run can take the lock.

The default lease is 60 seconds. The default acquire timeout is 15 seconds (exit code 2). The lease uses the client clock.

## Concurrent changelogs

Two invocations against the same database share one lock, so they cannot apply changesets at the same time. They do not coordinate changeset identity across files. Different files with the same changeset id share one ledger row. The checksum check fails when the bodies differ.

## Rollback

`rollback` is a non-empty sequence of changes. Rollback commands run that sequence in reverse changeset order. Within a changeset, changes run in the order you wrote them.

BSONLog does not synthesize a drop for a data change or for `createCollection`. A drop runs only when the rollback block, or a forward changeset, contains `dropCollection` or `dropIndex`. Forward `dropCollection`, `dropIndex`, `renameCollection`, `collectionValidator`, `insert`, `update`, `delete`, and `native` require a rollback block. `update` and rollback commands refuse the changeset when that block is missing.

`runOnChange` reruns a changeset when the checksum differs and then stores the new checksum. `runAlways` reruns it on every update. Other checksum mismatches still fail. `clear-checksums` is the command that rewrites a stored checksum without rerunning the change.

Tags are ledger documents with `recordType: "tag"` and `changeSetId` `bsonlog-tag:<name>`. Changeset ids cannot use that prefix. Schema version stays 1.

## Dry run

Dry run reads the ledger and lists collections and indexes. It writes nothing. It reports whether each object already exists. It cannot prove that a later `update` will succeed.

## Secrets

Logged connection URLs replace userinfo with `***`. Error text passed through the logger removes the raw URL and password. Ledger documents do not store the URL.

## Trust boundary

The changelog is local input, and BSONLog still validates it before any write. Unknown keys, duplicate ids, empty changes, and invalid names fail validation. Collection names `bsonlogChangeLog` and `bsonlogLock` are rejected.

## CLI

```text
bsonlog validate --changelog <file> [--parameter name=value]
bsonlog status   --changelog <file> --url <uri> --database <name> [--json] [--contexts <list>] [--labels <list>]
bsonlog update   --changelog <file> --url <uri> --database <name> [--dry-run] [--contexts <list>] [--labels <list>]
bsonlog update-count --changelog <file> --url <uri> --database <name> --count <n>
bsonlog rollback --changelog <file> --url <uri> --database <name> --tag <name>
bsonlog rollback-count --changelog <file> --url <uri> --database <name> --count <n>
bsonlog rollback-one --changelog <file> --url <uri> --database <name>
bsonlog mark-ran --changelog <file> --url <uri> --database <name> [--changeset <id>]
bsonlog clear-checksums --changelog <file> --url <uri> --database <name>
bsonlog tag --url <uri> --database <name> --tag <name>
bsonlog history  --url <uri> --database <name> [--json]
```

`validate` reads the file only. URL and database are accepted so the command shape can grow, and they are unused.

`bsonlog mcp` starts a Model Context Protocol server. Stdio is the default. `--http --port` listens on `127.0.0.1` at `/mcp`. Tools: `bsonlog_validate`, `bsonlog_status`, `bsonlog_drift`, `bsonlog_plan`, `bsonlog_apply`, and `bsonlog_rollback`. `bsonlog_plan` is dry-run `update`. `bsonlog_apply` is `update`. Agent workflow lives in [skills/bsonlog](../skills/bsonlog/SKILL.md) and [AGENTS.md](../AGENTS.md).

Exit codes: `0` success, `1` validation or schema-changelog error, `2` lock not acquired, `3` usage error.

## Baseline commands

```bash
npm run typecheck
npm test
```

`npm test` compiles with `tsc` and runs `node --test`. Integration tests use `MONGODB_URL` (default `mongodb://127.0.0.1:27017`) and skip when the server is unreachable. They create a throwaway database and drop it afterward.

## Capability labels

Supported in this version:

- YAML, JSON, XML, and formatted Mongo changelogs
- `include` and `includeAll`, with cycle detection and path checks
- `${parameter}` substitution, contexts, labels, and `dbms: mongodb`
- `runAlways` and `runOnChange`
- `createCollection`, `createIndex`, `dropCollection`, `dropIndex`, `collectionValidator`, `renameCollection`, allowlisted `runCommand`, `insert`, `update`, `updatePipeline`, and `delete`
- Preconditions with `HALT`, `WARN`, `MARK_RAN`, and `CONTINUE`
- `native` mongosh changesets with an explicit executor, timeout, and rollback script
- `snapshot`, `diff`, `drift`, and `generate-changelog` for collections, validators, and indexes
- `validate`, `status`, `update`, `update-count`, `history`, `rollback`, `rollback-count`, `rollback-one`, `mark-ran`, `clear-checksums`, `tag`, `watch`, `mcp`, `--dry-run`, and `--json` on update and rollback
- Ledger, tags, lease lock, JSON logs on stderr, and secret redaction

`runCommand` accepts only `ping`, `buildInfo`, `collStats`, `dbStats`, `listCollections`, `listIndexes`, `hello`, and `connectionStatus`.

## Aggregation pipelines

`updatePipeline` sends an aggregation pipeline to `updateOne` or `updateMany`. The default is `many: true`. Allowed stages are `$set`, `$unset`, `$addFields`, `$project`, `$replaceRoot`, and `$replaceWith`. BSONLog rejects `$out`, `$merge`, `$lookup`, and `$unionWith` at parse time. `$merge` and cross-collection materialization are not in this version.

The command is atomic per document. It is not a transaction across the collection. The `update` command logs that limit. A dry run lists the collection and the stage names and does not evaluate the pipeline on the server.

The changeset requires a rollback block. Each rollback change must be `update` or `updatePipeline`. BSONLog does not invent the reverse pipeline.

`collectionValidator` still applies `$jsonSchema` through `collMod`. `validationAction` is `error` or `warn`. A validator blocks or warns on later writes. It does not rewrite documents that are already stored. Use `updatePipeline` for that backfill.

## Change streams

`watch` listens on a database, or on one collection when you pass `--collection`. It requires a replica set or a sharded cluster. A standalone server exits with an error. The command does not assume Atlas.

Resume is the default. BSONLog stores the resume token in `bsonlogStream`. `--from-now` ignores the saved token once. If MongoDB cannot resume, the command exits and tells you to drop that `bsonlogStream` document. It does not skip ahead.

`--audit` appends `clusterTime`, `operationType`, `ns`, and `documentKey` to `bsonlogAudit`. `--full-document` also stores `fullDocument`. `fullDocumentBeforeChange` is stored when the server accepts `whenAvailable`. If the server rejects pre-images, BSONLog logs that and continues without them.

`--drift` logs `drop`, `rename`, `createIndexes`, `dropIndexes`, and `modify` (collMod) when no ledger row was written in the last five seconds. It does not revert the change.

`--pipeline` is a JSON file of aggregation stages passed to `watch()`. BSONLog does not run a shell. Dual-write sync between two collections is not in this version. `watch` records events. It does not transform them into another collection.

## Preconditions

A changeset can declare `preConditions` with `onFail`, `onError`, and `checks`. Checks are `databaseExists`, `collectionExists`, `indexExists`, and `documentExists`. `databaseExists` lists databases, so the MongoDB user needs permission to run `listDatabases`.

`onFail` runs when a check returns false. `onError` runs when a check throws.

| Action | Result |
| --- | --- |
| `HALT` | The command fails. BSONLog does not write a ledger row for that changeset. |
| `WARN` | BSONLog logs a warning and runs the changeset. |
| `MARK_RAN` | BSONLog writes a ledger row and does not run the changes. |
| `CONTINUE` | BSONLog skips the changeset and does not write a ledger row. |

## Retries and timeouts

Each change is retried up to 3 times when the driver reports a network or server-selection error. The Mongo client sets `socketTimeoutMS` to 30 seconds. The driver build in this repo ignores `timeoutMS`. A timeout or a lost response is an unknown outcome. The command exits non-zero and tells you to rerun `update`. The rerun reconciles objects that already match. Compare documents before you rerun a data change that is not idempotent.

`update` and rollback commands accept `--json`. The result is one JSON object on stdout.

## Native scripts

A `native` change requires `executor: mongosh`, `timeoutMs`, and either `path` or `script`. BSONLog writes an inline script to a temporary file and passes that path to `mongosh` as an argument. It does not interpolate changelog fields into a shell command.

BSONLog logs a warning that the script is trusted code. It captures stdout and stderr and redacts connection secrets before logging. A missing `mongosh` binary, a non-zero exit (including authentication failure and a script exception), or a timeout fails the command. The timeout kills the process. Rollback of a native change is another explicit `native` change in the rollback block. BSONLog does not infer one.

Set `BSONLOG_MONGOSH` when the binary is not named `mongosh` on `PATH`.

Deferred:

- `failOnError` as a changeset flag separate from preconditions
- Secret-provider plugins, installers, and shell completion

`policy` checks the resolved plan before `update` runs. It requires a rollback block on insert, update, delete, and native changes. It refuses destructive changes unless you pass `--allow-destructive`. `--naming` is an optional regular expression. Severity is `warn` or `fail`. `--json` prints the violations. `MONGODB_URL` supplies the connection string when `--url` is omitted. Shell completion is not included. A 300-changeset changelog is covered by a parse-time test. That test does not promise zero downtime.

Unsupported:

- SQL output and any SQL-only Liquibase command
- Implicit whole-changelog or whole-changeset transactions
- Auto-generated rollback
- Executing JavaScript while parsing a formatted changelog
- Arbitrary OS commands from changelog fields
- Verus proofs. BSONLog is TypeScript. The Verus badge records that Verus does not apply.

## Formats

JSON uses the same object shape as YAML. Error line numbers for JSON and XML come from the normalized YAML form.

XML supports `changeSet`, `include`, `includeAll`, `createCollection`, `createIndex`, `dropCollection`, `dropIndex`, `renameCollection`, and allowlisted `runCommand`. It does not represent insert, update, delete, validator, or native changes.

A formatted `.js` file must contain `//liquibase formatted mongodb`. Changeset lines use `//changeset author:id`. Statements are one per line: `db.createCollection`, `db.dropCollection`, `db.getCollection(...).createIndex`, `dropIndex`, and `db.runCommand` with a JSON object. `//rollback` prefixes a statement. The parser does not evaluate JavaScript.

`includeAll` lists one directory. It does not recurse. An include path must stay under the changelog directory after resolution. A cycle fails validation.

A `dbms` value other than `mongodb` (case-insensitive) skips the changeset. BSONLog does not parse SQL.

## Module map

| Module | Role |
| --- | --- |
| `src/model/changeset.ts` | Normalized changeset and change types |
| `src/parse/yaml.ts` | YAML parse and structural validation |
| `src/parse/load.ts` | File dispatch, parameters, and includes |
| `src/parse/formats.ts` | JSON, XML, and formatted Mongo conversion |
| `src/checksum.ts` | Canonical JSON and SHA-256 |
| `src/plan/plan.ts` | Order, skip applied ids, checksum compare |
| `src/mongo/client.ts` | Connect, version, topology |
| `src/mongo/lock.ts` | Lease acquire, heartbeat, release |
| `src/mongo/ledger.ts` | Read history, insert outcome |
| `src/execute/update.ts` | Idempotent create collection and index, and the update flow |
| `src/cli.ts` | CLI |
| `src/mcp.ts` | MCP server: validate, status, drift, plan, apply, rollback |
| `src/log.ts` | JSON logs |
| `src/redact.ts` | URL and secret redaction |
