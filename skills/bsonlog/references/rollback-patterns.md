# Rollback patterns

You write the `rollback` sequence. BSONLog runs it only when you run a rollback command. It does not invent a reverse change.

A changeset that uses `updatePipeline` may roll back only with `update` or `updatePipeline`. Any other rollback change fails. Do not guess an inverse pipeline. Write the documents you want restored.

`insert`, `update`, `updatePipeline`, `delete`, and `native` require a non-empty `rollback` before `update` runs. Write a rollback for drops, renames, and validators as well. A drop rollback can recreate the collection; it does not restore documents.

Destructive changes also need `--allow-destructive` on `update` or `rollback`.

## createCollection

```yaml
databaseChangeLog:
  - changeSet:
      id: "001-users"
      author: platform
      changes:
        - createCollection:
            collectionName: users
      rollback:
        - dropCollection:
            collectionName: users
```

## updatePipeline

The rollback is another pipeline you wrote. It is not generated from the forward stage.

```yaml
databaseChangeLog:
  - changeSet:
      id: "002-activate"
      author: platform
      changes:
        - updatePipeline:
            collectionName: users
            filter: { status: "new" }
            many: true
            pipeline:
              - $set: { status: "active" }
      rollback:
        - updatePipeline:
            collectionName: users
            filter: { status: "active" }
            many: true
            pipeline:
              - $set: { status: "new" }
```
