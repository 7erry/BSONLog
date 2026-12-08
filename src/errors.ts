export const EXIT_VALIDATION = 1;
export const EXIT_LOCK = 2;
export const EXIT_USAGE = 3;

export class BsonlogError extends Error {
  readonly exitCode: number;

  constructor(message: string, exitCode: number) {
    super(message);
    this.name = "BsonlogError";
    this.exitCode = exitCode;
  }
}

export function assertNever(value: never): never {
  throw new BsonlogError(`unexpected value ${JSON.stringify(value)}`, EXIT_VALIDATION);
}
