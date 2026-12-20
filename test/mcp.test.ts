import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { paths } from "../src/core/config.js";
import { period } from "../src/core/report.js";
import { Store } from "../src/storage/store.js";
import type { ActivityEvent } from "../src/core/types.js";

const cli = fileURLToPath(new URL("../src/cli/main.js", import.meta.url));
const range = period("today", "2026-12-20");
const start = range.start + 9 * 3600000;

function fixture(home: string) {
  const location = paths(home);
  const store = new Store(location.database);
  const event = (type: ActivityEvent["type"], at: number, session: string, source: ActivityEvent["source"], key?: string): ActivityEvent => ({ id: randomUUID(), version: 1, source, type, session, at, candidates: key ? [{ key, source: "prompt" }] : [], repository: "/private/company/repository/.git" });
  const a = event("turn.started", start, "session-a", "claude", "APP-123");
  const b = event("turn.started", start, "session-b", "codex", "APP-123");
  store.ingest(a);
  store.ingest(b);
  store.ingest(event("turn.completed", start + 3600000, "session-a", "claude"));
  store.ingest(event("turn.completed", start + 3600000, "session-b", "codex"));
  store.close();
  writeFileSync(location.config, JSON.stringify({ monitorHuman: false }), { mode: 0o600 });
  return { location, intervalA: `${a.id}:ai` };
}

async function connect(home: string, readOnly = false) {
  const client = new Client({ name: "integration-tests", version: "1.0.0" });
  const transport = new StdioClientTransport({ command: process.execPath, args: [cli, "mcp", ...(readOnly ? ["--read-only"] : [])], env: { WAGLIU_HOME: home }, stderr: "pipe" });
  await client.connect(transport);
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const data = await client.callTool({ name, arguments: args });
  if (data.isError) throw new Error(JSON.stringify(data));
  return data.structuredContent as Record<string, unknown>;
}

const opts = { period: "today", date: "2026-12-20" };

test("MCP stdio exposes summaries, paginated activities, session assignment and immutable approvals offline", async () => {
  const home = mkdtempSync(join(tmpdir(), "wagliu-mcp-"));
  const { intervalA } = fixture(home);
  const client = await connect(home);
  try {
    const tools = (await client.listTools()).tools;
    assert.ok(tools.some((tool) => tool.name === "assign_session"));
    const summary = await call(client, "get_timesheet", opts);
    assert.equal(summary.totalMs, 7200000);
    assert.equal(summary.elapsedMs, 3600000);
    assert.doesNotMatch(JSON.stringify(summary), /private\/company/);
    const projects = await call(client, "get_timesheet", { ...opts, groupBy: "project" });
    assert.equal((projects.rows as Record<string, unknown>[])[0]?.projectName, "repository");
    assert.equal((projects.rows as Record<string, unknown>[])[0]?.totalMs, 7200000);
    assert.equal(projects.totalMs, 7200000);
    assert.doesNotMatch(JSON.stringify(projects), /private\/company/);
    const status = await call(client, "get_status");
    assert.equal(status.running, false);
    const listings = await call(client, "list_activities", { ...opts, needsReview: false, limit: 1 });
    assert.equal((listings.activities as unknown[]).length, 1);
    assert.equal(listings.nextOffset, 1);
    assert.equal((listings.activities as Record<string, unknown>[])[0]?.projectName, "repository");
    assert.doesNotMatch(JSON.stringify(listings), /private\/company/);
    const sessions = await call(client, "list_sessions", opts);
    assert.equal((sessions.sessions as unknown[]).length, 2);
    const approval = await call(client, "approve_timesheet", opts);
    assert.equal(typeof approval.approvalId, "number");
    await call(client, "assign_session", { source: "claude", sessionId: "session-a", issue: "APP-456", organization: "customer" });
    const filtered = await call(client, "get_timesheet", { ...opts, issue: "APP-456", organization: "customer" });
    assert.equal(filtered.totalMs, 3600000);
    const historical = await call(client, "get_timesheet", { ...opts, approved: true });
    assert.equal(historical.totalMs, 7200000);
    assert.equal((historical.rows as Record<string, unknown>[])[0]?.issue, "APP-123");
    await call(client, "assign_activity", { intervalId: intervalA, issue: "APP-789" });
    await call(client, "clear_session_assignment", { source: "claude", sessionId: "session-a" });
    const current = await call(client, "get_timesheet", { ...opts, issue: "APP-789" });
    assert.equal(current.totalMs, 3600000);
    assert.equal((await call(client, "get_status")).running, false);
    const invalid = await client.callTool({ name: "assign_session", arguments: { source: "codex", sessionId: "unknown", issue: "APP-101" } });
    assert.equal(invalid.isError, true);
  } finally { await client.close(); rmSync(home, { recursive: true, force: true }); }
});

test("read-only MCP exposes no modifying tools and works against the running daemon", async () => {
  const home = mkdtempSync(join(tmpdir(), "wagliu-mcp-"));
  fixture(home);
  const run = (args: string[]) => execFileSync(process.execPath, [cli, ...args], { encoding: "utf8", env: { ...process.env, WAGLIU_HOME: home } });
  run(["daemon", "start"]);
  const client = await connect(home, true);
  try {
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    assert.deepEqual(names.sort(), ["get_status", "get_timesheet", "list_activities", "list_sessions"].sort());
    assert.equal((await call(client, "get_status")).running, true);
    assert.equal((await call(client, "get_timesheet", opts)).totalMs, 7200000);
    const invalid = await client.callTool({ name: "list_activities", arguments: { ...opts, limit: 101 } });
    assert.equal(invalid.isError, true);
  } finally { await client.close(); run(["daemon", "stop"]); rmSync(home, { recursive: true, force: true }); }
});
