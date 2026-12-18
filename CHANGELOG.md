# Changelog

## [1.2.0] - 2026-12-10

### Added

- `history` command to list applied changesets from the ledger
- `generate` command to create changelogs from existing database collections
  - Introspects indexes (preserving key order) and validators
  - Skips views, time-series collections, capped collections, and system.* collections with warnings
  - Collections with collation are included with a warning (collation is not reproduced)
  - Infers JSON schema from sampled documents when no validator exists (`--sample` flag) and writes it to the `--schema-out` file
  - Supports `--collection <name>` for one collection or `--all` for entire database
  - Writes both changelog and optional schema output file
- `--json` output flag on all commands for machine-readable output (except `watch` and `mcp`)
- `generate-changelog` exits 0 when snapshots are identical, exits 1 when they differ only in unsupported ways
- Comprehensive `--help` text with examples for every command
- Exit code documentation in help output
- `AGENTS.md` guide for AI agents and CI integration
- `--version` flag

### Changed

- **Breaking**: Checksums now preserve compound index key order. Existing stored checksums for changesets with compound indexes (multiple keys) will no longer match and will report as `checksum-mismatch`. Single-key indexes are unaffected. Run `bsonlog clear-checksums` to update stored checksums after upgrading.
- Improved error messages with actionable guidance
- All commands now fully non-interactive (no prompts)

### Fixed

- `generate` no longer wraps an existing `$jsonSchema` validator in a second `$jsonSchema`, which made the generated changelog fail on apply with `Unknown $jsonSchema keyword: $jsonSchema`
- `generate` no longer turns an inferred schema into a strict `collectionValidator` for collections that had no validator
- `--help` and `--version` no longer print `(outputHelp)` or a duplicate version line to stderr

- Snapshots now preserve the actual index key order from MongoDB instead of sorting alphabetically. This ensures `{userId:1, createdAt:-1}` and `{createdAt:-1, userId:1}` are correctly recognized as different indexes.

## [1.1.0] - 2026-12-08

### Added

- Agent skill at `skills/bsonlog` for CLI-driven changelog work
- MCP server (`bsonlog mcp`) with tools `bsonlog_validate`, `bsonlog_status`, `bsonlog_drift`, `bsonlog_plan`, `bsonlog_apply`, and `bsonlog_rollback`
