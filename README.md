<p align="center">
  <img src="docs/logo.png" width="512" alt="BSONLog — MongoDB change management">
</p>

<p align="center">
  <a href="https://github.com/7erry/BSONLog/releases/latest"><img src="https://img.shields.io/github/v/release/7erry/BSONLog?color=orange&amp;label=Latest%20Release" alt="Latest Release"></a>
  <a href="https://github.com/7erry/BSONLog/actions/workflows/ci.yml"><img src="https://github.com/7erry/BSONLog/actions/workflows/ci.yml/badge.svg" alt="CI Status"></a>
  <a href="https://github.com/7erry/BSONLog/blob/main/docs/architecture.md#safety-semantics"><img src="https://img.shields.io/badge/verus-does%20not%20apply-lightgrey" alt="verus" title="Verus does not apply. BSONLog is TypeScript."></a>
  <a href="https://github.com/7erry/BSONLog/blob/main/docs/architecture.md#safety-invariants"><img src="https://img.shields.io/badge/invariants-documented-blue" alt="invariants" title="Checksum, lock, no implicit transaction, and no invented rollback."></a>
  <a href="https://github.com/7erry/BSONLog/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="License"></a>
</p>

BSONLog keeps MongoDB schema and data changes in a versioned changelog, then applies that changelog the same way in every environment.

A one-off `mongosh` script does not record what already ran, does not fail when the file changes under you, and does not roll back unless you wrote the inverse. BSONLog stores each applied changeset, refuses a checksum mismatch, and runs rollback only when the changelog defines it. It is a migration tool. It is not a log format and it does not replace JSON application logs.

## Installation

```bash
npm install bsonlog
```

This installs the `bsonlog` CLI globally accessible via `npx bsonlog` or locally in your project.

## Quick Start

1. Create a changelog file `changelog.yaml`:

```yaml
databaseChangeLog:
  - changeSet:
      id: "001-users"
      author: "platform"
      changes:
        - createCollection:
            collectionName: users
```

2. Set your MongoDB connection and run:

```bash
export MONGODB_URL="mongodb://127.0.0.1:27017"
npx bsonlog validate --changelog changelog.yaml
npx bsonlog update --changelog changelog.yaml --database app --dry-run
npx bsonlog update --changelog changelog.yaml --database app
```

`validate` reads only the file. `update` writes collections and a ledger in the `app` database. Run it again and the same changeset is skipped.

## Why a changelog, not an ad-hoc script

| | Ad-hoc script | BSONLog |
| --- | --- | --- |
| Record of what ran | None, unless you build one | Ledger row per changeset |
| Second apply | Can repeat the work | Skips changesets that already match |
| File edited after apply | Silent | Checksum mismatch fails the run |
| Rollback | Only if you still have the inverse | Runs the rollback block you wrote |
| Preview | Whatever the script prints | `update --dry-run` writes nothing |

This table is the workflow difference. BSONLog does not publish file-size or write-throughput numbers, and it does not make MongoDB inserts smaller than JSON.

You can also run a server-side `updatePipeline`, record change-stream events with `watch` on a replica set, and call the same actions from `bsonlog mcp`. Rules for checksums, locks, and failures are in [docs/architecture.md](docs/architecture.md).

## Prerequisites

- Node.js 22 or later
- A MongoDB deployment you can reach with a connection string
- A YAML, JSON, XML, or formatted Mongo changelog on disk

## Development Setup

To contribute or run from source:

```bash
git clone https://github.com/7erry/BSONLog.git
cd BSONLog
npm install
npm run build
npm link
```

Then run the CLI with `bsonlog --help`.

## Validate a changelog

`validate` reads the changelog file. It does not connect to MongoDB. `--url` and `--database` are accepted and unused.

```bash
bsonlog validate --changelog changelog.yaml
```

## Check status

`status` compares the changelog with the ledger in the target database.

```bash
bsonlog status --changelog changelog.yaml --url "mongodb://127.0.0.1:27017" --database app
```

Add `--json` to print the report on stdout.

A stored checksum that differs from the file fails the command and names the changeset id.

## Apply a changelog

`update` acquires the lock, applies pending changesets, and writes the ledger after each changeset succeeds.

```bash
bsonlog update --changelog changelog.yaml --url "mongodb://127.0.0.1:27017" --database app
```

`--dry-run` reads the ledger and checks whether objects exist. It does not take the lock and it does not write.

## Read history

`history` prints ledger rows for the target database.

```bash
bsonlog history --url "mongodb://127.0.0.1:27017" --database app
```

Add `--json` to print the rows on stdout.

## Example

```yaml
databaseChangeLog:
  - changeSet:
      id: "001-users"
      author: "platform"
      changes:
        - createCollection:
            collectionName: users
        - createIndex:
            collectionName: users
            keys: { email: 1 }
            options: { unique: true, name: "users_email_unique" }
```

Each changeset needs `id`, `author`, and at least one change. `comment` is optional.

`rollback` is a sequence of changes. BSONLog runs that sequence only when you run a rollback command. It does not invent a rollback. Drop, rename, validator, and data changes require a rollback block before `update` runs.

Pass `--parameter name=value` to replace `${name}` before parsing. A missing parameter fails validation.

`--contexts` and `--labels` filter changesets. A changeset with `dbms` other than `mongodb` is skipped. BSONLog does not emit SQL.

## Preconditions

Add `preConditions` when a changeset should check that a database, collection, index, or document exists. `onFail` and `onError` accept `HALT`, `WARN`, `MARK_RAN`, and `CONTINUE`. `HALT` fails the command. `WARN` logs a warning and runs the change. `MARK_RAN` records the changeset and does not run it. `CONTINUE` skips it.

`update` and the rollback commands accept `--json`.

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | Success |
| 1 | Validation or migration error |
| 2 | Lock not acquired |
| 3 | Usage error |

## Roll back, mark, and tag

`rollback-one` runs the rollback block of the latest ledger row. `rollback-count` takes `--count`. `rollback` takes `--tag` and rolls back changesets applied after that tag. Tags are stored in the ledger.

```bash
bsonlog tag --url "mongodb://127.0.0.1:27017" --database app --tag base
bsonlog rollback-one --changelog changelog.yaml --url "mongodb://127.0.0.1:27017" --database app
```

`update-count` applies at most `--count` pending changesets. `mark-ran` writes ledger rows without running changes. `clear-checksums` stores the current file checksum for rows that already exist. It does not reapply changes.

## Native scripts

A `native` change runs a `mongosh` script. Set `executor` to `mongosh`, set `timeoutMs`, and set `path` or `script`. The rollback block must contain the script you want to run on rollback. BSONLog does not invent that script. Parsing does not execute it.

You need `mongosh` on `PATH`. A missing binary, a script error, bad credentials, or a timeout fails the command.

## Snapshot and drift

`snapshot` writes a normalized JSON snapshot of collections, validators, and indexes. Control collections `bsonlogChangeLog` and `bsonlogLock` are omitted. Documents are not included.

`diff` compares two snapshot files. `drift` compares the live database with a snapshot file and lists changes that would make the database match the file. `generate-changelog` writes a changelog for differences BSONLog can represent. It prints anything it cannot represent, including views, capped collections, and document contents of a dropped collection. A generated drop includes an explicit `createCollection` rollback. That rollback does not restore documents.

Shell completion is not included.

## Not in this version

This version does not include:

- Shell completion
- SQL output

Policy checks, `MONGODB_URL`, and the operator notes are in [docs/operations.md](docs/operations.md).

Formatted `.js` changelogs are parsed and not executed. XML does not represent insert, update, delete, or validator changes. Include files must stay under the changelog directory. `includeAll` reads one directory and does not recurse.

## Use with agents

Install the skill from this repository:

```bash
npx skills add 7erry/BSONLog
```

Or copy `skills/bsonlog` to `.claude/skills/bsonlog` or `~/.claude/skills/bsonlog`.

The skill runs the CLI: `status`, `drift` when a snapshot exists, `validate`, `update --dry-run`, then `update` only after you confirm. The CLI command that writes is `update`. `apply` is the MCP tool name (`bsonlog_apply`), not a CLI command.

### Claude Code

```bash
claude mcp add bsonlog -e MONGODB_URL="mongodb://localhost:27017" -- npx bsonlog mcp
```

### Claude Desktop and Cursor

```json
{
  "mcpServers": {
    "bsonlog": {
      "command": "npx",
      "args": ["bsonlog", "mcp"],
      "env": {
        "MONGODB_URL": "mongodb://localhost:27017"
      }
    }
  }
}
```

### HTTP

`npx bsonlog mcp --http --port 8787` listens on `127.0.0.1` at `/mcp`. If `BSONLOG_MCP_TOKEN` is set, requests need `Authorization: Bearer <token>`. BSONLog does not host a public URL. Point Grok `server_url` at an HTTPS endpoint you run, for example `https://<host>/mcp`, and send that bearer token.

MCP tools: `bsonlog_validate`, `bsonlog_status`, `bsonlog_drift` (snapshot diff), `bsonlog_plan` (dry-run), `bsonlog_apply`, and `bsonlog_rollback`. `validate` does not need MongoDB. The others use `MONGODB_URL` or a `url` argument.

## Baseline

```bash
npm run typecheck
npm test
```

`npm test` compiles with `tsc` and runs `node --test`. Integration tests use `MONGODB_URL` (default `mongodb://127.0.0.1:27017`). They skip with a message when MongoDB is unreachable. They create a throwaway database and drop it afterward.
