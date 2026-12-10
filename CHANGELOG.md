# Changelog

## [1.2.0] - 2026-12-10

### Added

- `history` command to list applied changesets from the ledger
- `generate` command to create changelogs from existing database collections
  - Introspects indexes (preserving key order), validators, and collection options
  - Infers JSON schema from sampled documents when no validator exists (`--sample` flag)
  - Supports `--collection <name>` for one collection or `--all` for entire database
  - Writes both changelog and optional schema output file
- `--json` output flag on all commands for machine-readable output
- Comprehensive `--help` text with examples for every command
- Exit code documentation in help output
- `AGENTS.md` guide for AI agents and CI integration
- `--version` flag

### Changed

- **Breaking**: Checksums now preserve compound index key order. Existing stored checksums for changesets with compound indexes (multiple keys) will no longer match and will report as `checksum-mismatch`. Single-key indexes are unaffected. Run `bsonlog clear-checksums` to update stored checksums after upgrading.
- Improved error messages with actionable guidance
- All commands now fully non-interactive (no prompts)

### Fixed

- Snapshots now preserve the actual index key order from MongoDB instead of sorting alphabetically. This ensures `{userId:1, createdAt:-1}` and `{createdAt:-1, userId:1}` are correctly recognized as different indexes.
