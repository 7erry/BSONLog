import { MongoNetworkError, MongoServerSelectionError } from "mongodb";
import { COMMAND_ATTEMPTS } from "../mongo/client.js";

export async function withRetry<T>(operation: () => Promise<T>, attempts = COMMAND_ATTEMPTS): Promise<T> {
  let last: unknown;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      last = error;
      if (!isTransient(error) || attempt === attempts) {
        throw error;
      }
    }
  }
  throw last;
}

function isTransient(error: unknown): boolean {
  return error instanceof MongoNetworkError || error instanceof MongoServerSelectionError;
}
