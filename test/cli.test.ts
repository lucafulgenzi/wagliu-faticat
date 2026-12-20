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
