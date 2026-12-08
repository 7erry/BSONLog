import { redactText } from "./redact.js";

export type LogLevel = "info" | "warn" | "error";

export function log(
  level: LogLevel,
  message: string,
  fields?: Record<string, string | number | boolean | null>,
): void {
  const body: Record<string, string | number | boolean | null> = {
    time: new Date().toISOString(),
    level,
    message: redactText(message),
  };
  if (fields !== undefined) {
    for (const [key, value] of Object.entries(fields)) {
      body[key] = typeof value === "string" ? redactText(value) : value;
    }
  }
  process.stderr.write(`${JSON.stringify(body)}\n`);
}
