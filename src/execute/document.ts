import type { Document } from "mongodb";
import type { JsonValue } from "../model/changeset.js";

export function toDriverDocument(value: JsonValue): Document {
  return JSON.parse(JSON.stringify(value)) as Document;
}
