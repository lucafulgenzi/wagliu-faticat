import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { paths } from "../src/core/config.js";
import { reconstruct } from "../src/core/intervals.js";
import { computeReport } from "../src/core/report.js";
import type { Report } from "../src/core/report.js";
import type { ActivityEvent, Interval } from "../src/core/types.js";
import { reconcileTranscripts } from "../src/collectors/transcripts.js";
import { Store } from "../src/storage/store.js";
import { Service } from "../src/daemon/service.js";
import type { ReplayResult } from "../src/daemon/service.js";

const start = Date.parse("2026-12-21T08:00:00Z");
const range = { start, end: start + 120000, timezone: "UTC" };
const timestamp = (at: number) => new Date(start + at).toISOString();
const uuid = "ba000000-0000-4000-8000-000000000001";
function event(id: string, at: number, type: ActivityEvent["type"], context: Partial<ActivityEvent> = {}): ActivityEvent {
  return { id, version: 1, at: start + at, source: "claude", type, session: "main", worktree: "/workspace/demo", candidates: [], ...context };
}
function prompt(sessionId: string, at: number, content: string, origin = "human", cwd = "/workspace/demo") {
  return { timestamp: timestamp(at), type: "user", sessionId, cwd, message: { content }, turnOrigin: origin, turnPromptId: `prompt-${at}` };
}
function stop(sessionId: string, at: number) { return { timestamp: timestamp(at), sessionId, type: "system", subtype: "stop_hook_summary" }; }
function file(path: string, rows: object[]): void { writeFileSync(path, rows.map((row) => JSON.stringify(row)).join("\n") + "\n{partial"); }
function fixture() {
  const home = mkdtempSync(join(tmpdir(), "wagliu-transcript-"));
  const claude = join(home, "claude");
  const codex = join(home, "codex");
  const project = join(claude, "projects", "workspace-demo");
  const agentDir = join(project, "main", "subagents");
  mkdirSync(agentDir, { recursive: true });
  const codexDir = join(codex, "sessions", "2026", "12", "21");
  mkdirSync(codexDir, { recursive: true });
  return { home, project, agentDir, codexDir, locations: { claude, codex } };
}

test("native replay follows the user's task across temporary directories, synthetic results and a direct task change", () => {
  const f = fixture();
  try {
    file(join(f.project, "main.jsonl"), [
      prompt("main", 0, "Verifichiamo e facciamo DEMO-1016"), stop("main", 10000),
      prompt("main", 15000, "Scrivi il commento per Jira, password [fixture private value]", "human", "/tmp/scratchpad"), stop("main", 25000),
      prompt("main", 30000, "Another Claude session sent a message: review of LINK-22", "peer"), stop("main", 40000),
      prompt("main", 50000, "Passiamo a DEMO-1018"), stop("main", 60000),
      // A copied transcript from a different conversation is not evidence for this session.
      prompt("copied", 65000, "Implement ACME-99"),
      prompt("main", 70000, "Pubblica il commento"), stop("main", 75000),
    ]);
    file(join(f.codexDir, `rollout-${uuid}.jsonl`), [
      { timestamp: timestamp(0), type: "session_meta", payload: { id: uuid, cwd: "/workspace/wagliu-faticat" } },
      { timestamp: timestamp(2000), type: "event_msg", payload: { type: "task_started", turn_id: "turn-1" } },
      { timestamp: timestamp(2000), type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Il time report su ACME-54 non viene registrato" }] } },
      { timestamp: timestamp(9000), type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Procedi" }] } },
      { timestamp: timestamp(12000), type: "event_msg", payload: { type: "task_complete", turn_id: "turn-1" } },
    ]);
    const events = [event("first", 100, "turn.started"), event("end", 10000, "turn.completed"),
      event("notes", 15100, "turn.started", { worktree: "/tmp/scratchpad" }), event("notes-stop", 25000, "turn.completed", { worktree: "/tmp/scratchpad" }),
      event("peer", 30100, "turn.started", { candidates: [{ key: "LINK-22", source: "prompt" }] }), event("peer-stop", 40000, "turn.completed"),
      event("new", 50100, "turn.started"), event("new-stop", 60000, "turn.completed"),
      event("follow-up", 70100, "turn.started"), event("follow-stop", 75000, "turn.completed"),
      event("codex", 2100, "turn.started", { source: "codex", session: uuid, worktree: "/workspace/wagliu-faticat", candidates: [{ key: "ACME-54", source: "prompt" }] }),
      event("codex-stop", 12000, "turn.completed", { source: "codex", session: uuid, worktree: "/workspace/wagliu-faticat" })];
    const intervals = reconstruct(events).intervals;
    const result = reconcileTranscripts(intervals, range, f.locations);
    assert.equal(result.matchedSessions, 2);
    assert.equal(result.matchedIntervals, 6);
    for (const id of ["first", "notes", "peer"]) assert.equal(result.hints.get(`${id}:ai`)?.issue, "DEMO-1016");
    assert.equal(result.hints.get("notes:ai")?.projectName, "demo");
    assert.equal(result.hints.get("new:ai")?.issue, "DEMO-1018");
    assert.equal(result.hints.get("follow-up:ai")?.issue, "DEMO-1018");
    assert.equal(result.hints.get("codex:ai")?.issue, undefined);
    assert.equal(result.hints.get("codex:ai")?.projectName, "wagliu-faticat");
    assert.equal(result.matchedMs, intervals.reduce((sum, item) => sum + item.end - item.start, 0));
    assert.equal(result.overlapMs, result.matchedMs);
    assert.ok(!JSON.stringify([...result.hints]).includes("fixture private value"));
  } finally { rmSync(f.home, { recursive: true, force: true }); }
});

test("replay retains joint task ambiguity and uses the actual task of a concurrent agent and its reviewer", () => {
  const f = fixture();
  try {
    const cwd = "/workspace/acmesuite/acmesuite-be";
    file(join(f.project, "main.jsonl"), [prompt("main", 0, "Vediamo ACME-61", "human", cwd), stop("main", 4000), prompt("main", 5000, "Prima ACME-96 qui", "human", cwd), stop("main", 9000), prompt("main", 10000, "Sì, falli insieme", "human", cwd), stop("main", 40000)]);
    file(join(f.agentDir, "agent-worker.jsonl"), [{ ...prompt("main", 12000, "You are implementing Task 2: migration and policies (ACME-96) on branch feature/ACME-61-registration."), agentId: "worker" }, { timestamp: timestamp(20000), sessionId: "main", agentId: "worker", type: "assistant" }]);
    file(join(f.agentDir, "agent-reviewer.jsonl"), [{ ...prompt("main", 21000, "Review the requirements in task-2-brief.md. ACME-65 is context only."), agentId: "reviewer" }, { timestamp: timestamp(30000), sessionId: "main", agentId: "reviewer", type: "assistant" }]);
    const intervals: Interval[] = [
      { id: "parent:ai", source: "claude", session: "main", actor: "claude:main:main", kind: "ai", start: start + 10000, end: start + 40000, candidates: [], eventIds: ["parent"], quality: "observed" },
      { id: "worker:subagent", source: "claude", session: "main", actor: "claude:main:worker", kind: "subagent", start: start + 12000, end: start + 20000, candidates: [{ key: "ACME-61", source: "branch" }], eventIds: ["worker"], quality: "observed" },
      { id: "reviewer:subagent", source: "claude", session: "main", actor: "claude:main:reviewer", kind: "subagent", start: start + 21000, end: start + 30000, candidates: [{ key: "ACME-61", source: "branch" }], eventIds: ["reviewer"], quality: "observed" },
    ];
    const result = reconcileTranscripts(intervals, range, f.locations);
    assert.equal(result.hints.get("parent:ai")?.issue, undefined);
    assert.equal(result.hints.get("parent:ai")?.project, "ACME");
    assert.deepEqual(result.hints.get("parent:ai")?.relatedIssues, ["ACME-61", "ACME-96"]);
    assert.equal(result.hints.get("parent:ai")?.projectName, "acmesuite");
    assert.equal(result.hints.get("worker:subagent")?.issue, "ACME-96");
    assert.equal(result.hints.get("reviewer:subagent")?.issue, "ACME-96");
    assert.equal(result.matchedMs, 47000);
    assert.equal(result.transcriptMs, 47000);
  } finally { rmSync(f.home, { recursive: true, force: true }); }
});

test("a genuine workspace change resets inherited task evidence but notes do not", () => {
  const f = fixture();
  try {
    file(join(f.project, "main.jsonl"), [prompt("main", 0, "Vediamo DEMO-1016"), stop("main", 10000), prompt("main", 20000, "Continua", "human", "/workspace/acmesuite/acmesuite-be"), stop("main", 30000), prompt("main", 40000, "Vediamo ACME-61", "human", "/workspace/acmesuite/acmesuite-be"), stop("main", 50000), prompt("main", 60000, "Continua", "human", "/tmp/scratchpad"), stop("main", 70000)]);
    const intervals = [0, 20000, 40000, 60000].map((at): Interval => ({ id: `${at}:ai`, start: start + at, end: start + at + 10000, source: "claude", session: "main", actor: "claude:main:main", kind: "ai", candidates: [], eventIds: [String(at)], quality: "observed" }));
    const result = reconcileTranscripts(intervals, range, f.locations);
    assert.equal(result.hints.get("0:ai")?.issue, "DEMO-1016");
    assert.equal(result.hints.get("20000:ai")?.issue, undefined);
    assert.equal(result.hints.get("20000:ai")?.projectName, "acmesuite");
    assert.equal(result.hints.get("40000:ai")?.issue, "ACME-61");
    assert.equal(result.hints.get("60000:ai")?.issue, "ACME-61");
    assert.equal(result.hints.get("60000:ai")?.projectName, "acmesuite");
  } finally { rmSync(f.home, { recursive: true, force: true }); }
});

test("explicit transcript replay is previewable, idempotent and preserves durations, manual corrections and approvals", () => {
  const f = fixture();
  const location = paths(join(f.home, "state"));
  const store = new Store(location.database);
  try {
    file(join(f.project, "main.jsonl"), [prompt("main", 0, "Vediamo DEMO-1016"), stop("main", 10000), prompt("main", 20000, "Pubblica il commento"), stop("main", 30000)]);
    store.ingestBatch([event("one", 100, "turn.started", { candidates: [{ key: "OTHER-42", source: "branch" }] }), event("end-one", 10000, "turn.completed"), event("two", 20100, "turn.started"), event("end-two", 30000, "turn.completed")]);
    const service = new Service(store, location, undefined, f.locations);
    const original = service.handle({ action: "report", data: range }) as Report;
    service.handle({ action: "assign", data: { id: "one:ai", assignment: { issue: "DEMO-999" } } });
    service.handle({ action: "approve", data: range });
    const approved = store.approval(range);
    const data = { range, transcripts: true };
    const preview = service.handle({ action: "replay.preview", data }) as ReplayResult;
    assert.equal(preview.applied, 0);
    assert.equal(store.transcriptHints().size, 0);
    assert.equal(preview.transcripts?.matchedIntervals, 2);
    assert.throws(() => service.handle({ action: "replay.applyChecked", data: { ...data, expect: "0".repeat(64) } }), /Replay preview changed/);
    const applied = service.handle({ action: "replay.applyChecked", data: { ...data, expect: preview.planId } }) as ReplayResult;
    assert.equal(applied.applied, 2);
    const report = service.handle({ action: "report", data: range }) as Report;
    assert.deepEqual(report.intervals.map((item) => item.issue), ["DEMO-999", "DEMO-1016"]);
    assert.deepEqual(report.intervals.map(({ id, start, end }) => [id, start, end]), original.intervals.map(({ id, start, end }) => [id, start, end]));
    assert.equal(computeReport(report.intervals, range, report.policy, "project").rows[0]?.projectName, "demo");
    assert.ok(report.intervals.every((item) => item.repository === "/workspace/demo"), "legacy MCP can group all activities through its repository field");
    const nativeReport = service.handle({ action: "report", data: { ...range, projection: "native" } }) as Report;
    assert.ok(nativeReport.intervals.every((item) => item.repository === undefined && item.worktree === "/workspace/demo"));
    assert.deepEqual(store.approval(range), approved);
    assert.equal((service.handle({ action: "replay.apply", data }) as ReplayResult).applied, 0);
    store.purge();
    assert.equal(store.transcriptHints().size, 0);
  } finally { store.close(); rmSync(f.home, { recursive: true, force: true }); }
});
