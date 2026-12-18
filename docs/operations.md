# Operations

## Prerequisites

- Node.js 22 or later
- A MongoDB connection string in `--url` or `MONGODB_URL`
- `mongosh` on `PATH` when the changelog contains a native change

`MONGODB_URL` is the config provider for the connection string. BSONLog does not load a plugin.

## Lock

`update` and other write commands take `bsonlogLock` in the target database. The lease is 60 seconds and the heartbeat extends it. If the process dies, wait for `expiresAt` and run the command again. Do not delete a lock that has not expired. Another live owner is refused.

## Checksum mismatch

`status` and `update` fail when a stored checksum does not match the file. Read the changeset id in the error. Restore the file to the applied text, or run `clear-checksums` when you intend to accept the new text without reapplying it. `clear-checksums` rewrites the stored hash. It does not run the change.

## Unknown outcome

A lost response or a ledger write failure exits non-zero. The message tells you the outcome is unknown. Run `update` again. BSONLog treats objects that already match as success and then writes the ledger row. Compare documents before you rerun an update or delete that is not idempotent. Do not treat a non-zero exit as proof that nothing changed.

## Destructive changes

Drops, renames, validator changes, updates, and deletes are refused unless you pass `--allow-destructive`. Data changes and native scripts still need an explicit rollback block. `policy` prints the violations. `--json` prints `{ "violations": [...] }`. `--policy-severity warn` logs the violations and continues. `fail` stops before execution.

## MCP

`bsonlog mcp` speaks MCP on stdio. `bsonlog mcp --http --port 8787` listens on `127.0.0.1` at `/mcp`. If `BSONLOG_MCP_TOKEN` is set, HTTP requests need `Authorization: Bearer <token>`. BSONLog does not host a public URL. `bsonlog_apply` and `bsonlog_rollback` take the same lock and `--allow-destructive` rules as the CLI write commands. Tool names and client setup are in the [README](../README.md#use-with-agents).

## Packaging

`npm test` is the check in `.github/workflows/ci.yml`. `npm pack --dry-run` builds the package. The published files include `dist/src`, `docs`, `skills`, `AGENTS.md`, `README.md`, and `LICENSE`. Shell completion is not included.

A changelog with hundreds of changesets is parsed in one process. BSONLog does not promise zero downtime. A changeset is not one transaction.
