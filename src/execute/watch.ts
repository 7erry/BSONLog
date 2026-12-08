import { readFileSync } from "node:fs";
import {
  MongoServerError,
  type ChangeStream,
  type ChangeStreamOptions,
  type Collection,
  type Db,
  type Document,
} from "mongodb";
import { BsonlogError, EXIT_VALIDATION } from "../errors.js";
import { log } from "../log.js";
import type { ServerInfo } from "../mongo/client.js";
import { LEDGER_COLLECTION } from "../mongo/ledger.js";

export const STREAM_COLLECTION = "bsonlogStream";
export const AUDIT_COLLECTION = "bsonlogAudit";

const DRIFT_OPS = new Set(["drop", "rename", "createIndexes", "dropIndexes", "modify"]);
const DRIFT_WINDOW_MS = 5_000;

export interface WatchOptions {
  readonly database: string;
  readonly collection?: string;
  readonly pipelinePath?: string;
  readonly audit: boolean;
  readonly drift: boolean;
  readonly fullDocument: boolean;
  readonly fromNow: boolean;
  readonly maxEvents?: number;
}

export async function runWatch(db: Db, server: ServerInfo, options: WatchOptions): Promise<number> {
  if (server.topology === "standalone") {
    throw new BsonlogError(
      "change streams are unavailable on a standalone server. Use a replica set or a sharded cluster.",
      EXIT_VALIDATION,
    );
  }
  const pipeline = readPipeline(options.pipelinePath);
  const watchId = options.collection === undefined ? options.database : `${options.database}.${options.collection}`;
  const tokens = db.collection<{ _id: string; token: Document; updatedAt: Date }>(STREAM_COLLECTION);
  const stored = options.fromNow ? null : await tokens.findOne({ _id: watchId });
  const resumeToken = stored?.["token"];
  const resumeAfter = isDocument(resumeToken) ? resumeToken : undefined;
  if (stored !== null && resumeAfter === undefined && !options.fromNow) {
    throw resumeFailure(watchId);
  }
  const target = options.collection === undefined ? db : db.collection(options.collection);
  let usePreImage = true;
  let stream = openStream(target, pipeline, resumeAfter, options.fullDocument, usePreImage);
  let seen = 0;
  try {
    while (options.maxEvents === undefined || seen < options.maxEvents) {
      let event: Document;
      try {
        const next = await stream.next();
        if (next === null) {
          break;
        }
        event = next;
      } catch (error) {
        if (usePreImage && preImageRejected(error)) {
          log("warn", "server rejected fullDocumentBeforeChange; continuing without pre-images");
          await stream.close();
          usePreImage = false;
          stream = openStream(target, pipeline, resumeAfter, options.fullDocument, false);
          continue;
        }
        if (resumeAfter !== undefined && isResumeError(error)) {
          throw resumeFailure(watchId);
        }
        throw error;
      }
      await tokens.updateOne(
        { _id: watchId },
        { $set: { token: event["_id"], updatedAt: new Date() } },
        { upsert: true },
      );
      if (options.audit) {
        await db.collection(AUDIT_COLLECTION).insertOne(auditDocument(event, options.fullDocument, usePreImage));
      }
      if (options.drift && DRIFT_OPS.has(String(event["operationType"]))) {
        const recent = await db.collection(LEDGER_COLLECTION).countDocuments({
          executedAt: { $gte: new Date(Date.now() - DRIFT_WINDOW_MS) },
        });
        if (recent === 0) {
          log("warn", "drift", {
            operationType: event["operationType"],
            ns: event["ns"],
          });
        }
      }
      log("info", "change event", { operationType: event["operationType"], ns: event["ns"] });
      seen += 1;
    }
  } finally {
    await stream.close();
  }
  return seen;
}

function openStream(
  target: Db | Collection,
  pipeline: Document[],
  resumeAfter: Document | undefined,
  fullDocument: boolean,
  preImage: boolean,
): ChangeStream {
  const watchOptions: ChangeStreamOptions = {
    ...(resumeAfter !== undefined ? { resumeAfter } : {}),
    ...(fullDocument ? { fullDocument: "updateLookup" as const } : {}),
    ...(preImage ? { fullDocumentBeforeChange: "whenAvailable" as const } : {}),
  };
  return target.watch(pipeline, watchOptions);
}

function readPipeline(path: string | undefined): Document[] {
  if (path === undefined) {
    return [];
  }
  const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!Array.isArray(parsed)) {
    throw new BsonlogError(`watch pipeline ${path} must be a JSON array`, EXIT_VALIDATION);
  }
  return parsed as Document[];
}

function auditDocument(event: Document, fullDocument: boolean, preImage: boolean): Document {
  const document: Document = {
    clusterTime: event["clusterTime"] ?? null,
    operationType: event["operationType"] ?? null,
    ns: event["ns"] ?? null,
    documentKey: event["documentKey"] ?? null,
  };
  if (fullDocument && event["fullDocument"] !== undefined) {
    document["fullDocument"] = event["fullDocument"];
  }
  if (preImage && event["fullDocumentBeforeChange"] !== undefined) {
    document["fullDocumentBeforeChange"] = event["fullDocumentBeforeChange"];
  }
  return document;
}

function resumeFailure(watchId: string): BsonlogError {
  return new BsonlogError(
    `change stream for ${watchId} cannot resume. Drop the ${STREAM_COLLECTION} document with _id ${watchId} and start again. BSONLog did not skip ahead.`,
    EXIT_VALIDATION,
  );
}

function preImageRejected(error: unknown): boolean {
  return error instanceof MongoServerError && /fullDocumentBeforeChange|pre-image|preimage/i.test(error.message);
}

function isResumeError(error: unknown): boolean {
  if (!(error instanceof MongoServerError)) {
    return false;
  }
  return error.code === 286 || error.code === 280 || /resume token|cannot resume/i.test(error.message);
}

function isDocument(value: unknown): value is Document {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
