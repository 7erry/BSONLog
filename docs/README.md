# Documentation

The project overview and quick start are in the repository [README.md](../README.md).

- [architecture.md](architecture.md) — Safety semantics, runtime, ledger, checksums, locks, and what BSONLog does not do.
- [operations.md](operations.md) — Lock lease, checksum mismatch, unknown outcome, and destructive-change policy.
- [example/suppliers-contacts.md](example/suppliers-contacts.md) — Worked update that moves `suppliers.contactEmail` into `contacts.email` and records an empty `contacts.phone`.
