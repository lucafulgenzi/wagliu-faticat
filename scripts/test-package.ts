import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { APP_VERSION } from "../src/core/runtime.js";

const tarball = resolve(process.argv[2] ?? `artifacts/wagliu-faticat-${APP_VERSION}.tgz`);
const temporary = mkdtempSync(join(tmpdir(), "wagliu-pack-"));
const executable = join(temporary, "node_modules", ".bin", "wagliu-faticat");
const home = join(temporary, "tracking");
const env = { ...process.env, WAGLIU_HOME: home };
let client: Client | undefined;
try {
  execFileSync("npm", ["install", "--prefix", temporary, "--ignore-scripts", "--no-audit", "--no-fund", tarball], { stdio: "inherit" });
  assert.equal(execFileSync(executable, ["--version"], { env, encoding: "utf8" }).trim(), APP_VERSION);
  assert.equal(JSON.parse(execFileSync(executable, ["retention"], { env, encoding: "utf8" })).unlimited, true);
  assert.ok(existsSync(join(temporary, "node_modules", "wagliu-faticat", "LICENSE")));
  client = new Client({ name: "npm-package-test", version: "1" });
  await client.connect(new StdioClientTransport({ command: executable, args: ["mcp", "--read-only"], env: { WAGLIU_HOME: home }, stderr: "pipe" }));
  assert.equal((await client.listTools()).tools.length, 4);
  const response = await client.callTool({ name: "get_status", arguments: {} });
  assert.notEqual(response.isError, true);
  assert.equal((response.structuredContent as { running?: boolean } | undefined)?.running, false);
  execFileSync(executable, ["config", "set", "monitorHuman", "false"], { env, stdio: "ignore" });
  execFileSync(executable, ["daemon", "start"], { env, stdio: "ignore" });
  const online = await client.callTool({ name: "get_status", arguments: {} });
  assert.equal((online.structuredContent as { running?: boolean } | undefined)?.running, true);
  assert.equal(JSON.parse(execFileSync(executable, ["watch", "--count", "1", "--by-project", "--json"], { env, encoding: "utf8" })).state, "running");
  execFileSync(executable, ["daemon", "stop"], { env, stdio: "ignore" });
  console.log("Installed npm package smoke test passed, including MCP stdio");
} finally {
  await client?.close();
  try { if (existsSync(executable)) execFileSync(executable, ["daemon", "stop"], { env, stdio: "ignore" }); }
  finally { rmSync(temporary, { recursive: true, force: true }); }
}
