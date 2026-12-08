import { MongoClient, type Db } from "mongodb";
import { log } from "../log.js";
import { redactUrl } from "../redact.js";

export type Topology = "standalone" | "replicaSet" | "sharded";

export interface ServerInfo {
  readonly version: string;
  readonly topology: Topology;
}

export const COMMAND_TIMEOUT_MS = 30_000;
export const COMMAND_ATTEMPTS = 3;

export async function connectMongo(url: string): Promise<MongoClient> {
  const client = new MongoClient(url, {
    serverSelectionTimeoutMS: 10_000,
    socketTimeoutMS: COMMAND_TIMEOUT_MS,
  });
  await client.connect();
  return client;
}

export async function readServerInfo(client: MongoClient): Promise<ServerInfo> {
  const admin = client.db("admin");
  const hello = await admin.command({ hello: 1 });
  const build = await admin.command({ buildInfo: 1 });
  const version = typeof build["version"] === "string" ? build["version"] : "unknown";
  let topology: Topology = "standalone";
  if (hello["msg"] === "isdbgrid") {
    topology = "sharded";
  } else if (typeof hello["setName"] === "string" && hello["setName"].length > 0) {
    topology = "replicaSet";
  }
  return { version, topology };
}

export async function withDatabase<T>(
  url: string,
  database: string,
  fn: (ctx: { client: MongoClient; db: Db; server: ServerInfo }) => Promise<T>,
): Promise<T> {
  log("info", "connecting", { url: redactUrl(url) });
  const client = await connectMongo(url);
  try {
    const server = await readServerInfo(client);
    log("info", "connected", {
      url: redactUrl(url),
      version: server.version,
      topology: server.topology,
    });
    return await fn({ client, db: client.db(database), server });
  } finally {
    await client.close();
  }
}
