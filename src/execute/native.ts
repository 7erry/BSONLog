import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { BsonlogError, EXIT_VALIDATION } from "../errors.js";
import { log } from "../log.js";
import type { NativeChange, ScriptRunResult, ScriptRunner } from "../model/changeset.js";
import { passwordFromUrl, redactText } from "../redact.js";

export async function runNativeChange(
  change: NativeChange,
  changelogFile: string,
  url: string,
  runner: ScriptRunner,
): Promise<void> {
  log("warn", `running trusted mongosh script for executor ${change.executor}`);
  const temporary = change.script !== undefined ? writeInline(change.script) : undefined;
  const scriptPath = temporary ?? resolveScript(change.path, changelogFile);
  try {
    const result = await runner.run({ scriptPath, url, timeoutMs: change.timeoutMs });
    log("info", "mongosh finished", {
      exitCode: result.exitCode ?? -1,
      timedOut: result.timedOut,
      stdout: redactCaptured(result.stdout, url),
      stderr: redactCaptured(result.stderr, url),
    });
    if (result.timedOut) {
      throw new BsonlogError(`mongosh timed out after ${String(change.timeoutMs)}ms`, EXIT_VALIDATION);
    }
    if (result.exitCode !== 0) {
      throw new BsonlogError(
        `mongosh failed with exit ${String(result.exitCode)}: ${redactCaptured(result.stderr || result.stdout, url)}`,
        EXIT_VALIDATION,
      );
    }
  } finally {
    if (temporary !== undefined) {
      rmSync(temporary, { force: true });
    }
  }
}

export function mongoshRunner(binary = process.env["BSONLOG_MONGOSH"] ?? "mongosh"): ScriptRunner {
  return {
    run(request): Promise<ScriptRunResult> {
      return runProcess(binary, [request.url, "--file", request.scriptPath, "--quiet"], request.timeoutMs);
    },
  };
}

export function runProcess(binary: string, args: readonly string[], timeoutMs: number): Promise<ScriptRunResult> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(binary, [...args], { shell: false });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      if (error.code === "ENOENT") {
        reject(new BsonlogError("mongosh was not found on PATH", EXIT_VALIDATION));
        return;
      }
      reject(error);
    });
    child.on("close", (exitCode) => {
      clearTimeout(timer);
      resolvePromise({ stdout, stderr, exitCode, timedOut });
    });
  });
}

function redactCaptured(text: string, url: string): string {
  const password = passwordFromUrl(url);
  const stripped = password === undefined ? text : text.split(password).join("***");
  return redactText(stripped);
}

function resolveScript(path: string | undefined, changelogFile: string): string {
  if (path === undefined || path.trim() === "") {
    throw new BsonlogError("native change requires path or script", EXIT_VALIDATION);
  }
  return isAbsolute(path) ? path : resolve(join(changelogFile, ".."), path);
}

function writeInline(script: string): string {
  const dir = mkdtempSync(join(tmpdir(), "bsonlog-native-"));
  const file = join(dir, "script.js");
  writeFileSync(file, script, { encoding: "utf8", mode: 0o600 });
  return file;
}
