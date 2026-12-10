import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { BsonlogError } from "../src/errors.js";
import { validateChangelogFile } from "../src/mcp.js";

const here = dirname(fileURLToPath(import.meta.url));
const fixture = join(here, "../../test/fixture/changelog.yaml");
const cli = join(here, "../src/cli.js");

test("bsonlog_validate accepts the fixture changelog over stdio", async () => {
  const transport = new StdioClientTransport({
    command: "node",
    args: [cli, "mcp"],
  });
  const client = new Client({ name: "bsonlog-test", version: "1.2.0" });
  await client.connect(transport);
  try {
    const result = await client.callTool({
      name: "bsonlog_validate",
      arguments: { changelog: fixture },
    });
    assert.notEqual(result.isError, true);
    const blocks = result.content;
    assert.ok(Array.isArray(blocks));
    const jsonText = blocks.map((block) => ("text" in block ? block.text : "")).join("\n");
    const payload = JSON.parse(jsonText.slice(jsonText.indexOf("{")));
    assert.equal(payload.count, 1);
    assert.deepEqual(payload.ids, ["001-users"]);
  } finally {
    await client.close();
  }
});

test("validate helper rejects an invalid changelog", () => {
  const dir = mkdtempSync(join(tmpdir(), "bsonlog-mcp-"));
  const file = join(dir, "bad.yaml");
  writeFileSync(file, "not: a changelog\n", "utf8");
  assert.throws(() => validateChangelogFile(file), BsonlogError);
});
