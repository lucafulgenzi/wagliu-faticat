import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, mkdirSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { atomicJson, defaults, isExcluded, paths } from "../src/core/config.js";
import { validateEvent } from "../src/core/events.js";
import { reconstruct } from "../src/core/intervals.js";
import { applyCorrections, computeReport, csv, period } from "../src/core/report.js";
import type { ActivityEvent, Candidate, EventType } from "../src/core/types.js";
import { normalizeHook, installHooks } from "../src/collectors/hooks.js";
import { gitContext } from "../src/collectors/git.js";
import { Store } from "../src/storage/store.js";
import { deliver, drain } from "../src/daemon/queue.js";
import { Service } from "../src/daemon/service.js";

const minute = 60000;
const hour = 60 * minute;
const start = Date.UTC(2026, 11, 20, 9);
const candidate: Candidate = { key: "APP-123", source: "prompt" };
function event(type: EventType, offset: number, options: Partial<ActivityEvent> = {}): ActivityEvent {
  return { id: randomUUID(), version: 1, source: "claude", session: "session", type, at: start + offset, candidates: [], ...options };
}
function report(events: ActivityEvent[]) {
  return computeReport(applyCorrections(reconstruct(events).intervals, [], new Map()), { start, end: start + 24 * hour }, defaults.policy);
}
function temporary(): { directory: string; cleanup: () => void } {
  const directory = mkdtempSync(join(tmpdir(), "wagliu-test-"));
  return { directory, cleanup: () => rmSync(directory, { recursive: true, force: true }) };
}

test("eight hours of parallel sessions yield sixteen cumulative hours", () => {
  const data = report([
    event("turn.started", 0, { candidates: [candidate], session: "first" }),
    event("turn.started", 0, { candidates: [{ key: "APP-456", source: "prompt" }], session: "second", source: "codex" }),
    event("turn.completed", 8 * hour, { session: "first" }),
    event("turn.completed", 8 * hour, { session: "second", source: "codex" }),
  ]);
  assert.equal(data.totalMs, 16 * hour);
  assert.equal(data.elapsedMs, 8 * hour);
  assert.equal(data.rows.length, 2);
});

test("parallel sessions on the same issue remain independent", () => {
  const data = report([event("turn.started", 0, { candidates: [candidate] }), event("turn.started", 0, { source: "codex", candidates: [candidate] }), event("turn.completed", hour), event("turn.completed", hour, { source: "codex" })]);
  assert.equal(data.totalMs, 2 * hour);
  assert.equal(data.elapsedMs, hour);
  assert.equal(data.rows.length, 1);
});

test("unnumbered activities remain grouped by repository or folder, and project totals include numbered work", () => {
  const first = { repository: "/workspace/repo-a/.git", worktree: "/workspace/repo-a" };
  const linked = { repository: first.repository, worktree: "/worktrees/feature" };
  const folder = { worktree: "/workspace/project-b" };
  const another = { worktree: "/another/project-b" };
  const activities = [first, linked, folder, another, { ...first, candidates: [candidate] }, { ...folder, candidates: [candidate] }].flatMap((context, index) => [
    event("turn.started", 0, { ...context, session: `session-${index}` }), event("turn.completed", hour, { session: `session-${index}` }),
  ]);
  const data = report(activities);
  assert.equal(data.totalMs, 2 * hour);
  assert.equal(data.unassignedMs, 4 * hour);
  assert.equal(data.elapsedMs, hour);
  assert.equal(data.rows.find((row) => row.projectName === "repo-a")?.total, 2 * hour);
  assert.equal(data.rows.filter((row) => row.projectName === "project-b").length, 2);
  assert.equal(data.rows.find((row) => row.issue === "APP-123")?.total, 2 * hour);
  const grouped = computeReport(data.intervals, data.range, data.policy, "project");
  assert.equal(grouped.rows.length, 3);
  assert.equal(grouped.rows.find((row) => row.projectName === "repo-a")?.total, 3 * hour);
  assert.deepEqual(grouped.rows.filter((row) => row.projectName === "project-b").map((row) => row.total).sort(), [hour, 2 * hour]);
  assert.equal(grouped.totalMs, data.totalMs);
  assert.equal(grouped.unassignedMs, data.unassignedMs);
  assert.equal(grouped.elapsedMs, data.elapsedMs);
  assert.match(csv(grouped), /project_name/);
  assert.doesNotMatch(csv(grouped), /\/workspace|\/another/);
  const assigned = computeReport(applyCorrections(reconstruct(activities).intervals, [{ repository: folder.worktree, project: "APP" }], new Map()), data.range, defaults.policy);
  assert.ok(assigned.rows.some((row) => row.project === "APP" && !row.issue && row.total === hour));
});

test("non-Git working folders are collected, excluded and available for desktop context", () => {
  const { directory, cleanup } = temporary();
  try {
    mkdirSync(join(directory, "local-project"));
    const folder = realpathSync(join(directory, "local-project"));
    const context = gitContext(folder);
    assert.equal(context.worktree, folder);
    assert.equal(context.repository, undefined);
    const input = { hook_event_name: "UserPromptSubmit", session_id: "folder", cwd: folder, prompt: "local development" };
    const observed = normalizeHook("codex", input, defaults, start)!;
    assert.equal(observed.worktree, folder);
    assert.equal(normalizeHook("codex", input, { ...defaults, excludedPaths: [folder] }, start), undefined);
    const store = new Store(":memory:");
    try {
      store.ingest(observed);
      assert.deepEqual(store.workspaces(), [{ repository: undefined, worktree: folder }]);
      const later = { ...observed, id: randomUUID(), at: start + minute, repository: join(folder, ".git") };
      store.ingest(later);
      store.ingest({ ...observed, id: randomUUID(), at: start - minute });
      assert.equal(store.workspaces()[0]?.repository, later.repository);
    } finally { store.close(); }
  } finally { cleanup(); }
});

test("desktop samples from different non-Git project folders do not merge", () => {
  const first = { source: "desktop" as const, worktree: "/workspace/project-a", app: "Editor" };
  const second = { ...first, worktree: "/workspace/project-b" };
  const data = report([
    event("human.active", 0, first), event("human.active", 15000, first),
    event("human.active", 30000, second), event("human.active", 45000, second), event("human.idle", 60000, second),
  ]);
  assert.deepEqual(data.rows.map((row) => [row.projectName, row.human]), [["project-a", 30000], ["project-b", 30000]]);
});

test("session duration and tool observations do not inflate turn duration", () => {
  const data = report([event("session.started", 0), event("turn.started", minute, { candidates: [candidate] }), event("tool.started", 3 * minute), event("tool.completed", 5 * minute), event("turn.completed", 11 * minute), event("session.ended", hour)]);
  assert.equal(data.totalMs, 10 * minute);
});

test("waiting and subagents are independently measured", () => {
  const data = report([event("turn.started", 0, { candidates: [candidate] }), event("permission.requested", 10 * minute), event("activity.resumed", 30 * minute), event("agent.started", 30 * minute, { agent: "child", candidates: [candidate] }), event("agent.completed", 35 * minute, { agent: "child" }), event("turn.completed", 40 * minute)]);
  const row = data.rows[0]!;
  assert.equal(row.ai, 20 * minute);
  assert.equal(row.waiting, 20 * minute);
  assert.equal(row.subagent, 5 * minute);
  assert.equal(row.total, 25 * minute);
});

test("missing stop uses last observed signal, marked estimated", () => {
  const data = report([event("turn.started", 0, { candidates: [candidate] }), event("tool.completed", 5 * minute)]);
  assert.equal(data.totalMs, 5 * minute);
  assert.equal(data.intervals[0]?.quality, "estimated");
});

test("pausing terminates open activity and avoids charging the gap", () => {
  const data = report([event("turn.started", 0, { candidates: [candidate] }), event("monitor.paused", 5 * minute, { source: "desktop" }), event("turn.completed", 60 * minute)]);
  assert.equal(data.totalMs, 5 * minute);
});

test("conflicting candidates stay unresolved, with manually assignable splits", () => {
  const intervals = reconstruct([event("turn.started", 0, { candidates: [candidate, { source: "prompt", key: "APP-456" }] }), event("turn.completed", hour)]).intervals;
  const original = intervals[0]!;
  assert.equal(applyCorrections(intervals, [], new Map())[0]?.confidence, "conflict");
  const edits = new Map([[original.id, [{ issue: "APP-123", start, end: start + 15 * minute }, { issue: "APP-456", start: start + 15 * minute, end: start + hour }]]]);
  const resolved = applyCorrections(intervals, [], edits);
  assert.equal(resolved.length, 2);
  assert.equal(resolved[0]?.issue, "APP-123");
  assert.equal(resolved[1]?.issue, "APP-456");
  assert.equal(computeReport(resolved, { start, end: start + hour }, defaults.policy).totalMs, hour);
});

test("an explicit issue wins over a stale branch and carries across turns in the same workspace only", () => {
  const branch: Candidate = { source: "branch", key: "APP-53" };
  const prompt: Candidate = { source: "prompt", key: "APP-54" };
  const workspace = { repository: "/workspace/example-project/.git", worktree: "/workspace/example-project", branch: "feature/APP-53" };
  const turn = (offset: number, candidates: Candidate[], options: Partial<ActivityEvent> = {}) => [
    event("turn.started", offset * minute, { ...workspace, ...options, candidates }),
    event("turn.completed", (offset + 1) * minute, { ...workspace, ...options, candidates: candidates.filter((item) => item.source === "branch") }),
  ];
  const data = report([
    ...turn(0, [branch, prompt]),
    ...turn(2, [branch]),
    ...turn(4, [branch], { session: "other-chat" }),
    ...turn(6, [branch, { source: "prompt", key: "APP-55" }]),
    ...turn(8, [branch]),
    ...turn(10, [branch, { source: "prompt", key: "APP-56" }, { source: "prompt", key: "APP-57" }]),
    ...turn(12, [branch]),
    ...turn(14, [branch, prompt]),
    ...turn(16, [{ source: "branch", key: "APP-58" }], { branch: "feature/APP-58" }),
  ]);
  assert.deepEqual(data.intervals.slice(0, 8).map((item) => [item.issue, item.confidence]), [
    ["APP-54", "high"], ["APP-54", "medium"], ["APP-53", "high"], ["APP-55", "high"], ["APP-55", "medium"],
    [undefined, "conflict"], ["APP-53", "high"], ["APP-54", "high"],
  ]);
  assert.equal(data.intervals[8]?.candidates.some((item) => item.source === "session"), false);
  assert.equal(data.intervals[8]?.issue, "APP-58");
  assert.ok(data.intervals[1]?.candidates.some((item) => item.key === "APP-54" && item.source === "session"));
  assert.equal(data.elapsedMs, 9 * minute);
});

test("legacy replay previews and applies only selected historical sessions without changing corrections or approvals", () => {
  const temp = temporary();
  const location = paths(temp.directory);
  const time = { start, end: start + hour };
  const branch: Candidate = { source: "branch", key: "APP-53" };
  const prompt: Candidate = { source: "prompt", key: "APP-54" };
  const workspace = { repository: "/workspace/example-project/.git", worktree: "/workspace/example-project", branch: "feature/APP-53" };
  let store = new Store(location.database);
  try {
    for (const [session, offset] of [["target-chat", 0], ["other-chat", 10]] as const) {
      store.ingest(event("turn.started", offset * minute, { ...workspace, session, candidates: [branch, prompt] }));
      store.ingest(event("turn.completed", (offset + 1) * minute, { ...workspace, session, candidates: [branch] }));
      store.ingest(event("turn.started", (offset + 2) * minute, { ...workspace, session, candidates: [branch] }));
      store.ingest(event("turn.completed", (offset + 4) * minute, { ...workspace, session, candidates: [branch] }));
    }
    const manuallyAssigned = event("turn.started", 5 * minute, { ...workspace, session: "target-chat", candidates: [branch] });
    store.ingest(manuallyAssigned);
    store.ingest(event("turn.completed", 6 * minute, { ...workspace, session: "target-chat", candidates: [branch] }));
    store.correct(`${manuallyAssigned.id}:ai`, [{ issue: "APP-99", project: "APP" }]);
    store.close();
    const old = new DatabaseSync(location.database);
    old.exec("DROP TABLE attribution_replay; PRAGMA user_version=5");
    old.close();
    store = new Store(location.database);
    const service = new Service(store, location);
    const before = service.handle({ action: "report", data: time }) as ReturnType<typeof report>;
    assert.deepEqual(before.intervals.map((item) => item.issue), [undefined, "APP-53", "APP-99", undefined, "APP-53"]);
    const approved = service.handle({ action: "approve", data: time });
    const args = { range: time, agent: "claude", session: "target-chat" };
    const preview = service.handle({ action: "replay.preview", data: args }) as import("../src/daemon/service.js").ReplayResult;
    assert.equal(preview.dryRun, true);
    assert.equal(preview.eligible, 3);
    assert.equal(preview.changes.length, 2);
    assert.equal(preview.after.rows.find((row) => row.issue === "APP-54")?.total, 3 * minute);
    assert.equal(store.attributionState().replayed.size, 0);
    assert.deepEqual(service.handle({ action: "report", data: time }), before);
    const applied = service.handle({ action: "replay.apply", data: args }) as import("../src/daemon/service.js").ReplayResult;
    assert.equal(applied.applied, 3);
    const after = service.handle({ action: "report", data: time }) as ReturnType<typeof report>;
    assert.deepEqual(after.intervals.map((item) => item.issue), ["APP-54", "APP-54", "APP-99", undefined, "APP-53"]);
    assert.deepEqual(store.corrections().get(`${manuallyAssigned.id}:ai`), [{ issue: "APP-99", project: "APP" }]);
    assert.equal(after.elapsedMs, before.elapsedMs);
    assert.deepEqual((service.handle({ action: "approved", data: time }) as { id: number; report: unknown }).report, JSON.parse(JSON.stringify((approved as { report: unknown }).report)));
    assert.equal((service.handle({ action: "replay.apply", data: args }) as import("../src/daemon/service.js").ReplayResult).applied, 0);
    store.ingest(event("turn.started", 20 * minute, { ...workspace, session: "fresh-chat", candidates: [branch, prompt] }));
    store.ingest(event("turn.completed", 21 * minute, { ...workspace, session: "fresh-chat", candidates: [branch] }));
    assert.equal((service.handle({ action: "report", data: time }) as ReturnType<typeof report>).intervals.at(-1)?.issue, "APP-54");
  } finally { store.close(); temp.cleanup(); }
});

test("switching from a stale branch to the inherited issue during a turn confirms the same work", () => {
  const workspace = { repository: "/workspace/example-project/.git", worktree: "/workspace/example-project", branch: "feature/APP-53" };
  const branch: Candidate = { key: "APP-53", source: "branch" };
  const prompt: Candidate = { key: "APP-54", source: "prompt" };
  const newBranch = { ...workspace, branch: "feature/APP-54", candidates: [{ key: "APP-54", source: "branch" as const }] };
  const data = report([
    event("turn.started", 0, { ...workspace, candidates: [branch, prompt] }), event("turn.completed", minute, { ...workspace, candidates: [branch] }),
    event("session.ended", minute + 100, { ...workspace, candidates: [branch] }), event("session.started", minute + 200, { ...workspace, startReason: "resume", candidates: [branch] }),
    event("turn.started", 2 * minute, { ...workspace, candidates: [branch] }), event("tool.completed", 3 * minute, newBranch), event("turn.completed", 4 * minute, newBranch),
  ]);
  assert.deepEqual(data.intervals.map((item) => item.issue), ["APP-54", "APP-54"]);
  assert.equal(data.totalMs, 3 * minute);
  assert.equal(data.intervals[1]?.confidence, "medium");
});

test("project mapping preserves project-only activity", () => {
  const intervals = reconstruct([event("turn.started", 0, { repository: "/repo/.git" }), event("turn.completed", hour)]).intervals;
  const resolved = applyCorrections(intervals, [{ repository: "/repo/.git", project: "APP", organization: "client" }], new Map());
  assert.equal(resolved[0]?.project, "APP");
  assert.equal(resolved[0]?.issue, undefined);
  assert.equal(resolved[0]?.organization, "client");
});

test("desktop samples coalesce and do not bridge an idle gap", () => {
  const samples = [event("human.active", 0, { source: "desktop", app: "Terminal" }), event("human.active", 15000, { source: "desktop", app: "Terminal" }), event("human.idle", 30000, { source: "desktop" }), event("human.active", hour, { source: "desktop", app: "Terminal" }), event("human.active", hour + 15000, { source: "desktop", app: "Terminal" })];
  const reconstructed = reconstruct(samples);
  assert.equal(reconstructed.intervals.length, 2);
  assert.equal(reconstructed.intervals.reduce((sum, item) => sum + item.end - item.start, 0), 45000);
});

test("report clips intervals at a local calendar boundary", () => {
  const day = period("today", "2026-12-20");
  const data = computeReport(applyCorrections(reconstruct([event("turn.started", 0, { at: day.start - hour, candidates: [candidate] }), event("turn.completed", 0, { at: day.start + hour })]).intervals, [], new Map()), day, defaults.policy);
  assert.equal(data.totalMs, hour);
  assert.throws(() => period("today", "2026-02-31"));
});

test("normalization only retains sanitized prompt references", () => {
  const secret = "private-source-secret";
  const input = { hook_event_name: "UserPromptSubmit", session_id: "s", turn_id: "t", prompt: `Implement APP-123 with ${secret}`, tool_input: { command: secret }, transcript_path: secret };
  const normalized = normalizeHook("codex", input, defaults, start);
  assert.equal(normalized?.candidates[0]?.key, "APP-123");
  assert.equal(normalized?.type, "turn.started");
  assert.ok(!JSON.stringify(normalized).includes(secret));
  assert.ok(!JSON.stringify(validateEvent({ ...normalized, prompt: secret })).includes(secret));
  assert.equal(normalizeHook("codex", input, { ...defaults, paused: true }), undefined);
});

test("path exclusions cover the root and complete directory boundaries", () => {
  assert.equal(isExcluded({ ...defaults, excludedPaths: ["/"] }, "/workspace/project"), true);
  const config = { ...defaults, excludedPaths: ["/workspace/private/"] };
  assert.equal(isExcluded(config, "/workspace/private/src"), true);
  assert.equal(isExcluded(config, "/workspace/private"), true);
  assert.equal(isExcluded(config, "/workspace/private-other"), false);
  assert.equal(isExcluded(config, "/workspace/private/../public"), false);
});

test("Git context and path exclusions recognize symbolic directory aliases", () => {
  const { directory, cleanup } = temporary();
  try {
    const repository = join(realpathSync(directory), "repository ");
    mkdirSync(join(repository, "private"), { recursive: true });
    mkdirSync(join(repository, "private-other"));
    mkdirSync(join(repository, "..component"));
    execFileSync("git", ["init", "--quiet", repository]);
    const alias = join(directory, "alias");
    symlinkSync(repository, alias, "dir");
    const privateFolder = join(repository, "private");
    const privateAlias = join(alias, "private");
    const config = { ...defaults, excludedPaths: [privateFolder] };
    assert.equal(isExcluded(config, privateAlias), true);
    assert.equal(isExcluded({ ...defaults, excludedPaths: [privateAlias] }, privateFolder), true);
    assert.equal(isExcluded(config, join(alias, "private-other")), false);
    assert.equal(gitContext(privateAlias).directory, "private");
    assert.equal(gitContext(join(alias, "..component")).directory, "..component");
    const hook = { hook_event_name: "UserPromptSubmit", session_id: "symbolic-path", prompt: "APP-123" };
    assert.equal(normalizeHook("codex", { ...hook, cwd: privateAlias }, config, start), undefined);
    assert.equal(normalizeHook("claude", { ...hook, cwd: privateFolder }, { ...defaults, excludedPaths: [privateAlias] }, start), undefined);
    const permitted = normalizeHook("codex", { ...hook, cwd: join(alias, "private-other") }, config, start);
    assert.equal(permitted?.directory, "private-other");
    assert.equal(permitted?.repository, join(repository, ".git"));
    assert.equal(permitted?.worktree, repository);
  } finally { cleanup(); }
});

test("SQLite ingestion is idempotent and persists a revision", () => {
  const temp = temporary();
  try {
    const location = paths(temp.directory);
    let store = new Store(location.database);
    const first = event("turn.started", 0, { candidates: [candidate] });
    assert.equal(store.ingest(first), true);
    assert.equal(store.ingest(first), false);
    assert.throws(() => store.ingest({ ...first, at: first.at + 1 }), /reused/);
    store.ingest(event("turn.completed", hour));
    let service = new Service(store, location);
    const time = { start, end: start + 8 * hour };
    service.handle({ action: "approve", data: time });
    store.close();
    store = new Store(location.database);
    assert.equal(store.events().length, 2);
    const approval = store.approval(time) as { report: { totalMs: number } };
    assert.equal(approval.report.totalMs, hour);
    assert.equal((service = new Service(store, location)).handle({ action: "prune" }) instanceof Object, true);
    store.close();
  } finally { temp.cleanup(); }
});

test("hook installation is repeatable and preserves existing hooks and settings", () => {
  const temp = temporary();
  try {
    const location = paths(temp.directory);
    const settings = join(temp.directory, "agent.json");
    const existing = { extra: true, hooks: { Stop: [{ matcher: "custom", hooks: [{ type: "command", command: "my-hook" }] }] } };
    writeFileSync(settings, JSON.stringify(existing));
    installHooks("claude", location, "/tmp/wagliu path/cli.js", false, settings);
    const first = readFileSync(settings, "utf8");
    installHooks("claude", location, "/tmp/wagliu path/cli.js", false, settings);
    assert.equal(readFileSync(settings, "utf8"), first);
    installHooks("claude", location, "/tmp/wagliu path/cli.js", true, settings);
    assert.deepEqual(JSON.parse(readFileSync(settings, "utf8")), existing);
  } finally { temp.cleanup(); }
});

test("queue survives unavailable daemon and deduplicates replay", async () => {
  const temp = temporary();
  try {
    const location = paths(temp.directory);
    const data = event("turn.started", 0);
    await deliver(location, data);
    const store = new Store(location.database);
    assert.equal(drain(location, store), 1);
    await deliver(location, data);
    assert.equal(drain(location, store), 1);
    assert.equal(store.events().length, 1);
    store.close();
  } finally { temp.cleanup(); }
});

test("Git context distinguishes worktrees and shares repository identity", () => {
  const temp = temporary();
  try {
    const repo = join(temp.directory, "repo");
    mkdirSync(repo);
    const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { stdio: "ignore" });
    git("init", "-b", "main");
    git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-m", "initial");
    const checkout = join(temp.directory, "checkout");
    git("worktree", "add", "-b", "feature/APP-123", checkout);
    const primary = gitContext(repo);
    const secondary = gitContext(checkout);
    assert.equal(primary.repository, secondary.repository);
    assert.notEqual(primary.worktree, secondary.worktree);
    assert.equal(secondary.candidates[0]?.key, "APP-123");
  } finally { temp.cleanup(); }
});

test("duplicate start for a native turn preserves original start and subagents inherit issue context", () => {
  const data = report([
    event("turn.started", 0, { source: "codex", turn: "t1", candidates: [candidate] }),
    event("turn.started", minute, { source: "codex", turn: "t1", candidates: [candidate] }),
    event("agent.started", 2 * minute, { source: "codex", turn: "t1", agent: "child" }),
    event("agent.completed", 5 * minute, { source: "codex", turn: "t1", agent: "child" }),
    event("turn.completed", 10 * minute, { source: "codex", turn: "t1" }),
  ]);
  assert.equal(data.totalMs, 13 * minute);
  assert.equal(data.rows[0]?.subagent, 3 * minute);
});

test("session closure without Stop does not extrapolate inactive hours", () => {
  const data = report([event("turn.started", 0, { candidates: [candidate] }), event("tool.completed", 5 * minute), event("session.ended", 6 * hour)]);
  assert.equal(data.totalMs, 5 * minute);
  assert.equal(data.intervals[0]?.quality, "estimated");
});

test("range queries retain pause boundaries and exclude unrelated historical streams", () => {
  const store = new Store(":memory:");
  try {
    store.ingest(event("turn.started", 0, { candidates: [candidate] }));
    store.ingest(event("monitor.paused", minute, { source: "desktop", session: "control" }));
    store.ingest(event("turn.completed", hour));
    store.ingest(event("turn.started", 0, { session: "unrelated" }));
    store.ingest(event("turn.completed", minute, { session: "unrelated" }));
    const ranged = store.events({ start: start + 30 * minute, end: start + 2 * hour });
    assert.equal(ranged.length, 3);
    const data = computeReport(applyCorrections(reconstruct(ranged).intervals, [], new Map()), { start: start + 30 * minute, end: start + 2 * hour }, defaults.policy);
    assert.equal(data.totalMs, 0);
  } finally { store.close(); }
});

test("finite retention removes completed old sessions while keeping approved snapshots", () => {
  const store = new Store(":memory:");
  try {
    store.ingest(event("turn.started", 0, { candidates: [candidate], session: "old" }));
    store.ingest(event("turn.completed", minute, { session: "old" }));
    store.ingest(event("turn.started", 0, { session: "crossing" }));
    store.ingest(event("turn.completed", 3 * hour, { session: "crossing" }));
    store.approve({ start, end: start + minute }, { duration: minute });
    assert.equal(store.prune(start + hour), 2);
    assert.deepEqual(store.events().map((item) => item.session), ["crossing", "crossing"]);
    assert.ok(store.approval({ start, end: start + minute }));
    assert.equal(store.events({ start, end: start + hour }).length, 2);
  } finally { store.close(); }
});

test("monorepo rules select the most specific directory and persist multiple mappings", () => {
  const store = new Store(":memory:");
  try {
    store.setRule({ repository: "/repo/.git", project: "APP" });
    store.setRule({ repository: "/repo/.git", pathPrefix: "packages/api", project: "API" });
    store.setRule({ repository: "/repo/.git", pathPrefix: "packages/web", project: "WEB" });
    const intervals = reconstruct([event("turn.started", 0, { repository: "/repo/.git", directory: "packages/api/src" }), event("turn.completed", hour)]).intervals;
    assert.equal(applyCorrections(intervals, store.rules(), new Map())[0]?.project, "API");
    assert.equal(store.rules().length, 3);
  } finally { store.close(); }
});

test("manual duration edits can move an interval to a different reporting period; ignored intervals stay visible", () => {
  const temp = temporary();
  try {
    const location = paths(temp.directory);
    const store = new Store(location.database);
    const service = new Service(store, location);
    const first = event("turn.started", 0, { candidates: [candidate] });
    store.ingest(first);
    store.ingest(event("turn.completed", hour));
    const id = `${first.id}:ai`;
    service.handle({ action: "edit", data: { id, start: start + 25 * hour, end: start + 26 * hour } });
    const corrected = service.handle({ action: "report", data: { start: start + 24 * hour, end: start + 48 * hour } }) as { totalMs: number };
    assert.equal(corrected.totalMs, hour);
    service.handle({ action: "ignore", data: { id } });
    const ignored = service.handle({ action: "report", data: { start: start + 24 * hour, end: start + 48 * hour } }) as { totalMs: number; intervals: unknown[] };
    assert.equal(ignored.totalMs, 0);
    assert.equal(ignored.intervals.length, 1);
    service.handle({ action: "restore", data: { id } });
    assert.equal((service.handle({ action: "report", data: { start: start + 24 * hour, end: start + 48 * hour } }) as { totalMs: number }).totalMs, hour);
    assert.equal((service.handle({ action: "report", data: { start, end: start + hour } }) as { totalMs: number }).totalMs, 0);
    service.handle({ action: "split", data: { id, at: start + 25 * hour + 30 * minute, first: { issue: "APP-123" }, second: { issue: "APP-456" } } });
    const splitRange = { start: start + 24 * hour, end: start + 48 * hour };
    const split = service.handle({ action: "report", data: splitRange }) as ReturnType<typeof report>;
    assert.deepEqual(split.intervals.map((item) => [item.issue, item.end - item.start]), [["APP-123", 30 * minute], ["APP-456", 30 * minute]]);
    service.handle({ action: "assign", data: { id: split.intervals[1]!.id, assignment: { issue: "APP-789" } } });
    const reassigned = service.handle({ action: "report", data: splitRange }) as ReturnType<typeof report>;
    assert.deepEqual(reassigned.intervals.map((item) => item.issue), ["APP-123", "APP-789"]);
    assert.equal(reassigned.totalMs, hour);
    service.handle({ action: "edit", data: { id, end: start + 25 * hour + 45 * minute } });
    const shortened = service.handle({ action: "report", data: splitRange }) as ReturnType<typeof report>;
    assert.deepEqual(shortened.intervals.map((item) => [item.issue, item.end - item.start]), [["APP-123", 30 * minute], ["APP-789", 15 * minute]]);
    assert.equal(shortened.totalMs, 45 * minute);
    service.handle({ action: "restore", data: { id } });
    assert.equal((service.handle({ action: "report", data: { start, end: start + hour } }) as { totalMs: number }).totalMs, hour);
    const backup = join(temp.directory, "backup.sqlite");
    atomicJson(join(location.queue, `${randomUUID()}.json`), event("session.started", 0, { session: "queued-for-backup" }));
    service.handle({ action: "backup", data: { destination: backup } });
    const copied = new Store(backup);
    assert.equal(copied.events().length, 3);
    assert.ok(copied.events().some((item) => item.session === "queued-for-backup"));
    copied.close();
    service.handle({ action: "purge", data: { all: true } });
    assert.equal(store.events().length, 0);
    store.close();
  } finally { temp.cleanup(); }
});

test("corrections preserve manual assignments and affect only the targeted segment", () => {
  const temp = temporary();
  const store = new Store(paths(temp.directory).database);
  try {
    const service = new Service(store, paths(temp.directory));
    const time = { start, end: start + hour };
    const manual = service.handle({ action: "add", data: { ...time, assignment: { issue: "APP-123", organization: "customer" } } }) as { id: string };
    const id = manual.id;
    const read = () => service.handle({ action: "report", data: time }) as ReturnType<typeof report>;
    service.handle({ action: "ignore", data: { id } });
    assert.equal(read().totalMs, 0);
    assert.equal(read().intervals[0]?.issue, "APP-123");
    service.handle({ action: "restore", data: { id } });
    assert.equal(read().totalMs, hour);
    assert.equal(read().intervals[0]?.organization, "customer");

    // Restore data ignored by the older release, including a previous explicit assignment.
    store.correct(id, [{ issue: "APP-456", project: "APP", organization: "customer" }]);
    store.correct(id, [{ mode: "ignore" }]);
    service.handle({ action: "restore", data: { id } });
    assert.equal(read().intervals[0]?.issue, "APP-456");
    service.handle({ action: "split", data: { id, at: start + 30 * minute, first: { issue: "APP-123", organization: "customer" }, second: { issue: "APP-456", organization: "customer" } } });
    const first = read().intervals[0]!.id;
    const second = read().intervals[1]!.id;
    service.handle({ action: "assign", data: { id: second, assignment: { issue: "APP-789" } } });
    assert.deepEqual(read().intervals.map((item) => [item.issue, item.organization]), [["APP-123", "customer"], ["APP-789", "customer"]]);
    service.handle({ action: "ignore", data: { id: first } });
    assert.equal(read().totalMs, 30 * minute);
    assert.equal(read().intervals[1]?.issue, "APP-789");
    service.handle({ action: "restore", data: { id: first } });
    assert.equal(read().totalMs, hour);
    assert.equal(read().intervals[0]?.issue, "APP-123");
    assert.throws(() => service.handle({ action: "edit", data: { id: first, end: start + 40 * minute } }), /overlaps another segment/);
    service.handle({ action: "split", data: { id: second, at: start + 45 * minute, first: { issue: "APP-789" }, second: { issue: "APP-999" } } });
    assert.deepEqual(read().intervals.map((item) => [item.issue, item.end - item.start]), [["APP-123", 30 * minute], ["APP-789", 15 * minute], ["APP-999", 15 * minute]]);
    service.handle({ action: "ignore", data: { id } });
    assert.equal(read().totalMs, 0);
    service.handle({ action: "restore", data: { id } });
    assert.equal(read().totalMs, hour);
    assert.equal(read().intervals.length, 3);
  } finally { store.close(); temp.cleanup(); }
});

test("saved splits are clipped when replay shortens the original interval", () => {
  const original = reconstruct([event("turn.started", 0, { candidates: [candidate] }), event("turn.completed", 20 * minute)]).intervals[0]!;
  const edits = new Map([[original.id, [
    { issue: "APP-123", start, end: start + 30 * minute },
    { issue: "APP-456", start: start + 30 * minute, end: start + hour },
  ]]]);
  const outcome = computeReport(applyCorrections([original], [], edits), { start, end: start + hour }, defaults.policy);
  assert.equal(outcome.totalMs, 20 * minute);
  assert.equal(outcome.elapsedMs, 20 * minute);
  assert.equal(outcome.intervals.length, 1);
});

test("desktop collector derives issue and repository without persisting the title", async () => {
  const { DesktopCollector, matchWorkspace } = await import("../src/collectors/desktop.js");
  const known = [{ repository: "/workspace/project/.git", worktree: "/workspace/project" }];
  assert.equal(matchWorkspace("editor – project", known)?.repository, known[0]?.repository);
  assert.equal(matchWorkspace("editor – project-other", known), undefined);
  const collector = new DesktopCollector(async () => ({ idleSeconds: 0, app: "Editor", title: "APP-123 project PRIVATE-TITLE", provider: "fixture" }));
  const samples: ActivityEvent[] = [];
  await collector.sample(defaults, (item) => samples.push(item), known);
  assert.equal(samples[0]?.repository, known[0]?.repository);
  assert.equal(samples[0]?.candidates[0]?.key, "APP-123");
  assert.ok(!JSON.stringify(samples).includes("PRIVATE-TITLE"));
  await collector.sample({ ...defaults, excludedApps: ["Editor"] }, (item) => samples.push(item), known);
  assert.equal(samples[1]?.type, "human.idle");
  const linked = [{ repository: "/workspace/private-project/.git", worktree: "/worktrees/project" }];
  await collector.sample(defaults, (item) => samples.push(item), linked);
  assert.equal(samples[2]?.repository, linked[0]?.repository);
  await collector.sample({ ...defaults, excludedPaths: ["/workspace/private-project"] }, (item) => samples.push(item), linked);
  assert.equal(samples[3]?.type, "human.idle");
  assert.deepEqual(samples[3]?.candidates, []);
  assert.equal(samples[3]?.repository, undefined);
  collector.close();
});

test("version 3 stores migrate to session assignments, retaining history and explicit corrections", () => {
  const temp = temporary();
  try {
    const location = paths(temp.directory);
    let store = new Store(location.database);
    const first = event("turn.started", 0, { candidates: [candidate] });
    store.ingest(first);
    store.ingest(event("turn.completed", hour));
    const time = { start, end: start + 8 * hour };
    store.approve(time, { preserved: true });
    store.close();
    // Emulate an existing 0.1.0 schema using the pre-session-assignment tables.
    const db = new DatabaseSync(location.database);
    db.exec("DROP TABLE session_assignments; DROP TABLE session_assignment_history; PRAGMA user_version=3");
    db.close();
    store = new Store(location.database);
    const service = new Service(store, location);
    service.handle({ action: "session.assign", data: { source: "claude", sessionId: "session", assignment: { issue: "APP-456" } } });
    service.handle({ action: "assign", data: { id: `${first.id}:ai`, assignment: { issue: "APP-789" } } });
    store.ingest(event("turn.started", 2 * hour, { candidates: [candidate] }));
    store.ingest(event("turn.completed", 3 * hour));
    const resolved = service.handle({ action: "report", data: time }) as { rows: { issue: string }[] };
    assert.deepEqual(resolved.rows.map((row) => row.issue), ["APP-456", "APP-789"]);
    assert.ok(store.approval(time));
    store.close();
    store = new Store(location.database);
    assert.equal(store.sessionAssignments().get("claude:session")?.issue, "APP-456");
    store.close();
  } finally { temp.cleanup(); }
});

test("startup configuration escapes paths for systemd and LaunchAgent without filesystem changes", async () => {
  const { renderStartup } = await import("../src/cli/startup.js");
  const temp = temporary();
  try {
    const location = paths(join(temp.directory, "tracking $user %name & data"));
    const systemd = renderStartup(location, "/tmp/cli $cmd %path.js", "linux");
    assert.match(systemd, /WAGLIU_HOME=.*\$user %%name/);
    assert.match(systemd, /cli \$\$cmd %%path\.js/);
    const plist = renderStartup(location, "/tmp/cli & <data>.js", "darwin");
    assert.match(plist, /cli &amp; &lt;data&gt;\.js/);
    assert.throws(() => renderStartup(location, "/tmp/invalid\npath", "linux"));
  } finally { temp.cleanup(); }
});
