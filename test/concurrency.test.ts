import { test } from "node:test";
import assert from "node:assert/strict";
import * as fc from "fast-check";
import { defaults } from "../src/core/config.js";
import { reconstruct } from "../src/core/intervals.js";
import { applyCorrections, computeReport } from "../src/core/report.js";
import type { ActivityEvent, CountingPolicy, EventType } from "../src/core/types.js";

const base = Date.UTC(2026, 11, 20, 9);
const policy = defaults.policy;
const parameters = { numRuns: 500, ...(process.env.WAGLIU_FC_SEED !== undefined ? { seed: Number(process.env.WAGLIU_FC_SEED) } : {}), ...(process.env.WAGLIU_FC_PATH ? { path: process.env.WAGLIU_FC_PATH } : {}) };

function signal(id: string, type: EventType, offset: number, overrides: Partial<ActivityEvent> = {}): ActivityEvent {
  return { id, version: 1, source: "codex", session: "session", turn: "turn", type, at: base + offset, candidates: [], ...overrides };
}
function report(events: ActivityEvent[], from: number, to: number, counting: CountingPolicy = policy) {
  const intervals = reconstruct(events).intervals;
  return computeReport(applyCorrections(intervals, [], new Map()), { start: base + from, end: base + to }, counting);
}

const job = fc.record({ from: fc.integer({ min: 0, max: 100 }), duration: fc.integer({ min: 1, max: 100 }), issue: fc.integer({ min: 1, max: 4 }), source: fc.constantFrom("claude" as const, "codex" as const), order: fc.integer(), reverse: fc.boolean(), duplicate: fc.boolean() });

test("property: arbitrary overlapping independent sessions remain additive, with exact union elapsed and clipped totals", () => {
  fc.assert(fc.property(fc.array(job, { minLength: 1, maxLength: 30 }), fc.integer({ min: 0, max: 120 }), fc.integer({ min: 1, max: 180 }), (jobs, from, width) => {
    const to = from + width;
    const shuffled: { event: ActivityEvent; rank: number }[] = [];
    const totals = new Map<string, number>();
    const occupied = new Set<number>();
    for (const [index, item] of jobs.entries()) {
      const issue = `APP-${item.issue}`;
      const session = `independent-${index}`;
      const common = { session, source: item.source, turn: item.source === "codex" ? "turn" : undefined };
      const begin = signal(`${index}-start`, "turn.started", item.from, { ...common, candidates: [{ source: "prompt", key: issue }] });
      const finish = signal(`${index}-end`, "turn.completed", item.from + item.duration, common);
      shuffled.push({ event: begin, rank: item.order + Number(item.reverse) }, { event: finish, rank: item.order + Number(!item.reverse) });
      if (item.duplicate) shuffled.push({ event: begin, rank: -item.order }, { event: finish, rank: -item.order });
      const left = Math.max(from, item.from);
      const right = Math.min(to, item.from + item.duration);
      if (left < right) {
        totals.set(issue, (totals.get(issue) ?? 0) + right - left);
        for (let tick = left; tick < right; tick++) occupied.add(tick);
      }
    }
    const outcome = report(shuffled.sort((a, b) => a.rank - b.rank).map((item) => item.event), from, to);
    assert.equal(outcome.totalMs, [...totals.values()].reduce((sum, item) => sum + item, 0));
    assert.equal(outcome.elapsedMs, occupied.size);
    assert.equal(outcome.unassignedMs, 0);
    assert.deepEqual(new Map(outcome.rows.map((row) => [row.issue, row.total])), totals);
    assert.equal(new Set(outcome.intervals.map((item) => item.id)).size, outcome.intervals.length);
  }), parameters);
});

test("property: concurrent subagents inherit issue context across waits and policies without inflating elapsed time", () => {
  const child = fc.record({ from: fc.integer({ min: 0, max: 99 }), width: fc.integer({ min: 1, max: 100 }), order: fc.integer() });
  fc.assert(fc.property(fc.integer({ min: 1, max: 97 }), fc.integer({ min: 1, max: 98 }), fc.array(child, { minLength: 0, maxLength: 20 }), fc.boolean(), fc.boolean(), (waitAt, waitWidth, children, countWait, countSubagents) => {
    const waitEnd = Math.min(99, waitAt + waitWidth);
    const events = [signal("main-start", "turn.started", 0, { candidates: [{ key: "APP-123", source: "prompt" }] }), signal("wait-start", "permission.requested", waitAt), signal("wait-end", "activity.resumed", waitEnd), signal("main-end", "turn.completed", 100)];
    let childTotal = 0;
    for (const [index, item] of children.entries()) {
      const end = Math.min(100, item.from + item.width);
      const agent = `child-${index}`;
      events.push(signal(`${agent}-start`, "agent.started", item.from, { agent }), signal(`${agent}-end`, "agent.completed", end, { agent }));
      childTotal += end - item.from;
    }
    // Reverse the delivery to exercise simultaneous parent/subagent lifecycle events.
    const outcome = report(events.reverse(), 0, 100, { ...policy, waiting: countWait, subagent: countSubagents });
    const row = outcome.rows[0]!;
    const waiting = waitEnd - waitAt;
    assert.equal(outcome.rows.length, 1);
    assert.equal(row.issue, "APP-123");
    assert.equal(row.ai, 100 - waiting);
    assert.equal(row.waiting, waiting);
    assert.equal(row.subagent, childTotal);
    assert.equal(outcome.totalMs, 100 - waiting + (countWait ? waiting : 0) + (countSubagents ? childTotal : 0));
    assert.equal(outcome.elapsedMs, 100);
  }), parameters);
});

test("property: adjacent native turns, including exact timestamp boundaries and replay, keep their individual durations", () => {
  fc.assert(fc.property(fc.array(fc.integer({ min: 1, max: 50 }), { minLength: 2, maxLength: 30 }), (durations) => {
    const events: ActivityEvent[] = [];
    let cursor = 0;
    for (const [index, duration] of durations.entries()) {
      const turn = `turn-${index}`;
      events.push(signal(`${turn}-start`, "turn.started", cursor, { turn, candidates: [{ source: "prompt", key: `APP-${index + 1}` }] }));
      cursor += duration;
      const end = signal(`${turn}-end`, "turn.completed", cursor, { turn });
      events.push(end, end);
    }
    const reconstructed = reconstruct(events.reverse());
    assert.equal(reconstructed.active.length, 0);
    assert.deepEqual(reconstructed.intervals.map((item) => item.end - item.start), durations);
    const outcome = report(events, 0, cursor);
    assert.equal(outcome.totalMs, cursor);
    assert.equal(outcome.elapsedMs, cursor);
    assert.equal(outcome.rows.length, durations.length);
  }), parameters);
});

test("property: manually splitting concurrent work among issues preserves total duration and elapsed time", () => {
  const work = fc.record({ from: fc.integer({ min: 0, max: 100 }), duration: fc.integer({ min: 2, max: 80 }), cut: fc.nat(100), first: fc.integer({ min: 1, max: 3 }), second: fc.integer({ min: 4, max: 6 }) });
  fc.assert(fc.property(fc.array(work, { minLength: 1, maxLength: 20 }), fc.integer({ min: 0, max: 100 }), fc.integer({ min: 1, max: 120 }), (items, from, width) => {
    const to = from + width;
    const events: ActivityEvent[] = [];
    const edits = new Map<string, { issue: string; start: number; end: number }[]>();
    const expected = new Map<string, number>();
    const occupied = new Set<number>();
    for (const [index, item] of items.entries()) {
      const session = `split-${index}`;
      const end = item.from + item.duration;
      const boundary = item.from + 1 + item.cut % (item.duration - 1);
      const started = signal(`${session}-start`, "turn.started", item.from, { session });
      events.push(started, signal(`${session}-end`, "turn.completed", end, { session }));
      const segments = [{ issue: `APP-${item.first}`, start: item.from, end: boundary }, { issue: `APP-${item.second}`, start: boundary, end }];
      edits.set(`${started.id}:ai`, segments.map((segment) => ({ ...segment, start: base + segment.start, end: base + segment.end })));
      for (const segment of segments) {
        const left = Math.max(from, segment.start);
        const right = Math.min(to, segment.end);
        if (left < right) {
          expected.set(segment.issue, (expected.get(segment.issue) ?? 0) + right - left);
          for (let tick = left; tick < right; tick++) occupied.add(tick);
        }
      }
    }
    const outcome = computeReport(applyCorrections(reconstruct(events.reverse()).intervals, [], edits), { start: base + from, end: base + to }, policy);
    assert.deepEqual(new Map(outcome.rows.map((row) => [row.issue, row.total])), expected);
    assert.equal(outcome.totalMs, [...expected.values()].reduce((sum, duration) => sum + duration, 0));
    assert.equal(outcome.elapsedMs, occupied.size);
  }), parameters);
});

test("property: parallel and replayed tool observations in one turn never add extra execution time", () => {
  const tool = fc.record({ from: fc.integer({ min: 0, max: 99 }), width: fc.integer({ min: 1, max: 100 }), duplicate: fc.boolean() });
  fc.assert(fc.property(fc.array(tool, { minLength: 1, maxLength: 40 }), (tools) => {
    const events = [signal("main-start", "turn.started", 0, { candidates: [{ key: "APP-123", source: "prompt" }] }), signal("main-stop", "turn.completed", 100)];
    for (const [index, item] of tools.entries()) {
      const pre = signal(`tool-${index}-start`, "tool.started", item.from);
      const post = signal(`tool-${index}-finish`, "tool.completed", Math.min(100, item.from + item.width));
      events.push(pre, post);
      if (item.duplicate) events.push(pre, post);
    }
    const outcome = report(events.reverse(), 0, 100);
    assert.equal(outcome.totalMs, 100);
    assert.equal(outcome.elapsedMs, 100);
    assert.equal(outcome.intervals.length, 1);
  }), parameters);
});

test("property: late observations cannot reopen a closed native turn or inflate concurrent work", () => {
  fc.assert(fc.property(fc.array(fc.integer({ min: 101, max: 250 }), { minLength: 1, maxLength: 30 }), (late) => {
    const first = { turn: "first", candidates: [{ key: "APP-123", source: "prompt" as const }] };
    const second = { turn: "second", candidates: [{ key: "APP-456", source: "prompt" as const }] };
    const events = [signal("first-start", "turn.started", 0, first), signal("first-end", "turn.completed", 100, first),
      signal("second-start", "turn.started", 110, second), signal("second-end", "turn.completed", 200, second)];
    late.forEach((at, index) => {
      events.push(signal(`late-${index}`, index % 2 ? "tool.completed" : "activity.resumed", at, first));
    });
    const reconstructed = reconstruct(events.reverse());
    assert.equal(reconstructed.active.length, 0);
    const outcome = report(events, 0, 300);
    assert.equal(outcome.totalMs, 190);
    assert.equal(outcome.elapsedMs, 190);
    assert.equal(outcome.intervals.length, 2);
  }), parameters);
});
