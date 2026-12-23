import { test } from "node:test";
import assert from "node:assert/strict";
import { defaults } from "../src/core/config.js";
import { candidatesFrom, validateEvent } from "../src/core/events.js";
import { normalizeHook } from "../src/collectors/hooks.js";
import { reconstruct } from "../src/core/intervals.js";
import { applyCorrections, computeReport, logicalProject, projectName } from "../src/core/report.js";
import type { ActivityEvent, Interval } from "../src/core/types.js";

function signal(type: ActivityEvent["type"], at: number, options: Partial<ActivityEvent> = {}): ActivityEvent {
  return { id: String(at), version: 1, source: "codex", session: "main", type, at, candidates: [], ...options };
}

function turn(at: number, prompt: string, context: Partial<ActivityEvent> = {}): ActivityEvent[] {
  const options = { ...context, turn: String(at) };
  return [
    signal("turn.started", at, { ...options, candidates: candidatesFrom(prompt, "prompt") }),
    signal("turn.completed", at + 10, options),
  ];
}

function resolve(events: ActivityEvent[]) {
  return applyCorrections(reconstruct(events).intervals, [], new Map());
}

test("incidental Jira references and automated notifications cannot assign a task or seed the next turn", () => {
  const prompt = "Fix the time tracker, it wrongly assigned ACME-54 in PRIVATE-EXAMPLE";
  const first = validateEvent(turn(0, prompt)[0]);
  assert.deepEqual(first.candidates, [{ source: "mention", key: "ACME-54" }]);
  assert.ok(!JSON.stringify(first).includes("PRIVATE-EXAMPLE"));
  assert.deepEqual(candidatesFrom("L262-272", "prompt"), []);
  assert.deepEqual(candidatesFrom("ACME-54 was wrongly assigned", "prompt"), [{ source: "mention", key: "ACME-54" }]);
  assert.deepEqual(candidatesFrom("Peer result: ACME-79", "prompt"), []);
  assert.deepEqual(candidatesFrom("<task-notification>ACME-79</task-notification>", "prompt"), []);
  assert.deepEqual(candidatesFrom("<teammate-message>Implement LINK-22</teammate-message>", "prompt"), []);
  const result = resolve([...turn(0, prompt), ...turn(20, "continue")]);
  assert.ok(result.every((item) => !item.issue && !item.project && item.confidence === "unassigned"));
});

test("replayed and ordinary intervals use the same project identity, including rules on a Git root", () => {
  const worktree = "/Workspace/acme";
  const repository = worktree + "/.git";
  const [first, second, third] = reconstruct([
    ...turn(0, "APP-123", { worktree, repository }), ...turn(20, "continue", { worktree, repository }),
    ...turn(40, "continue", { worktree: "/home/user/scratchpad" }),
  ]).intervals;
  const intervals = applyCorrections([
    first!, { ...second!, transcript: { projectId: worktree, projectName: "acme", confidence: "medium", issue: "APP-123" } }, third!,
  ], [{ repository, project: "APP", organization: "client" }], new Map());
  const report = computeReport(intervals, { start: 0, end: 60 }, defaults.policy, "project");
  assert.equal(report.rows.length, 1);
  assert.equal(report.rows[0]?.organization, "client");
  assert.equal(report.rows[0]?.total, 30);
});

test("explicit task labels, Jira links and requests take priority, with ambiguous requests left for review", () => {
  for (const prompt of ["APP-123", "[APP-123] New design", "Implement APP-123", "Puoi lavorare su APP-123", "Lavora sul ticket APP-123", "https://jira.invalid/browse/APP-123"]) {
    assert.deepEqual(candidatesFrom(prompt, "prompt"), [{ source: "prompt", key: "APP-123" }], prompt);
  }
  const result = resolve([
    ...turn(0, "Implement APP-123"),
    ...turn(20, "The old logs mention APP-456"),
    ...turn(40, "Implement APP-123 and APP-456"),
    ...turn(60, "Continue"),
  ]);
  assert.deepEqual(result.map((item) => [item.issue, item.confidence]), [
    ["APP-123", "high"], ["APP-123", "medium"], [undefined, "conflict"], [undefined, "unassigned"],
  ]);
});

test("Italian task requests and structured Jira operations supply bounded evidence without copying tool bodies", () => {
  assert.deepEqual(candidatesFrom("Verifichiamo e facciamo DEMO-1016, che dipende da DEMO-1014", "prompt"), [{ source: "prompt", key: "DEMO-1016" }, { source: "mention", key: "DEMO-1014" }]);
  assert.deepEqual(candidatesFrom("Another Claude session sent a message: ACME-79", "prompt"), []);
  const tool = normalizeHook("claude", { hook_event_name: "PostToolUse", session_id: "main", tool_name: "mcp__jira__jira_add_comment", tool_input: { issue_key: "APP-123", body: "private fixture content" } }, defaults, 3)!;
  assert.deepEqual(tool.candidates, [{ source: "jira", key: "APP-123" }]);
  assert.ok(!JSON.stringify(tool).includes("private fixture content"));
  const result = resolve([signal("turn.started", 0, { source: "claude", candidates: [{ source: "branch", key: "APP-456" }] }), tool, signal("turn.completed", 10, { source: "claude" })]);
  assert.equal(result[0]?.issue, "APP-123");
  assert.equal(result[0]?.confidence, "medium");
});

test("project context follows related services and scratch directories without rewriting observed paths", () => {
  const worktree = "/Workspace/acme";
  const api = { worktree: worktree + "/bff-service", repository: worktree + "/bff-service/.git", branch: "main" };
  const ui = { worktree: worktree + "/acme-fe", repository: worktree + "/acme-fe/.git", branch: "main" };
  const events = [
    ...turn(0, "APP-123", { worktree }),
    ...turn(20, "continue", api),
    ...turn(40, "continue", { worktree: "/home/user/notes" }),
    ...turn(60, "continue", { worktree: "/tmp/task" }),
    ...turn(80, "continue", ui),
    ...turn(100, "continue", { worktree: "/Workspace/other", repository: "/Workspace/other/.git" }),
  ];
  const intervals = resolve(events);
  assert.deepEqual(intervals.map((item) => item.issue), ["APP-123", "APP-123", "APP-123", "APP-123", "APP-123", undefined]);
  assert.equal(intervals[2]?.worktree, "/home/user/notes");
  assert.equal(intervals[2]?.repository, undefined);
  const report = computeReport(intervals, { start: 0, end: 120 }, defaults.policy, "project");
  assert.deepEqual(report.rows.map((row) => [row.projectName, row.total]), [["acme", 50], ["other", 10]]);
});

test("named sibling repositories share a logical identity, with separate checkout and session evidence", () => {
  const front = { worktree: "/Workspace/acme/acme-fe", repository: "/Workspace/acme/acme-fe/.git" };
  const back = { worktree: "/Workspace/acme/acme-be", repository: "/Workspace/acme/acme-be/.git" };
  const linked = { ...back, worktree: "/worktrees/feature" };
  assert.deepEqual(logicalProject(front), logicalProject(back));
  assert.deepEqual(logicalProject(back), logicalProject(linked));
  assert.notDeepEqual(logicalProject(front), logicalProject({ repository: "/other/acme/acme-fe/.git" }));
  assert.notDeepEqual(logicalProject(front), logicalProject({ repository: "/Workspace/unrelated/.git" }, "/Workspace"));
  const intervals = resolve([
    ...turn(0, "APP-123", front),
    ...turn(20, "continue", back),
    ...turn(40, "continue", { ...back, session: "independent" }),
    ...turn(60, "continue", { ...back, source: "claude" }),
    ...turn(80, "continue", { ...linked }),
  ]);
  assert.deepEqual(intervals.map((item) => item.issue), ["APP-123", "APP-123", undefined, undefined, undefined]);
  assert.deepEqual(intervals.map((item) => item.worktree), [front.worktree, back.worktree, back.worktree, back.worktree, linked.worktree]);
});

test("repeated context hooks retain historical segment IDs without inheriting a different checkout's branch", () => {
  const root = { repository: "/workspace/acme/.git", worktree: "/workspace/acme", branch: "feature/APP-53" };
  const other = { repository: root.repository, worktree: "/tmp/worktree", branch: "feature/APP-65" };
  const events = [signal("turn.started", 0, root),
    signal("context.changed", 1, { ...other, candidates: [{ key: "APP-65", source: "branch" }] }),
    signal("tool.started", 2, { ...root, candidates: [{ key: "APP-53", source: "branch" }] }),
    signal("context.changed", 3, { ...other, candidates: [{ key: "APP-65", source: "branch" }] }),
    signal("turn.completed", 5, root)];
  const intervals = reconstruct(events).intervals;
  assert.deepEqual(intervals.map(({ id, start, end }) => [id, start, end]), [["0:ai", 0, 1], ["1:ai", 1, 3], ["3:ai", 3, 5]]);
  assert.ok(intervals.slice(1).every((item) => item.candidates.every((candidate) => candidate.key !== "APP-53")));
});

test("turn identity survives untagged CWD changes, pauses and resumes, with independent subagent evidence", () => {
  const main = { turn: "t1", worktree: "/Workspace/acme" };
  const child = { turn: "another", agent: "child" };
  const events = [
    signal("turn.started", 0, { ...main, candidates: [...candidatesFrom("APP-123", "prompt"), ...candidatesFrom("APP-456", "branch")] }),
    signal("agent.started", 1, child),
    signal("context.changed", 2, { ...child, worktree: "/other" }),
    signal("agent.completed", 3, child),
    signal("context.changed", 4, { worktree: "/tmp/task" }),
    signal("permission.requested", 6),
    signal("activity.resumed", 8),
    signal("turn.completed", 10, main),
    ...turn(12, "continue", main),
  ];
  const result = resolve(events);
  assert.ok(result.filter((item) => item.kind === "subagent").every((item) => item.issue === undefined && item.turn === "another"));
  assert.deepEqual(result.filter((item) => item.kind !== "subagent").map((item) => [item.issue, item.turn, item.start, item.end]), [
    ["APP-123", "t1", 0, 4], ["APP-123", "t1", 4, 6], ["APP-123", "t1", 6, 8], ["APP-123", "t1", 8, 10], ["APP-123", "12", 12, 22],
  ]);
});

test("applied transcript evidence can clear a false attribution while preserving rule, session and correction precedence", () => {
  const repository = "/Workspace/tracker/.git";
  const raw = reconstruct(turn(0, "ACME-54", { repository })).intervals[0]!;
  const cleared: Interval = { ...raw, transcript: { confidence: "medium", projectId: "local", projectName: "Tracker" } };
  const item: Interval = { ...cleared, transcript: { ...cleared.transcript, issue: "APP-123", confidence: "medium" } };
  const rule = { repository, project: "OTHER" };
  const resolved = applyCorrections([cleared, item], [], new Map());
  assert.equal(projectName(resolved[0]!), "Tracker");
  assert.deepEqual(resolved.map((interval) => [interval.issue, interval.project, interval.confidence]), [
    [undefined, undefined, "unassigned"], ["APP-123", "APP", "medium"],
  ]);
  const conflict = applyCorrections([item], [rule], new Map())[0]!;
  assert.deepEqual([conflict.issue, conflict.project, conflict.confidence], [undefined, "OTHER", "conflict"]);
  const sessions = new Map([["codex:main", { issue: "TASK-2" }]]);
  assert.equal(applyCorrections([item], [rule], new Map(), sessions)[0]?.issue, "TASK-2");
  const edits = new Map([[item.id, [{ issue: "OTHER-1" }]]]);
  assert.equal(applyCorrections([item], [rule], edits, sessions)[0]?.issue, "OTHER-1");
});
