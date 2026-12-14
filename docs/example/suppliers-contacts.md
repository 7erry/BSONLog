# Move supplier contactEmail into contacts

This example moves a top-level `contactEmail` string on `suppliers` into `contacts.email`, sets `contacts.phone` when it is missing, and removes `contactEmail`. The changelog is [suppliers-contacts.yaml](suppliers-contacts.yaml). A short pointer to that file also lives at [examples/suppliers-contacts.yaml](../../examples/suppliers-contacts.yaml).

The run below used database `u_f8cedada__livefromga` and the `suppliers` collection (500 documents). Set `MONGODB_URL` in the environment. Do not put the connection string on the command line.

## Before

Each supplier document stores the address as a string field and has no `contacts` object:

```json
{
  "_id": 1,
  "name": "Charles Hicks",
  "contactEmail": "shelley85@example.org"
}
```

## Changelog

`001-suppliers-contacts` is one `updatePipeline` with `many: true` and an empty filter, so it matches every document in `suppliers`.

1. `$set` writes `contacts.email` from the existing `contacts.email` when that field is already set, and from `contactEmail` otherwise (`$ifNull`).
2. The same stage writes `contacts.phone` from the existing value when it is set, and from `""` otherwise. The source documents have no phone, so the first run stores an empty string.
3. `$unset` removes `contactEmail`.

`$ifNull` keeps a second execution from wiping an email or phone that is already on `contacts`. The `rollback` block is an explicit `updatePipeline`: it copies `contacts.email` back to `contactEmail` when `contactEmail` is missing, then unsets `contacts`.

## Apply

1. Validate the file:

   ```bash
   bsonlog validate --changelog docs/example/suppliers-contacts.yaml --json
   ```

2. Preview the write. `--dry-run` does not change the database:

   ```bash
   bsonlog update --changelog docs/example/suppliers-contacts.yaml --database u_f8cedada__livefromga --dry-run --json
   ```

3. Apply it. `updatePipeline` is a data change, so the command requires `--allow-destructive`:

   ```bash
   bsonlog update --changelog docs/example/suppliers-contacts.yaml --database u_f8cedada__livefromga --allow-destructive --json
   ```

   The first run reports outcome `executed` for `001-suppliers-contacts`.

4. Read the ledger state:

   ```bash
   bsonlog status --changelog docs/example/suppliers-contacts.yaml --database u_f8cedada__livefromga --json
   ```

5. Replay the same update:

   ```bash
   bsonlog update --changelog docs/example/suppliers-contacts.yaml --database u_f8cedada__livefromga --allow-destructive --json
   ```

   Replaying `update` skips the changeset. The ledger still has one row for `001-suppliers-contacts`.

## After

`contactEmail` is gone. The address is `contacts.email`, and `contacts.phone` is `""` because the source had no phone:

```json
{
  "_id": 1,
  "name": "Charles Hicks",
  "contacts": {
    "email": "shelley85@example.org",
    "phone": ""
  }
}
```
