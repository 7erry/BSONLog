# BSONLog

BSONLog applies an ordered YAML changelog to MongoDB.

<img src="docs/logo.png" alt="Bsonlog — MongoDB change management" width="512">

You use it to create collections and indexes from a file you review. This version stores a ledger and a lease lock in the target database.

Semantic rules for checksums, locks, and failure handling are in [docs/architecture.md](docs/architecture.md).

## Prerequisites

- Node.js 22 or later
- A MongoDB deployment you can reach with a connection string
- A YAML changelog on disk

## Install

1. Clone the repository.
2. Install dependencies and compile:

   ```bash
   npm install
   npm run build
   ```

3. Run the CLI:

   ```bash
   node dist/src/cli.js --help
   ```

   `npm link` puts `bsonlog` on your `PATH`.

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

Each changeset needs `id`, `author`, and at least one change. `comment` is optional. `rollback` is parsed and not executed.

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | Success |
| 1 | Validation or migration error |
| 2 | Lock not acquired |
| 3 | Usage error |

## Not in this version

This version does not include:

- Rollback execution
- JSON, XML, or formatted changelogs
- Include files, contexts, labels, parameters, or preconditions
- `update-count`, `mark-ran`, `clear-checksums`, or tags
- Snapshot, diff, or changelog generation
- SQL output

## Baseline

```bash
npm run typecheck
npm test
```

`npm test` compiles with `tsc` and runs `node --test`. Integration tests use `MONGODB_URL` (default `mongodb://127.0.0.1:27017`). They skip with a message when MongoDB is unreachable. They create a throwaway database and drop it afterward.
