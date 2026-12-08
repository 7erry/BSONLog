import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { runRollback } from "./execute/admin.js";
import { runUpdate } from "./execute/update.js";
import { readLedger } from "./mongo/ledger.js";
import { withDatabase } from "./mongo/client.js";
import { resolveMongoUrl } from "./mongo/url.js";
import { parseChangelog } from "./parse/load.js";
import { buildPlan } from "./plan/plan.js";
import { captureSnapshot, diffSnapshots, parseSnapshot } from "./snapshot/snapshot.js";

interface ToolBody {
  readonly summary: string;
  readonly data: unknown;
}

const changelogSchema = {
  changelog: z.string().describe("Path to the changelog file"),
};

const databaseSchema = {
  database: z.string().describe("Target database name"),
  url: z.string().optional().describe("MongoDB connection string; defaults to MONGODB_URL"),
};

export function validateChangelogFile(changelog: string): ToolBody {
  const changeSets = parseChangelog(changelog);
  const ids = changeSets.map((changeSet) => changeSet.id);
  return {
    summary: `valid ${String(changeSets.length)} changesets`,
    data: { valid: true, count: changeSets.length, ids },
  };
}

export async function startMcp(options: { readonly http: boolean; readonly port?: number }): Promise<void> {
  const server = createBsonlogServer();
  if (options.http) {
    const port = options.port;
    if (port === undefined) {
      throw new Error("http mode requires a port");
    }
    await serveHttp(server, port);
    return;
  }
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

function createBsonlogServer(): McpServer {
  const server = new McpServer({ name: "bsonlog", version: "1.1.0" });

  server.registerTool(
    "bsonlog_validate",
    {
      description: "Parse a changelog file. Does not connect to MongoDB.",
      inputSchema: changelogSchema,
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async (args) => guard(() => Promise.resolve(validateChangelogFile(args.changelog))),
  );

  server.registerTool(
    "bsonlog_status",
    {
      description: "Compare the changelog with the ledger. Read only.",
      inputSchema: { ...changelogSchema, ...databaseSchema },
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async (args) =>
      guard(async () => {
        const changeSets = parseChangelog(args.changelog);
        return withDatabase(resolveMongoUrl(args.url), args.database, async ({ db, server: info }) => {
          const plan = buildPlan(changeSets, await readLedger(db));
          const changeSetsOut = plan.map((item) => ({
            id: item.changeSet.id,
            author: item.changeSet.author,
            action: item.action,
            checksum: item.checksum,
          }));
          return {
            summary: `status ${String(changeSetsOut.length)} changesets on ${info.version}`,
            data: { server: info, changeSets: changeSetsOut },
          };
        });
      }),
  );

  server.registerTool(
    "bsonlog_drift",
    {
      description: "Diff the live database against a snapshot file. Read only. This is not change-stream watch.",
      inputSchema: {
        database: databaseSchema.database,
        snapshot: z.string().describe("Path to a snapshot JSON file"),
        url: databaseSchema.url,
      },
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async (args) =>
      guard(async () => {
        const target = parseSnapshot(readFileSync(args.snapshot, "utf8"));
        return withDatabase(resolveMongoUrl(args.url), args.database, async ({ db }) => {
          const report = diffSnapshots(await captureSnapshot(db), target);
          return {
            summary: `drift ${String(report.changes.length)} changes, ${String(report.unsupported.length)} unsupported`,
            data: report,
          };
        });
      }),
  );

  server.registerTool(
    "bsonlog_plan",
    {
      description: "Dry-run update. Reads the ledger and checks object existence. Does not lock or write.",
      inputSchema: { ...changelogSchema, ...databaseSchema },
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async (args) =>
      guard(async () => {
        const report = await runUpdate({
          changelogPath: args.changelog,
          url: resolveMongoUrl(args.url),
          database: args.database,
          dryRun: true,
          allowDestructive: false,
        });
        return {
          summary: `plan ${String(report.results.length)} changesets, ${String(report.checks.length)} checks`,
          data: { server: report.server, results: report.results, checks: report.checks },
        };
      }),
  );

  server.registerTool(
    "bsonlog_apply",
    {
      description: "Apply pending changesets. The CLI command for this is update.",
      inputSchema: {
        ...changelogSchema,
        ...databaseSchema,
        allowDestructive: z.boolean().optional().describe("Allow drop, rename, validator, update, and delete changes"),
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    async (args) =>
      guard(async () => {
        const report = await runUpdate({
          changelogPath: args.changelog,
          url: resolveMongoUrl(args.url),
          database: args.database,
          dryRun: false,
          allowDestructive: args.allowDestructive === true,
        });
        return {
          summary: `applied ${String(report.results.length)} changesets`,
          data: { server: report.server, results: report.results, checks: report.checks },
        };
      }),
  );

  server.registerTool(
    "bsonlog_rollback",
    {
      description: "Run the written rollback blocks for changesets applied after a tag.",
      inputSchema: {
        ...changelogSchema,
        ...databaseSchema,
        tag: z.string().describe("Roll back changesets applied after this tag"),
        allowDestructive: z.boolean().optional().describe("Allow destructive rollback changes"),
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    async (args) =>
      guard(async () => {
        const results = await runRollback({
          changelogPath: args.changelog,
          url: resolveMongoUrl(args.url),
          database: args.database,
          tag: args.tag,
          allowDestructive: args.allowDestructive === true,
        });
        return {
          summary: `rolled back ${String(results.length)} changesets`,
          data: { results },
        };
      }),
  );

  return server;
}

async function guard(work: () => Promise<ToolBody>): Promise<CallToolResult> {
  try {
    const result = await work();
    return {
      content: [
        { type: "text", text: result.summary },
        { type: "text", text: JSON.stringify(result.data) },
      ],
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      isError: true,
      content: [
        { type: "text", text: message },
        { type: "text", text: JSON.stringify({ error: message }) },
      ],
    };
  }
}

async function serveHttp(server: McpServer, port: number): Promise<void> {
  const transport = new StreamableHTTPServerTransport({});
  await server.connect(transport);
  const http = createServer((req, res) => {
    void handleHttp(transport, req, res);
  });
  await new Promise<void>((resolve, reject) => {
    http.once("error", reject);
    http.listen(port, "127.0.0.1", () => {
      resolve();
    });
  });
}

async function handleHttp(
  transport: StreamableHTTPServerTransport,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
  if (path !== "/mcp") {
    res.writeHead(404);
    res.end();
    return;
  }
  if (!bearerAllowed(req)) {
    res.writeHead(401);
    res.end();
    return;
  }
  await transport.handleRequest(req, res);
}

function bearerAllowed(req: IncomingMessage): boolean {
  const token = process.env["BSONLOG_MCP_TOKEN"];
  if (token === undefined || token === "") {
    return true;
  }
  const header = req.headers.authorization;
  const value = Array.isArray(header) ? header[0] : header;
  if (value === undefined) {
    return false;
  }
  const expected = Buffer.from(`Bearer ${token}`);
  const actual = Buffer.from(value);
  if (expected.length !== actual.length) {
    return false;
  }
  return timingSafeEqual(expected, actual);
}
