import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const cli = fileURLToPath(new URL("../src/cli/main.js", import.meta.url));

test("isolated CLI uses queue, daemon, review, approval, exports and durable storage", async () => {
  const home = mkdtempSync(join(tmpdir(), "wagliu-cli-"));
  const env = { ...process.env, WAGLIU_HOME: home };
  writeFileSync(join(home, "config.json"), JSON.stringify({ monitorHuman: false }), { mode: 0o600 });
  const run = (args: string[], input?: string): string => execFileSync(process.execPath, [cli, ...args], { encoding: "utf8", env, input, timeout: 15000 });
  try {
    assert.equal(run(["hook", "codex"], JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "smoke", turn_id: "first", prompt: "Implement APP-101 PRIVATE-FIXTURE" })), "{}\n");
    run(["daemon", "start"]);
    run(["config", "set", "monitorHuman", "false"]);
    run(["hook", "codex"], JSON.stringify({ hook_event_name: "Stop", session_id: "smoke", turn_id: "first" }));
    const result = JSON.parse(run(["today", "--json"]));
    assert.equal(result.intervals.length, 1);
    assert.equal(result.intervals[0].issue, "APP-101");
    assert.ok(result.totalMs > 0);
    const id = result.intervals[0].id;
    run(["assign", id, "--issue", "APP-102", "--organization", "test-client"]);
    run(["approve"]);
    const csv = run(["export", "--approved"]);
    assert.match(csv, /APP-102/);
    assert.match(csv, /test-client/);
    assert.doesNotMatch(csv, /APP-101/);
    run(["daemon", "stop"]);
    assert.equal(JSON.parse(run(["status"])).running, false);
    assert.equal(JSON.parse(run(["today", "--approved", "--json"])).rows[0].issue, "APP-102");
    assert.equal(JSON.parse(run(["status"])).running, false);
    run(["daemon", "start"]);
    const approved = JSON.parse(run(["today", "--approved", "--json"]));
    assert.equal(approved.rows[0].issue, "APP-102");
    assert.equal(JSON.parse(run(["retention"])).unlimited, true);
    run(["retention", "30"]);
    assert.equal(JSON.parse(run(["retention"])).retentionDays, 30);
    run(["retention", "unlimited"]);
    assert.equal(JSON.parse(run(["retention"])).unlimited, true);
    const db = new DatabaseSync(join(home, "data.sqlite"));
    const events = db.prepare("SELECT body FROM events").all();
    assert.ok(events.every((row) => !String(row.body).includes("PRIVATE-FIXTURE")));
    db.close();
    assert.doesNotMatch(readFileSync(join(home, "daemon.log"), "utf8"), /PRIVATE-FIXTURE/);
  } finally {
    try { run(["daemon", "stop"]); } finally { rmSync(home, { recursive: true, force: true }); }
  }
});

test("offline CLI supports project rules, manual corrections and session assignment without starting monitoring", () => {
  const home = mkdtempSync(join(tmpdir(), "wagliu-offline-"));
  const env = { ...process.env, WAGLIU_HOME: home };
  const run = (args: string[], input?: string): string => execFileSync(process.execPath, [cli, ...args], { encoding: "utf8", env, input, timeout: 15000 });
  try {
    assert.match(run(["--help"]), /mcp/);
    assert.equal(run(["--version"]).trim(), "0.2.0");
    run(["config", "set", "policy.waiting", "true"]);
    run(["projects", "set", "/tmp/repo", "APP", "--path", "api", "--organization", "customer"]);
    assert.equal(JSON.parse(run(["projects"])).rules[0].pathPrefix, "api");
    run(["projects", "remove", "/tmp/repo", "--path", "api"]);
    const manual = JSON.parse(run(["add", "--start", "2026-12-20T09:00:00", "--end", "2026-12-20T10:00:00", "--issue", "APP-123", "--kind", "human"]));
    run(["edit", manual.id, "--end", "2026-12-20T10:30:00"]);
    assert.equal(JSON.parse(run(["today", "--date", "2026-12-20", "--json"])).totalMs, 5400000);
    run(["ignore", manual.id]);
    assert.equal(JSON.parse(run(["today", "--date", "2026-12-20", "--json"])).totalMs, 0);
    run(["restore", manual.id]);
    run(["assign", manual.id, "--issue", "APP-123"]);
    run(["split", manual.id, "--at", "2026-12-20T09:30:00", "--first", "APP-123", "--second", "APP-456"]);
    const report = JSON.parse(run(["today", "--date", "2026-12-20", "--json"]));
    assert.equal(report.rows.length, 2);
    assert.equal(report.totalMs, 3600000);
    assert.match(run(["review", "--date", "2026-12-20", "--all"]), /APP-456/);
    run(["hook", "claude"], JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "mcp-session", prompt: "APP-123" }));
    run(["hook", "claude"], JSON.stringify({ hook_event_name: "Stop", session_id: "mcp-session" }));
    assert.equal(JSON.parse(run(["sessions"]))[0].sessionId, "mcp-session");
    run(["session", "assign", "claude", "mcp-session", "--issue", "APP-789"]);
    assert.equal(JSON.parse(run(["sessions"]))[0].assignment.issue, "APP-789");
    run(["session", "clear", "claude", "mcp-session"]);
    run(["backup", join(home, "backup.sqlite")]);
    assert.equal(JSON.parse(run(["status"])).running, false);
    run(["purge", "--all"]);
    assert.equal(JSON.parse(run(["today", "--date", "2026-12-20", "--json"])).totalMs, 0);
  } finally { rmSync(home, { recursive: true, force: true }); }
});
