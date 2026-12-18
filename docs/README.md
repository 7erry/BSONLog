# Documentation

The project overview and quick start are in the repository [README.md](../README.md).

- [architecture.md](architecture.md) — Safety semantics, runtime, ledger, checksums, locks, and what BSONLog does not do.
- [operations.md](operations.md) — Lock lease, checksum mismatch, unknown outcome, and destructive-change policy.
- [example/suppliers-contacts.md](example/suppliers-contacts.md) — Worked update that moves `suppliers.contactEmail` into `contacts.email` and records an empty `contacts.phone`.
- [AGENTS.md](../AGENTS.md) — CLI workflow for agents and CI, including `--json` and exit codes.
- [skills/bsonlog](../skills/bsonlog/SKILL.md) — Agent skill. It drives the CLI. MCP setup and the six tool names are in the [README](../README.md#use-with-agents).
