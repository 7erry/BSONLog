# BSONLog for AI Agents and CI

This document explains how AI agents (Claude, GPT, Cursor, etc.) and CI pipelines should interact with the BSONLog CLI.

## Agent skill

Load `skills/bsonlog` (copy it to `.claude/skills/bsonlog` or `~/.claude/skills/bsonlog`, or install with `npx skills add 7erry/BSONLog`). Follow that skill's CLI workflow: `status`, `drift` when a snapshot exists, `validate`, `update --dry-run`, then `update` only after the user confirms. The CLI command that writes is `update`. `bsonlog_apply` is the MCP tool name, not a CLI command.

## Quick Reference

| Task | Command |
|------|---------|
| Validate changelog | `bsonlog validate --changelog file.yaml --json` |
| Check status | `bsonlog status --changelog file.yaml --database db --json` |
| Preview changes | `bsonlog update --changelog file.yaml --database db --dry-run --json` |
| Apply changes | `bsonlog update --changelog file.yaml --database db --json` |
| Generate from existing DB | `bsonlog generate --database db --all --out changelog.yaml --json` |
| View history | `bsonlog history --database db --json` |

## Exit Codes

Always check exit codes before parsing output:

| Code | Meaning | Action |
|------|---------|--------|
| 0 | Success | Parse stdout as expected |
| 1 | Validation/migration error | Parse error from stderr JSON log |
| 2 | Lock not acquired | Retry after delay, or report conflict |
| 3 | Usage error | Fix command arguments |

## JSON Output Mode

**Always use `--json`** for machine-readable output. All commands support it except `watch` (which streams NDJSON events to stderr) and `mcp` (which speaks MCP protocol).

```bash
# Validate returns structured result
bsonlog validate --changelog changelog.yaml --json
# Output: {"valid":true,"changesets":5}

# Status shows each changeset's state
bsonlog status --changelog changelog.yaml --database myapp --json
# Output: {"server":{"version":"7.0.0","topology":"replicaset"},"changeSets":[{"id":"001","action":"pending",...}]}

# Update returns results array
bsonlog update --changelog changelog.yaml --database myapp --json
# Output: {"results":[{"id":"001-users","outcome":"applied"}],"checks":[]}
```

## Environment Variables

| Variable | Purpose |
|----------|---------|
| `MONGODB_URL` | Default MongoDB connection string (avoid passing credentials on command line) |

## Non-Interactive Operation

BSONLog is fully non-interactive. It never prompts for input. All decisions must be made via command-line flags:

- `--allow-destructive` - Required for drop, rename, validator, update, delete operations
- `--dry-run` - Preview without writing
- `--json` - Machine-readable output

## Workflow: Adopting BSONLog on Existing Database

```bash
# 1. Generate changelog from existing collections
bsonlog generate --database myapp --all --out changelog.yaml --schema-out schemas.json --json

# 2. Validate the generated changelog
bsonlog validate --changelog changelog.yaml --json

# 3. Mark existing state as applied (no changes needed)
bsonlog mark-ran --changelog changelog.yaml --database myapp --json

# 4. Verify no drift
bsonlog update --changelog changelog.yaml --database myapp --dry-run --json
# Shows each changeset as skipped: {"results":[{"id":"generated-001-users","outcome":"skipped"}],"checks":[]}
```

## Workflow: Applying Migrations in CI

```bash
#!/bin/bash
set -e

# 1. Validate changelog syntax
result=$(bsonlog validate --changelog changelog.yaml --json)
if [ "$(echo "$result" | jq -r '.valid')" != "true" ]; then
  echo "Validation failed"
  exit 1
fi

# 2. Check for checksum mismatches
bsonlog status --changelog changelog.yaml --database "$DB_NAME" --json

# 3. Preview changes
bsonlog update --changelog changelog.yaml --database "$DB_NAME" --dry-run --json

# 4. Apply changes
bsonlog update --changelog changelog.yaml --database "$DB_NAME" --json
```

## Workflow: Safe Rollback

```bash
# 1. Create a tag before risky changes
bsonlog tag --database myapp --tag pre-v2 --json

# 2. Apply changes
bsonlog update --changelog changelog.yaml --database myapp --json

# 3. If something goes wrong, roll back
bsonlog rollback --changelog changelog.yaml --database myapp --tag pre-v2 --allow-destructive --json
```

## Error Handling

Errors are logged as JSON to stderr:

```json
{"time":"2024-01-15T10:30:00.000Z","level":"error","message":"Checksum mismatch for changeset \"001-users\"..."}
```

Parse the `message` field for the error description.

## Checksum Mismatches

If you see `checksum-mismatch` in status output:

1. The changelog file changed after a changeset was applied
2. Options:
   - Restore the original changelog file
   - Run `bsonlog clear-checksums` to accept the new version (use with caution)

## Lock Conflicts (Exit Code 2)

BSONLog uses a lease lock to prevent concurrent modifications:

- Lock TTL: 60 seconds with heartbeat
- If you get exit code 2, another process holds the lock
- Retry after a few seconds, or investigate the other process

## Best Practices for Agents

1. **Always use `--json`** for parsing output
2. **Check exit codes** before parsing stdout
3. **Use `--dry-run` first** to preview changes
4. **Set `MONGODB_URL`** via environment, not command line (avoids credential exposure)
5. **Validate before applying** to catch syntax errors early
6. **Create tags** before destructive operations for safe rollback
7. **Use `--allow-destructive` explicitly** when needed (never assume)

## Schema Inference

The `generate` command can infer JSON schemas from document samples:

```bash
bsonlog generate --database myapp --collection users --sample 500 --out users.yaml --json
```

The `--sample` flag controls how many documents to analyze. Higher values give more accurate schemas but take longer.

## MCP Integration

For Claude/Cursor integration via Model Context Protocol:

```bash
# Start MCP server (stdio mode for Claude Desktop)
bsonlog mcp

# HTTP mode listens on 127.0.0.1 at /mcp
bsonlog mcp --http --port 8787
```

If `BSONLOG_MCP_TOKEN` is set, HTTP requests need `Authorization: Bearer <token>`. BSONLog does not host a public URL.

MCP tools: `bsonlog_validate`, `bsonlog_status`, `bsonlog_drift`, `bsonlog_plan`, `bsonlog_apply`, and `bsonlog_rollback`. These six tools are not a 1:1 map of every CLI command. `bsonlog_plan` is CLI `update --dry-run`. `bsonlog_apply` is CLI `update`. `validate` does not need MongoDB. The others use `MONGODB_URL` or a `url` argument.
