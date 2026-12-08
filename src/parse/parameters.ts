import { BsonlogError, EXIT_VALIDATION } from "../errors.js";

const PARAMETER = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

export function substituteParameters(
  text: string,
  parameters: Readonly<Record<string, string>>,
  file: string,
): string {
  return text.replace(PARAMETER, (_match: string, name: string) => {
    const value = parameters[name];
    if (value === undefined) {
      throw new BsonlogError(`missing parameter ${name} in ${file}`, EXIT_VALIDATION);
    }
    return value;
  });
}
