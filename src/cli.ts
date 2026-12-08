#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import { Command, CommanderError } from "commander";
import { BsonlogError, EXIT_USAGE, EXIT_VALIDATION } from "./errors.js";
import { runClearChecksums, runMarkRan, runRollback, runTag } from "./execute/admin.js";
import { runUpdate } from "./execute/update.js";
import { runWatch } from "./execute/watch.js";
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

interface ValidateOpts {
  changelog: string;
  url?: string;
  database?: string;
  parameter?: string[];
}

interface StatusOpts {
  changelog: string;
  url?: string;
  database: string;
  json?: boolean;
  parameter?: string[];
  contexts?: string;
  labels?: string;
}

interface UpdateOpts {
  changelog: string;
  url?: string;
  database: string;
  dryRun?: boolean;
  allowDestructive?: boolean;
  naming?: string;
  policySeverity?: string;
  parameter?: string[];
  contexts?: string;
  labels?: string;
  count?: string;
  json?: boolean;
}

interface HistoryOpts {
  url?: string;
  database: string;
  json?: boolean;
}

interface MaintenanceOpts {
  changelog: string;
  url?: string;
  database: string;
  parameter?: string[];
  count?: string;
  tag?: string;
  changeset?: string;
  json?: boolean;
  allowDestructive?: boolean;
}

async function main(): Promise<void> {
  const program = new Command();
  program
    .name("bsonlog")
    .description("Apply changelogs to MongoDB")
    .exitOverride()
    .configureOutput({
      writeErr: () => undefined,
      writeOut: (text: string) => {
        process.stdout.write(text);
      },
    });

  program
    .command("validate")
    .requiredOption("--changelog <file>", "changelog file")
    .option("--url <uri>", "accepted and unused")
    .option("--database <name>", "accepted and unused")
    .option("--parameter <pair...>", "name=value substitution")
    .action(async (opts: ValidateOpts) => {
      const changeSets = parseChangelog(opts.changelog, { parameters: parameters(opts.parameter) });
      process.stdout.write(`valid ${String(changeSets.length)} changesets\n`);
    });

  program
    .command("status")
    .requiredOption("--changelog <file>", "changelog file")
    .option("--url <uri>", "MongoDB connection string; defaults to MONGODB_URL")
    .requiredOption("--database <name>", "target database")
    .option("--json", "print JSON on stdout")
    .option("--parameter <pair...>", "name=value substitution")
    .option("--contexts <list>", "comma-separated contexts")
    .option("--labels <list>", "comma-separated labels")
    .action(async (opts: StatusOpts) => {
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
          throw new BsonlogError(`checksum mismatch for changeset ${mismatch.id}`, EXIT_VALIDATION);
        }
      });
    });

  program
    .command("update")
    .requiredOption("--changelog <file>", "changelog file")
    .option("--url <uri>", "MongoDB connection string; defaults to MONGODB_URL")
    .requiredOption("--database <name>", "target database")
    .option("--dry-run", "read only; do not lock or write")
    .option("--json", "print JSON on stdout")
    .option("--parameter <pair...>", "name=value substitution")
    .option("--contexts <list>", "comma-separated contexts")
    .option("--labels <list>", "comma-separated labels")
    .option("--allow-destructive", "allow drop, rename, validator, update, and delete changes")
    .option("--naming <pattern>", "regular expression for collection names")
    .option("--policy-severity <level>", "warn or fail", "fail")
    .action(async (opts: UpdateOpts) => {
      await printUpdate(opts, undefined);
    });

  program
    .command("update-count")
    .requiredOption("--changelog <file>", "changelog file")
    .option("--url <uri>", "MongoDB connection string; defaults to MONGODB_URL")
    .requiredOption("--database <name>", "target database")
    .requiredOption("--count <n>", "maximum pending changesets to apply")
    .option("--json", "print JSON on stdout")
    .option("--parameter <pair...>", "name=value substitution")
    .option("--contexts <list>", "comma-separated contexts")
    .option("--labels <list>", "comma-separated labels")
    .action(async (opts: UpdateOpts) => {
      await printUpdate(opts, positiveInt(opts.count, "count"));
    });

  program
    .command("rollback")
    .requiredOption("--changelog <file>", "changelog file")
    .option("--url <uri>", "MongoDB connection string; defaults to MONGODB_URL")
    .requiredOption("--database <name>", "target database")
    .requiredOption("--tag <name>", "roll back changesets applied after this tag")
    .option("--json", "print JSON on stdout")
    .option("--parameter <pair...>", "name=value substitution")
    .option("--allow-destructive", "allow destructive rollback changes")
    .action(async (opts: MaintenanceOpts) => {
      if (opts.tag === undefined) {
        throw new BsonlogError("tag requires a name", EXIT_USAGE);
      }
      await printRollback(opts, { tag: opts.tag });
    });

  program
    .command("rollback-count")
    .requiredOption("--changelog <file>", "changelog file")
    .option("--url <uri>", "MongoDB connection string; defaults to MONGODB_URL")
    .requiredOption("--database <name>", "target database")
    .requiredOption("--count <n>", "number of changesets to roll back")
    .option("--json", "print JSON on stdout")
    .option("--parameter <pair...>", "name=value substitution")
    .option("--allow-destructive", "allow destructive rollback changes")
    .action(async (opts: MaintenanceOpts) => {
      await printRollback(opts, { count: positiveInt(opts.count, "count") });
    });

  program
    .command("rollback-one")
    .requiredOption("--changelog <file>", "changelog file")
    .option("--url <uri>", "MongoDB connection string; defaults to MONGODB_URL")
    .requiredOption("--database <name>", "target database")
    .option("--parameter <pair...>", "name=value substitution")
    .option("--json", "print JSON on stdout")
    .option("--allow-destructive", "allow destructive rollback changes")
    .action(async (opts: MaintenanceOpts) => {
      await printRollback(opts, { count: 1 });
    });

  program
    .command("mark-ran")
    .requiredOption("--changelog <file>", "changelog file")
    .option("--url <uri>", "MongoDB connection string; defaults to MONGODB_URL")
    .requiredOption("--database <name>", "target database")
    .option("--changeset <id>", "mark one changeset")
    .option("--parameter <pair...>", "name=value substitution")
    .action(async (opts: MaintenanceOpts) => {
      const ids = await runMarkRan({
        changelogPath: opts.changelog,
        url: resolveMongoUrl(opts.url),
        database: opts.database,
        parameters: parameters(opts.parameter),
        ...(opts.changeset !== undefined ? { changeSetId: opts.changeset } : {}),
      });
      for (const id of ids) {
        process.stdout.write(`marked ${id}\n`);
      }
    });

  program
    .command("clear-checksums")
    .requiredOption("--changelog <file>", "changelog file")
    .option("--url <uri>", "MongoDB connection string; defaults to MONGODB_URL")
    .requiredOption("--database <name>", "target database")
    .option("--parameter <pair...>", "name=value substitution")
    .action(async (opts: MaintenanceOpts) => {
      const ids = await runClearChecksums({
        changelogPath: opts.changelog,
        url: resolveMongoUrl(opts.url),
        database: opts.database,
        parameters: parameters(opts.parameter),
      });
      for (const id of ids) {
        process.stdout.write(`cleared ${id}\n`);
      }
    });

  program
    .command("policy")
    .requiredOption("--changelog <file>", "changelog file")
    .option("--parameter <pair...>", "name=value substitution")
    .option("--allow-destructive", "allow destructive changes")
    .option("--naming <pattern>", "regular expression for collection names")
    .option("--policy-severity <level>", "warn or fail", "fail")
    .option("--json", "print JSON on stdout")
    .action((opts: { changelog: string; parameter?: string[]; allowDestructive?: boolean; naming?: string; policySeverity?: string; json?: boolean }) => {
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
        throw new BsonlogError(violations.map((violation) => violation.message).join("; "), EXIT_VALIDATION);
      }
    });

  program
    .command("watch")
    .option("--url <uri>", "MongoDB connection string; defaults to MONGODB_URL")
    .requiredOption("--database <name>", "target database")
    .option("--collection <name>", "watch one collection; default is the database")
    .option("--pipeline <file>", "JSON file of aggregation stages passed to watch()")
    .option("--audit", "append events to bsonlogAudit")
    .option("--drift", "log index, validator, drop, and rename events that are outside BSONLog")
    .option("--full-document", "store fullDocument on audit events")
    .option("--from-now", "ignore the saved resume token once")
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
      log("info", "watch resumes from bsonlogStream unless --from-now is set. Dual-write sync is not in this version.");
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
    .command("snapshot")
    .option("--url <uri>", "MongoDB connection string; defaults to MONGODB_URL")
    .requiredOption("--database <name>", "target database")
    .requiredOption("--out <file>", "snapshot output file")
    .action(async (opts: { url: string; database: string; out: string }) => {
      await withDatabase(resolveMongoUrl(opts.url), opts.database, async ({ db }) => {
        writeFileSync(opts.out, serializeSnapshot(await captureSnapshot(db)), "utf8");
      });
      process.stdout.write(`wrote ${opts.out}\n`);
    });

  program
    .command("diff")
    .requiredOption("--from <file>", "snapshot file")
    .requiredOption("--to <file>", "snapshot file")
    .option("--json", "print JSON on stdout")
    .action((opts: { from: string; to: string; json?: boolean }) => {
      printDiff(diffSnapshots(parseSnapshot(readFileSync(opts.from, "utf8")), parseSnapshot(readFileSync(opts.to, "utf8"))), opts.json === true);
    });

  program
    .command("drift")
    .option("--url <uri>", "MongoDB connection string; defaults to MONGODB_URL")
    .requiredOption("--database <name>", "target database")
    .requiredOption("--snapshot <file>", "snapshot file")
    .option("--json", "print JSON on stdout")
    .action(async (opts: { url: string; database: string; snapshot: string; json?: boolean }) => {
      const target = parseSnapshot(readFileSync(opts.snapshot, "utf8"));
      await withDatabase(resolveMongoUrl(opts.url), opts.database, async ({ db }) => {
        printDiff(diffSnapshots(await captureSnapshot(db), target), opts.json === true);
      });
    });

  program
    .command("generate-changelog")
    .requiredOption("--from <file>", "snapshot file")
    .requiredOption("--to <file>", "snapshot file")
    .requiredOption("--out <file>", "changelog output file")
    .action((opts: { from: string; to: string; out: string }) => {
      const report = diffSnapshots(parseSnapshot(readFileSync(opts.from, "utf8")), parseSnapshot(readFileSync(opts.to, "utf8")));
      const yaml = changelogYaml(report);
      if (yaml === "") {
        throw new BsonlogError("no representable changes to write", EXIT_VALIDATION);
      }
      writeFileSync(opts.out, yaml, "utf8");
      for (const item of report.unsupported) {
        process.stderr.write(`${item}\n`);
      }
      process.stdout.write(`wrote ${opts.out}\n`);
      if (report.unsupported.length > 0) {
        throw new BsonlogError("generated changelog omits unsupported objects", EXIT_VALIDATION);
      }
    });

  program
    .command("mcp")
    .description("Serve BSONLog tools over MCP. Logs stay on stderr.")
    .option("--http", "serve Streamable HTTP at /mcp on 127.0.0.1")
    .option("--port <n>", "port for --http")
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

  program
    .command("tag")
    .option("--url <uri>", "MongoDB connection string; defaults to MONGODB_URL")
    .requiredOption("--database <name>", "target database")
    .requiredOption("--tag <name>", "tag name")
    .action(async (opts: MaintenanceOpts) => {
      const tag = await runTag({
        changelogPath: "",
        url: resolveMongoUrl(opts.url),
        database: opts.database,
        ...(opts.tag !== undefined ? { tag: opts.tag } : {}),
      });
      process.stdout.write(`tagged ${tag}\n`);
    });

  try {
    await program.parseAsync(process.argv);
  } catch (error) {
    if (error instanceof CommanderError) {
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

async function printUpdate(opts: UpdateOpts, count: number | undefined): Promise<void> {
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
  opts: MaintenanceOpts,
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
}

function parameters(pairs: string[] | undefined): Record<string, string> {
  const values: Record<string, string> = {};
  for (const pair of pairs ?? []) {
    const index = pair.indexOf("=");
    if (index <= 0) {
      throw new BsonlogError(`parameter must be name=value: ${pair}`, EXIT_USAGE);
    }
    const name = pair.slice(0, index);
    if (Object.prototype.hasOwnProperty.call(values, name)) {
      throw new BsonlogError(`duplicate parameter ${name}`, EXIT_USAGE);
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
  throw new BsonlogError("policy severity must be warn or fail", EXIT_USAGE);
}

function positiveInt(value: string | undefined, label: string): number {
  if (value === undefined || !/^[1-9][0-9]*$/.test(value)) {
    throw new BsonlogError(`${label} must be a positive integer`, EXIT_USAGE);
  }
  return Number(value);
}

void main();
