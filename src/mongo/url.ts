import { BsonlogError, EXIT_USAGE } from "../errors.js";

export function resolveMongoUrl(url: string | undefined): string {
  const value = url ?? process.env["MONGODB_URL"];
  if (value === undefined || value.trim() === "") {
    throw new BsonlogError("set --url or MONGODB_URL", EXIT_USAGE);
  }
  return value;
}
