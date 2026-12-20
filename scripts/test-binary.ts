import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { APP_VERSION } from "../src/core/runtime.js";

const root = fileURLToPath(new URL("../../", import.meta.url));
const binary = process.argv[2] ?? join(root, "artifacts", `wagliu-faticat-${APP_VERSION}-${process.platform}-${process.arch}`);
const home = mkdtempSync(join(tmpdir(), "wagliu-sea-test-"));
writeFileSync(join(home, "config.json"), JSON.stringify({ monitorHuman: false }), { mode: 0o600 });
const env = { ...process.env, WAGLIU_HOME: home, CLAUDE_CONFIG_DIR: join(home, "claude"), CODEX_HOME: join(home, "codex") };
const run = (args: string[], input?: string) => execFileSync(binary, args, { env, input, encoding: "utf8", timeout: 15000 });
let client: Client | undefined;
try {
  assert.equal(run(["--version"]).trim(), APP_VERSION);
  assert.equal(JSON.parse(run(["retention"])).unlimited, true);
  const configuration = JSON.parse(run(["mcp", "config"])).mcpServers["wagliu-faticat"];
  assert.deepEqual(configuration.args, ["mcp"]);
  assert.ok(configuration.command.endsWith(`wagliu-faticat-${APP_VERSION}-${process.platform}-${process.arch}`));
  run(["hooks", "install", "all"]);
  const settings = JSON.parse(readFileSync(join(home, "codex", "hooks.json"), "utf8"));
  const hookCommand = settings.hooks.UserPromptSubmit[0].hooks[0].command as string;
  assert.match(hookCommand, /'hook' 'codex'$/);
  assert.equal(hookCommand.split(binary).length, 2);
  run(["daemon", "start"]);
  execFileSync("sh", ["-c", hookCommand], { env, encoding: "utf8", input: JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "sea-test", turn_id: "t1", cwd: home, prompt: "APP-123" }), timeout: 5000 });
  run(["hook", "codex"], JSON.stringify({ hook_event_name: "Stop", session_id: "sea-test", turn_id: "t1" }));
  assert.equal(JSON.parse(run(["today", "--json"])).rows[0].issue, "APP-123");
  assert.equal(JSON.parse(run(["today", "--by-project", "--json"])).rows[0].projectName, basename(home));
  assert.equal(JSON.parse(run(["watch", "--count", "1", "--by-project", "--json"])).totals.rows[0].projectName, basename(home));
  const initial = JSON.parse(run(["status"])).recovery as { workerPid: number; supervisorPid: number };
  assert.ok(initial.workerPid && initial.supervisorPid);
  process.kill(initial.workerPid, "SIGKILL");
  let recovered = false;
  for (let attempt = 0; attempt < 100; attempt++) {
    await delay(100);
    try {
      const status = JSON.parse(run(["status"]));
      if (status.running && status.recovery.workerPid !== initial.workerPid) { recovered = true; break; }
    } catch { /* worker may not yet be listening */ }
  }
  assert.ok(recovered, "Binary worker did not recover");
  assert.equal(JSON.parse(run(["today", "--json"])).rows[0].issue, "APP-123");
  client = new Client({ name: "binary-test", version: "1" });
  await client.connect(new StdioClientTransport({ command: binary, args: ["mcp"], env: { WAGLIU_HOME: home }, stderr: "pipe" }));
  const response = await client.callTool({ name: "get_timesheet", arguments: { period: "today" } });
  assert.notEqual(response.isError, true);
  assert.ok(JSON.stringify(response.structuredContent).includes("APP-123"));
  await client.close();
  client = undefined;
  run(["daemon", "stop"]);
  console.log("Binary smoke test passed: CLI, daemon crash recovery, hooks, SQLite, and MCP stdio");
} finally { await client?.close(); try { run(["daemon", "stop"]); } finally { rmSync(home, { recursive: true, force: true }); } }
