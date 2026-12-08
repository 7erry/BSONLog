#!/usr/bin/env node
import { Command, CommanderError } from "commander";
import { BsonlogError, EXIT_USAGE, EXIT_VALIDATION } from "./errors.js";
import { log } from "./log.js";
import { runUpdate } from "./execute/update.js";
import { readLedger } from "./mongo/ledger.js";
import { withDatabase } from "./mongo/client.js";
import { parseChangelog } from "./parse/yaml.js";
import { buildPlan } from "./plan/plan.js";
import { redactText } from "./redact.js";

interface ValidateOpts {
  changelog: string;
  url?: string;
  database?: string;
}

interface StatusOpts {
  changelog: string;
  url: string;
  database: string;
  json?: boolean;
}

interface UpdateOpts {
  changelog: string;
  url: string;
  database: string;
  dryRun?: boolean;
}

interface HistoryOpts {
  url: string;
  database: string;
  json?: boolean;
}

async function main(): Promise<void> {
  const program = new Command();
  program
    .name("bsonlog")
    .description("Apply YAML changelogs to MongoDB")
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
    .action(async (opts: ValidateOpts) => {
      const changeSets = parseChangelog(opts.changelog);
      process.stdout.write(`valid ${String(changeSets.length)} changesets\n`);
    });

  program
    .command("status")
    .requiredOption("--changelog <file>", "changelog file")
    .requiredOption("--url <uri>", "MongoDB connection string")
    .requiredOption("--database <name>", "target database")
    .option("--json", "print JSON on stdout")
    .action(async (opts: StatusOpts) => {
      const changeSets = parseChangelog(opts.changelog);
      await withDatabase(opts.url, opts.database, async ({ db, server }) => {
        const plan = buildPlan(changeSets, await readLedger(db));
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
    .requiredOption("--url <uri>", "MongoDB connection string")
    .requiredOption("--database <name>", "target database")
    .option("--dry-run", "read only; do not lock or write")
    .action(async (opts: UpdateOpts) => {
      const report = await runUpdate({
        changelogPath: opts.changelog,
        url: opts.url,
        database: opts.database,
        dryRun: opts.dryRun === true,
      });
      for (const check of report.checks) {
        process.stdout.write(
          `dry-run ${check.id} ${check.operation} ${check.target} exists=${String(check.exists)}\n`,
        );
      }
      for (const result of report.results) {
        process.stdout.write(`${result.outcome} ${result.id}\n`);
      }
    });

  program
    .command("history")
    .requiredOption("--url <uri>", "MongoDB connection string")
    .requiredOption("--database <name>", "target database")
    .option("--json", "print JSON on stdout")
    .action(async (opts: HistoryOpts) => {
      await withDatabase(opts.url, opts.database, async ({ db }) => {
        const rows = await readLedger(db);
        if (opts.json === true) {
          const printable = rows.map((row) => ({
            schemaVersion: row.schemaVersion,
            changeSetId: row.changeSetId,
            author: row.author,
            checksum: row.checksum,
            changelogFile: row.changelogFile,
            executedAt: row.executedAt.toISOString(),
            outcome: row.outcome,
            toolVersion: row.toolVersion,
            actor: row.actor,
            error: row.error,
          }));
          process.stdout.write(`${JSON.stringify(printable)}\n`);
          return;
        }
        for (const row of rows) {
          process.stdout.write(
            `${row.changeSetId} ${row.author} ${row.outcome} ${row.executedAt.toISOString()}\n`,
          );
        }
      });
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

void main();
