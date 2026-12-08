# Changelog shape

Root key is `databaseChangeLog`, a non-empty sequence. Each item is one `changeSet` (or `include` / `includeAll`).

Required changeset fields:

- `id` — string. The prefix `bsonlog-tag:` is reserved.
- `author` — string.
- `changes` — non-empty sequence. Each item is one operation.

Optional: `comment`, `rollback`, `contexts`, `labels`, `dbms`, `runAlways`, `runOnChange`, `preConditions`.

Change types the parser accepts:

- `createCollection` — `collectionName`
- `createIndex` — `collectionName`, `keys`, optional `options.unique`, `options.name`
- `dropCollection` — `collectionName`
- `dropIndex` — `collectionName`, `indexName`
- `collectionValidator` — `collectionName`, `validator`, optional `validationLevel` (`off`, `strict`, `moderate`), optional `validationAction` (`error`, `warn`)
- `renameCollection` — `collectionName`, `newName`
- `runCommand` — allowlisted command name and `arguments`
- `insert` — `collectionName`, `documents`
- `update` — `collectionName`, `filter`, `update`, optional `many`
- `updatePipeline` — `collectionName`, `filter`, `pipeline`, optional `many` (default true)
- `delete` — `collectionName`, `filter`, optional `many`
- `native` — `executor: mongosh`, `timeoutMs`, and `path` or `script`

`updatePipeline` stages must be exactly one of:

- `$set`
- `$unset`
- `$addFields`
- `$project`
- `$replaceRoot`
- `$replaceWith`

Each stage is a one-key map. Any other stage name fails validation.

Reserved collection names (do not use them as application collections):

- `bsonlogChangeLog`
- `bsonlogLock`
- `bsonlogStream`
- `bsonlogAudit`

`${name}` is replaced from `--parameter name=value` before parsing. A missing parameter fails validation. `dbms` other than `mongodb` is skipped at plan time.
