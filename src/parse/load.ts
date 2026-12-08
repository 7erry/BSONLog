import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { BsonlogError, EXIT_VALIDATION } from "../errors.js";
import type { ChangeSet } from "../model/changeset.js";
import { formattedTextToYaml, jsonTextToYaml, xmlTextToYaml } from "./formats.js";
import { substituteParameters } from "./parameters.js";
import { parseChangelogText } from "./yaml.js";

export interface ParseContext {
  readonly parameters: Readonly<Record<string, string>>;
  readonly rootDir: string;
  readonly stack: readonly string[];
  readonly seen: Set<string>;
}

const CHANGELOG_EXTENSIONS = new Set([".yaml", ".yml", ".json", ".xml", ".js"]);

export function parseChangelog(
  file: string,
  options?: {
    parameters?: Readonly<Record<string, string>>;
    rootDir?: string;
    stack?: readonly string[];
    seen?: Set<string>;
  },
): ChangeSet[] {
  if (!existsSync(file)) {
    throw new BsonlogError(`changelog not found: ${file}`, EXIT_VALIDATION);
  }
  const rootDir = options?.rootDir ?? dirname(resolve(file));
  const real = realpathSync(file);
  const stack = options?.stack ?? [];
  if (stack.includes(real)) {
    throw new BsonlogError(`include cycle: ${real}`, EXIT_VALIDATION);
  }
  if (options?.rootDir !== undefined && !isInside(realpathSync(rootDir), real)) {
    throw new BsonlogError(`include path escapes changelog directory: ${file}`, EXIT_VALIDATION);
  }
  const parameters = options?.parameters ?? {};
  const text = substituteParameters(readFileSync(file, "utf8"), parameters, file);
  const yamlText = toYaml(text, file);
  const context: ParseContext = {
    parameters,
    rootDir,
    stack: [...stack, real],
    seen: options?.seen ?? new Set<string>(),
  };
  return parseChangelogText(yamlText, file, context, loadIncluded);
}

function loadIncluded(target: string, fromFile: string, context: ParseContext): ChangeSet[] {
  const abs = resolve(dirname(resolve(fromFile)), target);
  const parent = dirname(abs);
  const realParent = existsSync(parent) ? realpathSync(parent) : parent;
  const candidate = existsSync(abs) ? realpathSync(abs) : join(realParent, basename(abs));
  const root = realpathSync(context.rootDir);
  if (!isInside(root, candidate)) {
    throw new BsonlogError(`include path escapes changelog directory: ${target}`, EXIT_VALIDATION);
  }
  if (!existsSync(abs)) {
    throw new BsonlogError(`include not found: ${target}`, EXIT_VALIDATION);
  }
  const info = statSync(abs);
  if (info.isDirectory()) {
    const names = readdirSync(abs)
      .filter((name) => CHANGELOG_EXTENSIONS.has(extname(name).toLowerCase()))
      .sort((left, right) => left.localeCompare(right));
    const loaded: ChangeSet[] = [];
    for (const name of names) {
      loaded.push(
        ...parseChangelog(resolve(abs, name), {
          parameters: context.parameters,
          rootDir: context.rootDir,
          stack: context.stack,
          seen: context.seen,
        }),
      );
    }
    return loaded;
  }
  return parseChangelog(abs, {
    parameters: context.parameters,
    rootDir: context.rootDir,
    stack: context.stack,
    seen: context.seen,
  });
}

function toYaml(text: string, file: string): string {
  const ext = extname(file).toLowerCase();
  if (ext === ".json") {
    return jsonTextToYaml(text, file);
  }
  if (ext === ".xml") {
    return xmlTextToYaml(text, file);
  }
  if (ext === ".js") {
    return formattedTextToYaml(text, file);
  }
  if (ext === ".yaml" || ext === ".yml" || ext === "") {
    return text;
  }
  throw new BsonlogError(`${file}: unsupported changelog extension ${ext}`, EXIT_VALIDATION);
}

function isInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}
