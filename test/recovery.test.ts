import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync, readdirSync, existsSync, utimesSync as setFileTime } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { DatabaseSync } from "node:sqlite";
import { paths, atomicJson } from "../src/core/config.js";
import { defaults } from "../src/core/config.js";
import { period, applyCorrections, computeReport } from "../src/core/report.js";
import { reconstruct } from "../src/core/intervals.js";
import type { ActivityEvent, EventType } from "../src/core/types.js";
import { Store } from "../src/storage/store.js";
import { Coordination, OwnerBusyError } from "../src/daemon/coordination.js";
import type { RecoveryStatus } from "../src/daemon/coordination.js";
import { processState } from "../src/daemon/processes.js";
import { deliver, drain } from "../src/daemon/queue.js";
import { request } from "../src/daemon/ipc.js";
import { Service } from "../src/daemon/service.js";

const cli = fileURLToPath(new URL("../src/cli/main.js", import.meta.url));
const base = Date.UTC(2026, 11, 20, 9);
const minute = 60000;
function signal(type: EventType, at: number, overrides: Partial<ActivityEvent> = {}): ActivityEvent {
  return { id: randomUUID(), version: 1, source: "codex", session: "recovery-session", turn: "turn-a", type, at, candidates: [], ...overrides };
}
async function until<T>(read: () => T | undefined | Promise<T | undefined>, timeout = 12000): Promise<T> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = await read();
    if (result !== undefined) return result;
    await delay(100);
  }
  throw new Error("Timed out waiting for automatic recovery");
}

test("coordination locks serialize writers and recover stale ownership with PID reuse protection", () => {
  const root = mkdtempSync(join(tmpdir(), "wagliu-lock-"));
  try {
    const location = paths(root);
    const first = new Coordination(location);
    const second = new Coordination(location);
    try {
      const owner = first.acquire("writer", 0);
      assert.throws(() => second.acquire("writer", 0), OwnerBusyError);
      second.release({ ...owner, token: "wrong-token" });
      assert.equal(first.owner("writer")?.token, owner.token);
      first.release(owner);
      assert.ok(!existsSync(location.pid));
      if (processState(process.pid).identity) {
        const database = new DatabaseSync(location.control);
        database.prepare("INSERT INTO owners(role,pid,identity,generation,token) VALUES('writer',?,?,0,'stale')").run(process.pid, "previous-process-identity");
        database.close();
        const reclaimed = second.acquire("writer", 0);
        assert.notEqual(reclaimed.token, "stale");
        second.release(reclaimed);
      }
      const running = first.setDesired(true);
      assert.equal(second.setDesired(true).generation, running.generation);
      const stopped = second.setDesired(false, running.generation);
      assert.equal(stopped.desired, false);
      assert.notEqual(stopped.generation, running.generation);
      assert.equal(first.setDesired(true, running.generation).desired, false);
    } finally { first.close(); second.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("confirmed reboot closes prior open execution at last evidence and replays late events without extending downtime", () => {
  const store = new Store(":memory:");
  try {
    store.recordBoot({ id: "boot-a", at: base - 3600000 });
    const first = signal("turn.started", base, { candidates: [{ source: "prompt", key: "APP-123" }] });
    store.ingest(first);
    store.ingest(signal("tool.completed", base + minute));
    store.recordBoot({ id: "boot-b", at: base + 15 * minute });
    store.recordBoot({ id: "boot-b", at: base + 15 * minute });
    store.ingest(signal("turn.started", base + 20 * minute, { turn: "turn-b", candidates: [{ source: "prompt", key: "APP-123" }] }));
    store.ingest(signal("turn.completed", base + 25 * minute, { turn: "turn-b" }));
    const time = { start: base, end: base + 60 * minute };
    const outcome = computeReport(applyCorrections(reconstruct(store.events(time)).intervals, [], new Map()), time, defaults.policy);
    assert.equal(outcome.totalMs, 6 * minute);
    assert.equal(outcome.intervals[0]?.quality, "estimated");
    assert.equal(store.events().filter((event) => event.type === "system.rebooted").length, 1);
    assert.equal(reconstruct(store.events()).active.length, 0);
    // An event queued before reboot can arrive afterwards and replace the conservative estimate.
    store.ingest(signal("turn.completed", base + 4 * minute));
    const repaired = computeReport(applyCorrections(reconstruct(store.events(time)).intervals, [], new Map()), time, defaults.policy);
    assert.equal(repaired.totalMs, 9 * minute);
    assert.equal(repaired.intervals[0]?.quality, "observed");
  } finally { store.close(); }
});

test("desktop collector restart never bridges unobserved downtime", () => {
  const events = [signal("human.active", base, { source: "desktop", session: "worker-a:2026-12-20" }), signal("human.active", base + 15000, { source: "desktop", session: "worker-a:2026-12-20" }), signal("human.active", base + 26000, { source: "desktop", session: "worker-b:2026-12-20" }), signal("human.active", base + 41000, { source: "desktop", session: "worker-b:2026-12-20" })];
  const outcome = reconstruct(events).intervals;
  assert.equal(outcome.length, 2);
  assert.equal(outcome[0]?.end, base + 15000);
  assert.equal(outcome[1]?.start, base + 26000);
  assert.equal(outcome.reduce((sum, item) => sum + item.end - item.start, 0), 30000);
});

test("worker SIGKILL automatically restarts, recovers queued and stranded events and preserves approvals", { timeout: 30000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), "wagliu-crash-"));
  const location = paths(home);
  writeFileSync(location.config, JSON.stringify({ monitorHuman: false }), { mode: 0o600 });
  const env = { ...process.env, WAGLIU_HOME: home };
  const run = (args: string[], input?: string) => execFileSync(process.execPath, [cli, ...args], { encoding: "utf8", env, input, timeout: 15000 });
  const state = (): RecoveryStatus | undefined => {
    try { return JSON.parse(run(["status"])).recovery as RecoveryStatus; } catch { return undefined; }
  };
  try {
    run(["daemon", "start"]);
    const initial = state()!;
    assert.ok(initial.workerPid && initial.supervisorPid && initial.desired);
    const time = period("today");
    const at = time.start + 9 * 3600000;
    const first = signal("turn.started", at, { candidates: [{ source: "prompt", key: "APP-123" }] });
    await request(location.socket, { action: "ingest", data: first });
    await request(location.socket, { action: "ingest", data: signal("tool.completed", at + minute) });
    // A replay of an already committed event must remain harmless.
    atomicJson(join(location.queue, `${randomUUID()}.json`), first);
    await request(location.socket, { action: "session.assign", data: { source: "codex", sessionId: first.session, assignment: { issue: "APP-456" } } });
    await request(location.socket, { action: "approve", data: time });
    process.kill(initial.workerPid!, "SIGKILL");
    // A complete, fsynced-format event left by a dead writer before its rename.
    const orphan = join(location.queue, `${randomUUID()}.json.${initial.workerPid}.${randomUUID()}.tmp`);
    writeFileSync(orphan, JSON.stringify(signal("turn.completed", at + 10 * minute)), { mode: 0o600 });
    const broken = join(location.queue, `${randomUUID()}.json.${initial.workerPid}.${randomUUID()}.tmp`);
    writeFileSync(broken, "{partial", { mode: 0o600 });
    await deliver(location, signal("turn.started", at + 20 * minute, { session: "queued-session", candidates: [{ key: "APP-789", source: "prompt" }] }));
    await deliver(location, signal("turn.completed", at + 22 * minute, { session: "queued-session" }));
    const restarted = await until(() => {
      const next = state();
      return next?.workerPid && next.workerPid !== initial.workerPid ? next : undefined;
    });
    assert.equal(restarted.supervisorPid, initial.supervisorPid);
    assert.ok(restarted.restartCount >= 1);
    const report = JSON.parse(run(["today", "--json"]));
    assert.equal(report.rows.find((row: { issue: string }) => row.issue === "APP-456").total, 10 * minute);
    assert.equal(report.rows.find((row: { issue: string }) => row.issue === "APP-789").total, 2 * minute);
    assert.equal(report.totalMs, 12 * minute);
    const approval = JSON.parse(run(["today", "--approved", "--json"]));
    assert.equal(approval.totalMs, minute);
    assert.ok(!existsSync(orphan));
    assert.ok(readdirSync(location.queue).some((name) => name.endsWith(".invalid")));
    // Killing the supervisor alone is also recoverable by the worker's health cycle.
    process.kill(restarted.supervisorPid!, "SIGKILL");
    const replaced = await until(() => {
      const next = state();
      return next?.supervisorPid && next.supervisorPid !== restarted.supervisorPid && next.workerPid === restarted.workerPid ? next : undefined;
    });
    assert.equal(replaced.workerPid, restarted.workerPid);
    // If both processes disappear, the next hook can recover them from persisted intent.
    process.kill(replaced.supervisorPid!, "SIGKILL");
    process.kill(replaced.workerPid!, "SIGKILL");
    await until(() => !processState(replaced.workerPid!).alive && !processState(replaced.supervisorPid!).alive ? true : undefined);
    run(["hook", "codex"], JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "hook-recovery", turn_id: "t1", prompt: "APP-999" }));
    const recovered = await until(() => {
      const next = state();
      return next?.workerPid && next.workerPid !== replaced.workerPid ? next : undefined;
    });
    assert.ok(recovered.supervisorPid);
    run(["daemon", "stop"]);
    assert.equal(state()?.desired, false);
    run(["hook", "codex"], JSON.stringify({ hook_event_name: "Stop", session_id: "hook-recovery", turn_id: "t1" }));
    await delay(700);
    assert.equal(state()?.supervisorPid, null);
    assert.equal(state()?.workerPid, null);
    assert.ok(readdirSync(location.queue).some((name) => name.endsWith(".json")));
  } finally { try { run(["daemon", "stop"]); } finally { rmSync(home, { recursive: true, force: true }); } }
});

test("concurrent start requests create one supervisor and one worker, then an explicit stop persists", { timeout: 20000 }, async () => {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const execute = promisify(execFile);
  const home = mkdtempSync(join(tmpdir(), "wagliu-race-"));
  const location = paths(home);
  writeFileSync(location.config, JSON.stringify({ monitorHuman: false }), { mode: 0o600 });
  const env = { ...process.env, WAGLIU_HOME: home };
  const run = (args: string[]) => execFileSync(process.execPath, [cli, ...args], { encoding: "utf8", env, timeout: 15000 });
  try {
    await Promise.all(Array.from({ length: 5 }, () => execute(process.execPath, [cli, "daemon", "start"], { env, timeout: 15000 })));
    const status = JSON.parse(run(["status"])).recovery as RecoveryStatus;
    assert.ok(status.desired && status.workerPid && status.supervisorPid);
    const control = new Coordination(location);
    try { assert.equal(control.owner("writer")?.pid, status.workerPid); assert.equal(control.owner("supervisor")?.pid, status.supervisorPid); }
    finally { control.close(); }
    process.kill(status.workerPid!, "SIGKILL");
    run(["daemon", "stop"]);
    await delay(800);
    const stopped = JSON.parse(run(["status"])).recovery as RecoveryStatus;
    assert.equal(stopped.desired, false);
    assert.equal(stopped.workerPid, null);
    assert.equal(stopped.supervisorPid, null);
  } finally { try { run(["daemon", "stop"]); } finally { rmSync(home, { recursive: true, force: true }); } }
});

test("large durable backlog is fully replayed in batches and purged temporary files cannot resurrect history", () => {
  const root = mkdtempSync(join(tmpdir(), "wagliu-backlog-"));
  try {
    const location = paths(root);
    const store = new Store(location.database);
    try {
      const first = signal("turn.started", base);
      // A conflicting copy must not prevent neighboring events from being recovered.
      store.ingest(first);
      writeFileSync(join(location.queue, "conflict.json"), JSON.stringify({ ...first, at: first.at + 1 }));
      for (let index = 0; index < 1100; index++) writeFileSync(join(location.queue, `${index}.json`), JSON.stringify(signal("tool.completed", base + index + 10)));
      const result = drain(location, store);
      assert.equal(result, 1100);
      assert.equal(store.events().length, 1101);
      assert.deepEqual(readdirSync(location.queue), ["conflict.json.invalid"]);
      const stray = join(location.queue, `${randomUUID()}.json.999999999.${randomUUID()}.tmp`);
      writeFileSync(stray, JSON.stringify(signal("turn.completed", base + minute)));
      const service = new Service(store, location);
      service.handle({ action: "purge", data: { all: true } });
      assert.equal(drain(location, store), 0);
      assert.equal(store.events().length, 0);
      assert.equal(readdirSync(location.queue).length, 0);
    } finally { store.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("purge watermark survives a crash before spool cleanup and old-format complete temporary files recover", () => {
  const root = mkdtempSync(join(tmpdir(), "wagliu-purge-recovery-"));
  try {
    const location = paths(root);
    let store = new Store(location.database);
    const old = signal("turn.started", Date.now() - minute);
    const temp = join(location.queue, `${randomUUID()}.json.${randomUUID()}.tmp`);
    writeFileSync(temp, JSON.stringify(old));
    const aged = new Date(Date.now() - 120000);
    setFileTime(temp, aged, aged);
    assert.equal(drain(location, store), 1);
    assert.equal(store.events().length, 1);
    // Simulate process loss after SQLite commits the purge, before the queued files are removed.
    writeFileSync(join(location.queue, "old.json"), JSON.stringify(old));
    store.purge();
    store.close();
    store = new Store(location.database);
    drain(location, store);
    assert.equal(store.events().length, 0);
    assert.equal(store.ingest(signal("turn.started", Date.now() + 1000)), true);
    assert.equal(store.events().length, 1);
    store.close();
  } finally { rmSync(root, { recursive: true, force: true }); }
});
