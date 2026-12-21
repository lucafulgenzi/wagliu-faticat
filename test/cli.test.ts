import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { APP_VERSION } from "../src/core/runtime.js";
import { Store } from "../src/storage/store.js";
import { period } from "../src/core/report.js";
import type { ActivityEvent } from "../src/core/types.js";

const cli = fileURLToPath(new URL("../src/cli/main.js", import.meta.url));

test("replay defaults to dry-run and explicitly applies historical attribution without starting the daemon", () => {
  const home = mkdtempSync(join(tmpdir(), "wagliu-replay-"));
  const env = { ...process.env, WAGLIU_HOME: home };
  const cliRun = (args: string[]) => execFileSync(process.execPath, [cli, ...args], { encoding: "utf8", env, timeout: 15000 });
  const start = period("today", "2026-12-20").start + 3600000;
  try {
    const database = join(home, "data.sqlite");
    const store = new Store(database);
    const branch = { key: "APP-53", source: "branch" as const };
    const prompt = { key: "APP-54", source: "prompt" as const };
    const fixture: ActivityEvent[] = [
      { id: "legacy-start", version: 1, source: "claude", type: "turn.started", at: start, session: "legacy-claude", candidates: [branch, prompt] },
      { id: "legacy-end", version: 1, source: "claude", type: "turn.completed", at: start + 60000, session: "legacy-claude", candidates: [branch] },
      { id: "previous-start", version: 1, source: "codex", type: "turn.started", at: start - 86400000, session: "legacy-codex", candidates: [branch, prompt] },
      { id: "previous-end", version: 1, source: "codex", type: "turn.completed", at: start - 86400000 + 120000, session: "legacy-codex", candidates: [branch] },
    ];
    fixture.forEach((item) => store.ingest(item));
    store.close();
    const legacy = new DatabaseSync(database);
    legacy.exec("DROP TABLE attribution_replay; PRAGMA user_version=5");
    legacy.close();
    const args = ["--date", "2026-12-20", "--agent", "claude", "--session", "legacy-claude", "--json"];
    const preview = JSON.parse(cliRun(["replay", ...args]));
    assert.equal(preview.dryRun, true);
    assert.equal(preview.changes[0].after.issue, "APP-54");
    assert.equal(preview.applied, 0);
    const history = JSON.parse(cliRun(["replay", "--all", "--json"]));
    assert.equal(history.eligible, 2);
    assert.equal(history.changes.length, 2);
    assert.deepEqual(history.summary, { affectedSessions: 2, resolved: 2, reassigned: 0, removed: 0, metadataOnly: 0, newlyAssignedMs: 180000 });
    assert.equal(history.range.start, start - 86400000);
    assert.match(history.planId, /^[a-f0-9]{64}$/);
    const updated = new Store(database);
    try {
      updated.ingest({ ...fixture[0]!, id: "current-start", at: start + 86400000, session: "new-chat" });
      updated.ingest({ ...fixture[1]!, id: "current-end", at: start + 86400000 + 60000, session: "new-chat" });
    } finally { updated.close(); }
    assert.equal(JSON.parse(cliRun(["replay", "--all", "--json"])).planId, history.planId);
    assert.throws(() => cliRun(["replay", "--all", "--date", "2026-12-20"]), /Choose --all or a date period/);
    assert.equal(JSON.parse(cliRun(["today", "--date", "2026-12-20", "--json"])).totalMs, 0);
    assert.equal(JSON.parse(cliRun(["status"])).running, false);
    assert.throws(() => cliRun(["replay", "--apply", "--expect", "0".repeat(64), ...args]), /Replay preview changed/);
    assert.equal(JSON.parse(cliRun(["today", "--date", "2026-12-20", "--json"])).totalMs, 0);
    const actual = JSON.parse(cliRun(["replay", "--apply", "--expect", preview.planId, ...args]));
    assert.equal(actual.applied, 1);
    assert.equal(JSON.parse(cliRun(["today", "--date", "2026-12-20", "--json"])).rows[0].issue, "APP-54");
    assert.equal(JSON.parse(cliRun(["replay", "--apply", ...args])).applied, 0);
    assert.throws(() => cliRun(["replay", "--all", "--apply", "--expect", history.planId, "--json"]), /Replay preview changed/);
    const finalPlan = JSON.parse(cliRun(["replay", "--all", "--json"]));
    assert.equal(JSON.parse(cliRun(["replay", "--all", "--apply", "--expect", finalPlan.planId, "--json"])).applied, 1);
    assert.equal(JSON.parse(cliRun(["replay", "--all", "--json"])).changes.length, 0);
    assert.equal(JSON.parse(cliRun(["status"])).running, false);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("full-history replay handles an empty archive without starting monitoring", () => {
  const home = mkdtempSync(join(tmpdir(), "wagliu-empty-replay-"));
  const env = { ...process.env, WAGLIU_HOME: home };
  const run = (args: string[]) => JSON.parse(execFileSync(process.execPath, [cli, ...args], { encoding: "utf8", env, timeout: 15000 }));
  try {
    const preview = run(["replay", "--all", "--json"]);
    assert.equal(preview.dryRun, true);
    assert.equal(preview.eligible, 0);
    assert.equal(preview.changes.length, 0);
    assert.equal(preview.before.totalMs, 0);
    assert.equal(preview.after.totalMs, 0);
    assert.equal(run(["status"]).running, false);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("concurrent configuration changes preserve independent settings offline and with a daemon", async () => {
  const home = mkdtempSync(join(tmpdir(), "wagliu-config-race-"));
  const env = { ...process.env, WAGLIU_HOME: home };
  const run = (args: string[]) => execFileSync(process.execPath, [cli, ...args], { encoding: "utf8", env, timeout: 15000 });
  const execute = promisify(execFile);
  const concurrently = (commands: string[][]) => Promise.all(commands.map((args) => execute(process.execPath, [cli, ...args], { env, timeout: 15000 })));
  writeFileSync(join(home, "config.json"), JSON.stringify({ monitorHuman: false }), { mode: 0o600 });
  try {
    await concurrently([
      ["pause"], ["retention", "30"], ["config", "set", "policy.waiting", "true"],
      ["config", "set", "policy.subagent", "false"], ["config", "set", "sampleSeconds", "60"],
    ]);
    const offline = JSON.parse(run(["config"]));
    assert.equal(offline.paused, true);
    assert.equal(offline.retentionDays, 30);
    assert.equal(offline.policy.waiting, true);
    assert.equal(offline.policy.subagent, false);
    assert.equal(offline.sampleSeconds, 60);
    assert.equal(offline.monitorHuman, false);
    assert.equal(JSON.parse(run(["status"])).running, false);

    run(["daemon", "start"]);
    await concurrently([
      ["resume"], ["retention", "unlimited"], ["config", "set", "policy.waiting", "false"],
      ["config", "set", "policy.subagent", "true"], ["config", "set", "sampleSeconds", "10"],
    ]);
    const online = JSON.parse(run(["config"]));
    assert.equal(online.paused, false);
    assert.equal(online.retentionDays, null);
    assert.equal(online.policy.waiting, false);
    assert.equal(online.policy.subagent, true);
    assert.equal(online.sampleSeconds, 10);
    assert.equal(online.monitorHuman, false);
    assert.equal(JSON.parse(run(["status"])).running, true);
    assert.throws(() => run(["config", "set", "sampleSeconds", "0"]), /Invalid sampleSeconds/);
    assert.deepEqual(JSON.parse(run(["config"])), online);
  } finally {
    try { run(["daemon", "stop"]); } finally { rmSync(home, { recursive: true, force: true }); }
  }
});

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
    assert.equal(run(["--version"]).trim(), APP_VERSION);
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
    assert.equal(JSON.parse(run(["today", "--date", "2026-12-20", "--json"])).totalMs, 5400000);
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

test("watch shows observed concurrent work and daily totals without starting a stopped daemon", async () => {
  const home = mkdtempSync(join(tmpdir(), "wagliu-watch-"));
  const env = { ...process.env, WAGLIU_HOME: home };
  const run = (args: string[], input?: string): string => execFileSync(process.execPath, [cli, ...args], { encoding: "utf8", env, input, timeout: 15000 });
  const hook = (session: string, name: string) => run(["hook", "codex"], JSON.stringify({ hook_event_name: name, session_id: session, turn_id: "turn", prompt: "WF-123 PRIVATE-FIXTURE" }));
  const readWatch = () => JSON.parse(run(["watch", "--count", "1", "--json"]));
  try {
    const stopped = readWatch();
    assert.equal(stopped.state, "stopped");
    assert.equal(stopped.totals, undefined);
    assert.equal(JSON.parse(run(["status"])).running, false);
    assert.throws(() => run(["watch", "--interval", "0", "--count", "1"]), /Interval must be an integer/);
    run(["config", "set", "monitorHuman", "false"]);
    run(["daemon", "start"]);
    hook("watch-first", "UserPromptSubmit");
    hook("watch-second", "UserPromptSubmit");
    await delay(350);
    hook("watch-first", "PostToolUse");
    hook("watch-second", "PostToolUse");

    const observed = readWatch();
    assert.equal(observed.state, "running");
    assert.equal(observed.active.length, 2);
    assert.ok(observed.active.every((item: { issue: string; observedMs: number; stale: boolean }) => item.issue === "WF-123" && item.observedMs > 0 && !item.stale));
    assert.equal(observed.totals.rows.length, 1);
    assert.equal(observed.totals.rows[0].issue, "WF-123");
    assert.ok(observed.totals.assignedMs > observed.totals.elapsedMs);
    assert.doesNotMatch(JSON.stringify(observed), /PRIVATE-FIXTURE/);

    hook("watch-first", "Stop");
    const samples = run(["watch", "--count", "2", "--interval", "1", "--json"]).trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(samples.length, 2);
    assert.ok(samples.every((sample) => sample.active.length === 1));
    assert.ok(samples.every((sample) => sample.active[0].observedMs === samples[0].active[0].observedMs));
    assert.match(run(["watch", "--count", "1"]), /WF-123/);
    hook("watch-second", "Stop");
    assert.equal(readWatch().active.length, 0);
    const folder = join(home, "non-git-project");
    mkdirSync(folder);
    for (const name of ["UserPromptSubmit", "Stop"]) run(["hook", "codex"], JSON.stringify({ hook_event_name: name, session_id: "folder", turn_id: "turn", cwd: folder, prompt: "work without an issue" }));
    const byProject = JSON.parse(run(["today", "--by-project", "--json"]));
    assert.ok(byProject.rows.some((row: { projectName?: string; total: number }) => row.projectName === "non-git-project" && row.total > 0));
    assert.match(run(["today"]), /non-git-project/);
    assert.match(run(["watch", "--count", "1", "--by-project"]), /non-git-project/);
    assert.match(run(["today"]), /\d+h \d{2}m \d{2}s/);
    run(["daemon", "stop"]);
    assert.equal(readWatch().state, "stopped");
    assert.equal(JSON.parse(run(["status"])).running, false);
  } finally {
    try { run(["daemon", "stop"]); } finally { rmSync(home, { recursive: true, force: true }); }
  }
});
