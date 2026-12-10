#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import { Command, CommanderError } from "commander";
import { BsonlogError, EXIT_LOCK, EXIT_USAGE, EXIT_VALIDATION } from "./errors.js";
import { runClearChecksums, runMarkRan, runRollback, runTag } from "./execute/admin.js";
import { runUpdate } from "./execute/update.js";
import { runWatch } from "./execute/watch.js";
import { generateFromDatabase } from "./generate/generate.js";
import { log } from "./log.js";
import { readLedger } from "./mongo/ledger.js";
import { withDatabase } from "./mongo/client.js";
import { resolveMongoUrl } from "./mongo/url.js";
import { evaluatePolicy } from "./policy.js";
import { parseChangelog } from "./parse/load.js";
import {
  captureSnapshot,
  changelogYaml,
  diffSnapshots,
  parseSnapshot,
  serializeSnapshot,
} from "./snapshot/snapshot.js";
import { buildPlan } from "./plan/plan.js";
import { startMcp } from "./mcp.js";
import { redactText } from "./redact.js";

const VERSION = "1.2.0";

const EXIT_CODE_HELP = `
Exit Codes:
  0  Success
  1  Validation or migration error
  2  Lock not acquired (another process holds it)
  3  Usage error (invalid arguments)
`;

async function main(): Promise<void> {
  const program = new Command();
  program
    .name("bsonlog")
    .description("MongoDB schema changelog tool with ledger tracking, checksums, and lease locking")
    .version(VERSION)
    .exitOverride()
    .configureOutput({
      writeErr: () => undefined,
      writeOut: (text: string) => {
        process.stdout.write(text);
      },
    });

  program
    .command("validate")
    .description("Validate a changelog file without connecting to MongoDB")
    .requiredOption("--changelog <file>", "Path to changelog file (YAML, JSON, or XML)")
    .option("--url <uri>", "Accepted but unused (for command shape consistency)")
    .option("--database <name>", "Accepted but unused")
    .option("--parameter <pair...>", "Variable substitution as name=value")
    .option("--json", "Output JSON: { valid: boolean, changesets: number, errors?: string[] }")
    .addHelpText("after", `
Examples:
  bsonlog validate --changelog changelog.yaml
  bsonlog validate --changelog changelog.yaml --parameter env=prod --json
${EXIT_CODE_HELP}`)
    .action(async (opts: { changelog: string; parameter?: string[]; json?: boolean }) => {
      try {
        const changeSets = parseChangelog(opts.changelog, { parameters: parameters(opts.parameter) });
        if (opts.json === true) {
          process.stdout.write(`${JSON.stringify({ valid: true, changesets: changeSets.length })}\n`);
        } else {
          process.stdout.write(`valid ${String(changeSets.length)} changesets\n`);
        }
      } catch (error) {
        if (opts.json === true) {
          const message = error instanceof Error ? error.message : String(error);
          process.stdout.write(`${JSON.stringify({ valid: false, changesets: 0, errors: [message] })}\n`);
          process.exit(EXIT_VALIDATION);
        }
        throw error;
      }
    });

  program
    .command("status")
    .description("Compare changelog with applied changesets in the database")
    .requiredOption("--changelog <file>", "Path to changelog file")
    .option("--url <uri>", "MongoDB connection string (default: MONGODB_URL env var)")
    .requiredOption("--database <name>", "Target database name")
    .option("--json", "Output JSON: { server: {...}, changeSets: [...] }")
    .option("--parameter <pair...>", "Variable substitution as name=value")
    .option("--contexts <list>", "Comma-separated context filter")
    .option("--labels <list>", "Comma-separated label filter")
    .addHelpText("after", `
Examples:
  bsonlog status --changelog changelog.yaml --database myapp
  bsonlog status --changelog changelog.yaml --database myapp --json
${EXIT_CODE_HELP}`)
    .action(async (opts: {
      changelog: string;
      url?: string;
      database: string;
      json?: boolean;
      parameter?: string[];
      contexts?: string;
      labels?: string;
    }) => {
      const changeSets = parseChangelog(opts.changelog, { parameters: parameters(opts.parameter) });
      await withDatabase(resolveMongoUrl(opts.url), opts.database, async ({ db, server }) => {
        const plan = buildPlan(changeSets, await readLedger(db), filterOf(opts.contexts, opts.labels));
        const rows = plan.map((item) => ({
          id: item.changeSet.id,
          author: item.changeSet.author,
          action: item.action,
          checksum: item.checksum,
        }));
        if (opts.json === true) {
          process.stdout.write(`${JSON.stringify({ server, changeSets: rows })}\n`);
        } else {
          process.stdout.write(`server ${server.version} ${server.topology}\n`);
          for (const row of rows) {
            process.stdout.write(`${row.id} ${row.action} ${row.checksum}\n`);
          }
        }
        const mismatch = rows.find((row) => row.action === "checksum-mismatch");
        if (mismatch !== undefined) {
          throw new BsonlogError(
            `Checksum mismatch for changeset "${mismatch.id}". The changelog file changed after it was applied. Run "bsonlog clear-checksums" to accept the new version, or restore the original file.`,
            EXIT_VALIDATION,
          );
        }
      });
    });

  program
    .command("update")
    .description("Apply pending changesets to the database")
    .requiredOption("--changelog <file>", "Path to changelog file")
    .option("--url <uri>", "MongoDB connection string (default: MONGODB_URL env var)")
    .requiredOption("--database <name>", "Target database name")
    .option("--dry-run", "Preview changes without writing (no lock acquired)")
    .option("--json", "Output JSON: { results: [...], checks: [...] }")
    .option("--parameter <pair...>", "Variable substitution as name=value")
    .option("--contexts <list>", "Comma-separated context filter")
    .option("--labels <list>", "Comma-separated label filter")
    .option("--allow-destructive", "Allow drop, rename, validator, update, and delete changes")
    .option("--naming <pattern>", "Regex pattern for allowed collection names")
    .option("--policy-severity <level>", "Policy violation handling: warn or fail", "fail")
    .addHelpText("after", `
Examples:
  bsonlog update --changelog changelog.yaml --database myapp --dry-run
  bsonlog update --changelog changelog.yaml --database myapp
  bsonlog update --changelog changelog.yaml --database myapp --json
${EXIT_CODE_HELP}`)
    .action(async (opts: {
      changelog: string;
      url?: string;
      database: string;
      dryRun?: boolean;
      json?: boolean;
      parameter?: string[];
      contexts?: string;
      labels?: string;
      allowDestructive?: boolean;
      naming?: string;
      policySeverity?: string;
    }) => {
      await printUpdate(opts, undefined);
    });

  program
    .command("update-count")
    .description("Apply up to N pending changesets")
    .requiredOption("--changelog <file>", "Path to changelog file")
    .option("--url <uri>", "MongoDB connection string (default: MONGODB_URL env var)")
    .requiredOption("--database <name>", "Target database name")
    .requiredOption("--count <n>", "Maximum number of changesets to apply")
    .option("--json", "Output JSON")
    .option("--parameter <pair...>", "Variable substitution as name=value")
    .option("--contexts <list>", "Comma-separated context filter")
    .option("--labels <list>", "Comma-separated label filter")
    .addHelpText("after", `
Examples:
  bsonlog update-count --changelog changelog.yaml --database myapp --count 1
${EXIT_CODE_HELP}`)
    .action(async (opts: {
      changelog: string;
      url?: string;
      database: string;
      count: string;
      json?: boolean;
      parameter?: string[];
      contexts?: string;
      labels?: string;
    }) => {
      await printUpdate({ ...opts, dryRun: false }, positiveInt(opts.count, "count"));
    });

  program
    .command("rollback")
    .description("Roll back changesets applied after a tag")
    .requiredOption("--changelog <file>", "Path to changelog file")
    .option("--url <uri>", "MongoDB connection string (default: MONGODB_URL env var)")
    .requiredOption("--database <name>", "Target database name")
    .requiredOption("--tag <name>", "Roll back to this tag")
    .option("--json", "Output JSON")
    .option("--parameter <pair...>", "Variable substitution as name=value")
    .option("--allow-destructive", "Allow destructive rollback changes")
    .addHelpText("after", `
Examples:
  bsonlog rollback --changelog changelog.yaml --database myapp --tag v1.0
${EXIT_CODE_HELP}`)
    .action(async (opts: {
      changelog: string;
      url?: string;
      database: string;
      tag: string;
      json?: boolean;
      parameter?: string[];
      allowDestructive?: boolean;
    }) => {
      await printRollback(opts, { tag: opts.tag });
    });

  program
    .command("rollback-count")
    .description("Roll back the N most recently applied changesets")
    .requiredOption("--changelog <file>", "Path to changelog file")
    .option("--url <uri>", "MongoDB connection string (default: MONGODB_URL env var)")
    .requiredOption("--database <name>", "Target database name")
    .requiredOption("--count <n>", "Number of changesets to roll back")
    .option("--json", "Output JSON")
    .option("--parameter <pair...>", "Variable substitution as name=value")
    .option("--allow-destructive", "Allow destructive rollback changes")
    .addHelpText("after", `
Examples:
  bsonlog rollback-count --changelog changelog.yaml --database myapp --count 2
${EXIT_CODE_HELP}`)
    .action(async (opts: {
      changelog: string;
      url?: string;
      database: string;
      count: string;
      json?: boolean;
      parameter?: string[];
      allowDestructive?: boolean;
    }) => {
      await printRollback(opts, { count: positiveInt(opts.count, "count") });
    });

  program
    .command("rollback-one")
    .description("Roll back the most recently applied changeset")
    .requiredOption("--changelog <file>", "Path to changelog file")
    .option("--url <uri>", "MongoDB connection string (default: MONGODB_URL env var)")
    .requiredOption("--database <name>", "Target database name")
    .option("--json", "Output JSON")
    .option("--parameter <pair...>", "Variable substitution as name=value")
    .option("--allow-destructive", "Allow destructive rollback changes")
    .addHelpText("after", `
Examples:
  bsonlog rollback-one --changelog changelog.yaml --database myapp
${EXIT_CODE_HELP}`)
    .action(async (opts: {
      changelog: string;
      url?: string;
      database: string;
      json?: boolean;
      parameter?: string[];
      allowDestructive?: boolean;
    }) => {
      await printRollback(opts, { count: 1 });
    });

  program
    .command("history")
    .description("List applied changesets from the ledger")
    .option("--url <uri>", "MongoDB connection string (default: MONGODB_URL env var)")
    .requiredOption("--database <name>", "Target database name")
    .option("--json", "Output JSON: { entries: [...] }")
    .addHelpText("after", `
Examples:
  bsonlog history --database myapp
  bsonlog history --database myapp --json
${EXIT_CODE_HELP}`)
    .action(async (opts: { url?: string; database: string; json?: boolean }) => {
      await withDatabase(resolveMongoUrl(opts.url), opts.database, async ({ db }) => {
        const rows = await readLedger(db);
        if (opts.json === true) {
          process.stdout.write(`${JSON.stringify({ entries: rows })}\n`);
        } else {
          for (const row of rows) {
            process.stdout.write(
              `${row.changeSetId} ${row.author} ${row.outcome} ${row.executedAt.toISOString()}\n`,
            );
          }
          if (rows.length === 0) {
            process.stdout.write("no history\n");
          }
        }
      });
    });

  program
    .command("tag")
    .description("Create a tag at the current state for rollback reference")
    .option("--url <uri>", "MongoDB connection string (default: MONGODB_URL env var)")
    .requiredOption("--database <name>", "Target database name")
    .requiredOption("--tag <name>", "Tag name")
    .option("--json", "Output JSON: { tag: string }")
    .addHelpText("after", `
Examples:
  bsonlog tag --database myapp --tag v1.0
  bsonlog tag --database myapp --tag pre-migration --json
${EXIT_CODE_HELP}`)
    .action(async (opts: { url?: string; database: string; tag: string; json?: boolean }) => {
      const tag = await runTag({
        changelogPath: "",
        url: resolveMongoUrl(opts.url),
        database: opts.database,
        tag: opts.tag,
      });
      if (opts.json === true) {
        process.stdout.write(`${JSON.stringify({ tag })}\n`);
      } else {
        process.stdout.write(`tagged ${tag}\n`);
      }
    });

  program
    .command("mark-ran")
    .description("Mark changesets as applied without running them")
    .requiredOption("--changelog <file>", "Path to changelog file")
    .option("--url <uri>", "MongoDB connection string (default: MONGODB_URL env var)")
    .requiredOption("--database <name>", "Target database name")
    .option("--changeset <id>", "Mark only this changeset (default: all pending)")
    .option("--parameter <pair...>", "Variable substitution as name=value")
    .option("--json", "Output JSON: { marked: string[] }")
    .addHelpText("after", `
Examples:
  bsonlog mark-ran --changelog changelog.yaml --database myapp
  bsonlog mark-ran --changelog changelog.yaml --database myapp --changeset 001-users
${EXIT_CODE_HELP}`)
    .action(async (opts: {
      changelog: string;
      url?: string;
      database: string;
      changeset?: string;
      parameter?: string[];
      json?: boolean;
    }) => {
      const ids = await runMarkRan({
        changelogPath: opts.changelog,
        url: resolveMongoUrl(opts.url),
        database: opts.database,
        parameters: parameters(opts.parameter),
        ...(opts.changeset !== undefined ? { changeSetId: opts.changeset } : {}),
      });
      if (opts.json === true) {
        process.stdout.write(`${JSON.stringify({ marked: ids })}\n`);
      } else {
        for (const id of ids) {
          process.stdout.write(`marked ${id}\n`);
        }
      }
    });

  program
    .command("clear-checksums")
    .description("Update stored checksums to match the current changelog file")
    .requiredOption("--changelog <file>", "Path to changelog file")
    .option("--url <uri>", "MongoDB connection string (default: MONGODB_URL env var)")
    .requiredOption("--database <name>", "Target database name")
    .option("--parameter <pair...>", "Variable substitution as name=value")
    .option("--json", "Output JSON: { cleared: string[] }")
    .addHelpText("after", `
Examples:
  bsonlog clear-checksums --changelog changelog.yaml --database myapp
${EXIT_CODE_HELP}`)
    .action(async (opts: {
      changelog: string;
      url?: string;
      database: string;
      parameter?: string[];
      json?: boolean;
    }) => {
      const ids = await runClearChecksums({
        changelogPath: opts.changelog,
        url: resolveMongoUrl(opts.url),
        database: opts.database,
        parameters: parameters(opts.parameter),
      });
      if (opts.json === true) {
        process.stdout.write(`${JSON.stringify({ cleared: ids })}\n`);
      } else {
        for (const id of ids) {
          process.stdout.write(`cleared ${id}\n`);
        }
      }
    });

  program
    .command("generate")
    .description("Generate a changelog from existing database collections")
    .option("--url <uri>", "MongoDB connection string (default: MONGODB_URL env var)")
    .requiredOption("--database <name>", "Source database name")
    .option("--collection <name>", "Generate for one collection")
    .option("--all", "Generate for all collections")
    .option("--sample <n>", "Sample size for schema inference (default: 100)", "100")
    .requiredOption("--out <file>", "Output changelog file path")
    .option("--schema-out <file>", "Also write inferred schemas to this JSON file")
    .option("--json", "Output JSON: { collections: [...], changelogFile: string, unsupported: [...] }")
    .addHelpText("after", `
Examples:
  bsonlog generate --database myapp --collection users --out changelog.yaml
  bsonlog generate --database myapp --all --out changelog.yaml --schema-out schemas.json
  bsonlog generate --database myapp --all --sample 500 --out changelog.yaml --json

This command introspects existing collections and generates a changelog that can
recreate them. It captures:
  - Collection creation
  - Indexes (preserving key order for compound indexes)
  - Existing validators/JSON schemas
  - With --schema-out, inferred JSON schemas from sampled documents for
    collections that have no validator (written to the schema file only)
${EXIT_CODE_HELP}`)
    .action(async (opts: {
      url?: string;
      database: string;
      collection?: string;
      all?: boolean;
      sample?: string;
      out: string;
      schemaOut?: string;
      json?: boolean;
    }) => {
      if (opts.collection === undefined && opts.all !== true) {
        throw new BsonlogError(
          "Specify --collection <name> for one collection, or --all for all collections",
          EXIT_USAGE,
        );
      }
      const sampleSize = positiveInt(opts.sample ?? "100", "sample");
      await withDatabase(resolveMongoUrl(opts.url), opts.database, async ({ db }) => {
        const report = await generateFromDatabase(db, {
          collection: opts.collection,
          all: opts.all,
          sample: sampleSize,
        });

        if (report.changelog === "") {
          if (opts.json === true) {
            process.stdout.write(`${JSON.stringify({
              collections: [],
              changelogFile: null,
              schemaFile: null,
              unsupported: report.unsupported,
            })}\n`);
          } else {
            for (const item of report.unsupported) {
              process.stderr.write(`warning: ${item}\n`);
            }
          }
          throw new BsonlogError("No collections found to generate changelog from", EXIT_VALIDATION);
        }

        writeFileSync(opts.out, report.changelog, "utf8");

        if (opts.schemaOut !== undefined) {
          writeFileSync(opts.schemaOut, JSON.stringify(report.schemas, null, 2), "utf8");
        }

        if (opts.json === true) {
          process.stdout.write(`${JSON.stringify({
            collections: report.schemas.map((s) => s.collection),
            changelogFile: opts.out,
            schemaFile: opts.schemaOut ?? null,
            unsupported: report.unsupported,
          })}\n`);
        } else {
          process.stdout.write(`wrote ${opts.out}\n`);
          if (opts.schemaOut !== undefined) {
            process.stdout.write(`wrote ${opts.schemaOut}\n`);
          }
          for (const item of report.unsupported) {
            process.stderr.write(`warning: ${item}\n`);
          }
          process.stdout.write(`generated ${String(report.schemas.length)} collection(s)\n`);
        }
      });
    });

  program
    .command("policy")
    .description("Check changelog against policy rules")
    .requiredOption("--changelog <file>", "Path to changelog file")
    .option("--parameter <pair...>", "Variable substitution as name=value")
    .option("--allow-destructive", "Allow destructive changes")
    .option("--naming <pattern>", "Regex pattern for allowed collection names")
    .option("--policy-severity <level>", "warn or fail", "fail")
    .option("--json", "Output JSON: { violations: [...] }")
    .addHelpText("after", `
Examples:
  bsonlog policy --changelog changelog.yaml
  bsonlog policy --changelog changelog.yaml --naming "^[a-z]+$" --json
${EXIT_CODE_HELP}`)
    .action((opts: {
      changelog: string;
      parameter?: string[];
      allowDestructive?: boolean;
      naming?: string;
      policySeverity?: string;
      json?: boolean;
    }) => {
      const changeSets = parseChangelog(opts.changelog, { parameters: parameters(opts.parameter) });
      const severity = severityOf(opts.policySeverity).policySeverity ?? "fail";
      const violations = evaluatePolicy(changeSets, {
        allowDestructive: opts.allowDestructive === true,
        severity,
        ...(opts.naming !== undefined ? { naming: new RegExp(opts.naming) } : {}),
      });
      if (opts.json === true) {
        process.stdout.write(`${JSON.stringify({ violations })}\n`);
      } else {
        for (const violation of violations) {
          process.stdout.write(`${violation.severity} ${violation.rule} ${violation.message}\n`);
        }
        if (violations.length === 0) {
          process.stdout.write("policy ok\n");
        }
      }
      if (severity === "fail" && violations.length > 0) {
        throw new BsonlogError(
          `Policy violations: ${violations.map((v) => v.message).join("; ")}`,
          EXIT_VALIDATION,
        );
      }
    });

  program
    .command("snapshot")
    .description("Capture database schema to a snapshot file")
    .option("--url <uri>", "MongoDB connection string (default: MONGODB_URL env var)")
    .requiredOption("--database <name>", "Target database name")
    .option("--out <file>", "Output snapshot file path (required unless --json)")
    .option("--json", "Output JSON to stdout instead of writing file")
    .addHelpText("after", `
Examples:
  bsonlog snapshot --database myapp --out snapshot.json
  bsonlog snapshot --database myapp --json
${EXIT_CODE_HELP}`)
    .action(async (opts: { url?: string; database: string; out?: string; json?: boolean }) => {
      if (opts.out === undefined && opts.json !== true) {
        throw new BsonlogError("--out is required unless --json is specified", EXIT_USAGE);
      }
      await withDatabase(resolveMongoUrl(opts.url), opts.database, async ({ db }) => {
        const snapshot = await captureSnapshot(db);
        if (opts.json === true) {
          process.stdout.write(serializeSnapshot(snapshot));
        } else if (opts.out !== undefined) {
          writeFileSync(opts.out, serializeSnapshot(snapshot), "utf8");
          process.stdout.write(`wrote ${opts.out}\n`);
        }
      });
    });

  program
    .command("diff")
    .description("Compare two snapshot files")
    .requiredOption("--from <file>", "Base snapshot file")
    .requiredOption("--to <file>", "Target snapshot file")
    .option("--json", "Output JSON: { changes: [...], unsupported: [...] }")
    .addHelpText("after", `
Examples:
  bsonlog diff --from before.json --to after.json
  bsonlog diff --from before.json --to after.json --json
${EXIT_CODE_HELP}`)
    .action((opts: { from: string; to: string; json?: boolean }) => {
      const report = diffSnapshots(
        parseSnapshot(readFileSync(opts.from, "utf8")),
        parseSnapshot(readFileSync(opts.to, "utf8")),
      );
      printDiff(report, opts.json === true);
    });

  program
    .command("drift")
    .description("Compare live database with a snapshot file")
    .option("--url <uri>", "MongoDB connection string (default: MONGODB_URL env var)")
    .requiredOption("--database <name>", "Target database name")
    .requiredOption("--snapshot <file>", "Snapshot file to compare against")
    .option("--json", "Output JSON: { changes: [...], unsupported: [...] }")
    .addHelpText("after", `
Examples:
  bsonlog drift --database myapp --snapshot expected.json
  bsonlog drift --database myapp --snapshot expected.json --json
${EXIT_CODE_HELP}`)
    .action(async (opts: { url?: string; database: string; snapshot: string; json?: boolean }) => {
      const target = parseSnapshot(readFileSync(opts.snapshot, "utf8"));
      await withDatabase(resolveMongoUrl(opts.url), opts.database, async ({ db }) => {
        printDiff(diffSnapshots(await captureSnapshot(db), target), opts.json === true);
      });
    });

  program
    .command("generate-changelog")
    .description("Generate a changelog from snapshot differences")
    .requiredOption("--from <file>", "Base snapshot file")
    .requiredOption("--to <file>", "Target snapshot file")
    .requiredOption("--out <file>", "Output changelog file path")
    .option("--json", "Output JSON: { file: string|null, changes: number, unsupported: [...] }")
    .addHelpText("after", `
Examples:
  bsonlog generate-changelog --from before.json --to after.json --out changes.yaml
${EXIT_CODE_HELP}`)
    .action((opts: { from: string; to: string; out: string; json?: boolean }) => {
      const report = diffSnapshots(
        parseSnapshot(readFileSync(opts.from, "utf8")),
        parseSnapshot(readFileSync(opts.to, "utf8")),
      );
      const yaml = changelogYaml(report);
      if (yaml === "") {
        if (opts.json === true) {
          process.stdout.write(`${JSON.stringify({ file: null, changes: 0, unsupported: report.unsupported })}\n`);
        } else {
          if (report.unsupported.length > 0) {
            for (const item of report.unsupported) {
              process.stderr.write(`warning: ${item}\n`);
            }
          } else {
            process.stdout.write("no changes\n");
          }
        }
        if (report.unsupported.length > 0) {
          throw new BsonlogError("Snapshots differ only in unsupported objects", EXIT_VALIDATION);
        }
        return;
      }
      writeFileSync(opts.out, yaml, "utf8");
      if (opts.json === true) {
        process.stdout.write(`${JSON.stringify({ file: opts.out, changes: report.changes.length, unsupported: report.unsupported })}\n`);
      } else {
        process.stdout.write(`wrote ${opts.out}\n`);
        for (const item of report.unsupported) {
          process.stderr.write(`warning: ${item}\n`);
        }
      }
      if (report.unsupported.length > 0) {
        throw new BsonlogError("Generated changelog omits unsupported objects", EXIT_VALIDATION);
      }
    });

  program
    .command("watch")
    .description("Watch database for changes via change streams (replica set required)")
    .option("--url <uri>", "MongoDB connection string (default: MONGODB_URL env var)")
    .requiredOption("--database <name>", "Target database name")
    .option("--collection <name>", "Watch one collection (default: entire database)")
    .option("--pipeline <file>", "JSON file of aggregation stages for filtering")
    .option("--audit", "Append events to bsonlogAudit collection")
    .option("--drift", "Log schema drift events (index, validator, drop, rename)")
    .option("--full-document", "Include fullDocument on audit events")
    .option("--from-now", "Ignore saved resume token and start from current time")
    .addHelpText("after", `
Examples:
  bsonlog watch --database myapp --audit
  bsonlog watch --database myapp --collection users --drift
${EXIT_CODE_HELP}`)
    .action(async (opts: {
      url?: string;
      database: string;
      collection?: string;
      pipeline?: string;
      audit?: boolean;
      drift?: boolean;
      fullDocument?: boolean;
      fromNow?: boolean;
    }) => {
      log("info", "watch resumes from bsonlogStream unless --from-now is set");
      await withDatabase(resolveMongoUrl(opts.url), opts.database, async ({ db, server }) => {
        const seen = await runWatch(db, server, {
          database: opts.database,
          audit: opts.audit === true,
          drift: opts.drift === true,
          fullDocument: opts.fullDocument === true,
          fromNow: opts.fromNow === true,
          ...(opts.collection !== undefined ? { collection: opts.collection } : {}),
          ...(opts.pipeline !== undefined ? { pipelinePath: opts.pipeline } : {}),
        });
        process.stdout.write(`watched ${String(seen)}\n`);
      });
    });

  program
    .command("mcp")
    .description("Start MCP (Model Context Protocol) server for AI tool integration")
    .option("--http", "Serve via HTTP at /mcp on 127.0.0.1")
    .option("--port <n>", "Port for HTTP server (requires --http)")
    .addHelpText("after", `
Examples:
  bsonlog mcp
  bsonlog mcp --http --port 8787
${EXIT_CODE_HELP}`)
    .action(async (opts: { http?: boolean; port?: string }) => {
      if (opts.http !== true) {
        if (opts.port !== undefined) {
          throw new BsonlogError("--port requires --http", EXIT_USAGE);
        }
        await startMcp({ http: false });
        return;
      }
      await startMcp({ http: true, port: positiveInt(opts.port, "port") });
    });

  try {
    await program.parseAsync(process.argv);
  } catch (error) {
    if (error instanceof CommanderError) {
      if (error.code === "commander.helpDisplayed" || error.code === "commander.version") {
        process.exit(0);
      }
      if (error.code === "commander.help") {
        // "help" shows help on stdout and exits 0. No command given shows help
        // on stderr and exits as a usage error.
        if (error.exitCode === 0) {
          process.exit(0);
        }
        process.stderr.write(program.helpInformation());
        process.exit(EXIT_USAGE);
      }
      const message = redactText(error.message);
      if (message.length > 0) {
        process.stderr.write(`${message}\n`);
      }
      process.exit(error.exitCode === 0 ? 0 : EXIT_USAGE);
    }
    if (error instanceof BsonlogError) {
      log("error", error.message);
      process.exit(error.exitCode);
    }
    const message = error instanceof Error ? error.message : String(error);
    log("error", message);
    process.exit(EXIT_VALIDATION);
  }
}

async function printUpdate(
  opts: {
    changelog: string;
    url?: string;
    database: string;
    dryRun?: boolean;
    json?: boolean;
    parameter?: string[];
    contexts?: string;
    labels?: string;
    allowDestructive?: boolean;
    naming?: string;
    policySeverity?: string;
  },
  count: number | undefined,
): Promise<void> {
  const report = await runUpdate({
    changelogPath: opts.changelog,
    url: resolveMongoUrl(opts.url),
    database: opts.database,
    dryRun: opts.dryRun === true,
    allowDestructive: opts.allowDestructive === true,
    ...(opts.naming !== undefined ? { naming: opts.naming } : {}),
    ...severityOf(opts.policySeverity),
    parameters: parameters(opts.parameter),
    ...filterOf(opts.contexts, opts.labels),
    ...(count !== undefined ? { count } : {}),
  });
  if (opts.json === true) {
    process.stdout.write(`${JSON.stringify({ results: report.results, checks: report.checks })}\n`);
    return;
  }
  for (const check of report.checks) {
    process.stdout.write(
      `dry-run ${check.id} ${check.operation} ${check.target} exists=${String(check.exists)}\n`,
    );
  }
  for (const result of report.results) {
    process.stdout.write(`${result.outcome} ${result.id}\n`);
  }
}

async function printRollback(
  opts: {
    changelog: string;
    url?: string;
    database: string;
    json?: boolean;
    parameter?: string[];
    allowDestructive?: boolean;
  },
  target: { count?: number; tag?: string },
): Promise<void> {
  const results = await runRollback({
    changelogPath: opts.changelog,
    url: resolveMongoUrl(opts.url),
    database: opts.database,
    parameters: parameters(opts.parameter),
    allowDestructive: opts.allowDestructive === true,
    ...(target.count !== undefined ? { count: target.count } : {}),
    ...(target.tag !== undefined ? { tag: target.tag } : {}),
  });
  if (opts.json === true) {
    process.stdout.write(`${JSON.stringify({ results })}\n`);
    return;
  }
  for (const result of results) {
    process.stdout.write(`${result.outcome} ${result.id}\n`);
  }
}

function printDiff(report: ReturnType<typeof diffSnapshots>, json: boolean): void {
  if (json) {
    process.stdout.write(`${JSON.stringify(report)}\n`);
    return;
  }
  for (const change of report.changes) {
    process.stdout.write(`${change.type}\n`);
  }
  for (const item of report.unsupported) {
    process.stdout.write(`unsupported ${item}\n`);
  }
  if (report.changes.length === 0 && report.unsupported.length === 0) {
    process.stdout.write("no drift\n");
  }
}

function parameters(pairs: string[] | undefined): Record<string, string> {
  const values: Record<string, string> = {};
  for (const pair of pairs ?? []) {
    const index = pair.indexOf("=");
    if (index <= 0) {
      throw new BsonlogError(
        `Invalid parameter format: "${pair}". Use name=value format.`,
        EXIT_USAGE,
      );
    }
    const name = pair.slice(0, index);
    if (Object.prototype.hasOwnProperty.call(values, name)) {
      throw new BsonlogError(`Duplicate parameter: "${name}"`, EXIT_USAGE);
    }
    values[name] = pair.slice(index + 1);
  }
  return values;
}

function filterOf(contexts: string | undefined, labels: string | undefined): {
  contexts?: string[];
  labels?: string[];
} {
  return {
    ...(contexts !== undefined ? { contexts: splitList(contexts) } : {}),
    ...(labels !== undefined ? { labels: splitList(labels) } : {}),
  };
}

function splitList(value: string): string[] {
  return value
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function severityOf(value: string | undefined): { policySeverity?: "warn" | "fail" } {
  if (value === undefined || value === "fail") {
    return { policySeverity: "fail" };
  }
  if (value === "warn") {
    return { policySeverity: "warn" };
  }
  throw new BsonlogError(
    `Invalid policy severity: "${value}". Use "warn" or "fail".`,
    EXIT_USAGE,
  );
}

function positiveInt(value: string | undefined, label: string): number {
  if (value === undefined || !/^[1-9][0-9]*$/.test(value)) {
    throw new BsonlogError(
      `Invalid ${label}: "${value ?? ""}". Must be a positive integer.`,
      EXIT_USAGE,
    );
  }
  return Number(value);
}

void main();
