import { setTimeout as delay } from "node:timers/promises";
import type { Paths } from "../core/config.js";
import { computeReport, duration, period, projectName } from "../core/report.js";
import type { Report } from "../core/report.js";
import type { ActivityKind } from "../core/types.js";
import { daemonStatus, daemonUnavailable, interruptedTransport } from "../daemon/client.js";
import { request } from "../daemon/ipc.js";

type Active = { actor: string; kind: ActivityKind; start: number; lastAt: number; stale: boolean };
type Status = {
  running: boolean;
  config?: { paused: boolean };
  active?: Active[];
  recovery?: { desired: boolean; restartCount: number };
  queue?: { pending: number; temporary: number; quarantined: number };
};

function positiveInteger(value: string | undefined, label: string, maximum: number): number | undefined {
  if (value === undefined) return undefined;
  const number = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || number < 1 || number > maximum) {
    throw new Error(`${label} must be an integer between 1 and ${maximum}`);
  }
  return number;
}

async function snapshot(location: Paths, byProject: boolean) {
  let status = await daemonStatus(location) as Status;
  // A stopped or recovering daemon must not be started or acquired by the watcher.
  let report: Report | undefined;
  if (status.running) {
    try { report = await request(location.socket, { action: "report", data: { ...period("today"), projection: "native" } }) as Report; }
    catch (error) {
      if (!daemonUnavailable(error) && !interruptedTransport(error)) throw error;
      status = await daemonStatus(location) as Status;
    }
  }
  const totals = report && (byProject ? computeReport(report.intervals, report.range, report.policy, "project") : report);
  return {
    sampledAt: new Date().toISOString(),
    state: status.running ? status.config?.paused ? "paused" : "running" : status.recovery?.desired ? "recovering" : "stopped",
    active: (status.active ?? []).map((activity) => {
      // Reuse the resolved report attribution only when its bounds match this observation.
      // A zero-duration open interval or a correction can make the match ambiguous.
      const interval = report?.intervals.filter((item) => item.actor === activity.actor && item.kind === activity.kind
        && item.start === Math.max(activity.start, report.range.start) && item.end >= activity.lastAt);
      const matched = interval?.length === 1 ? interval[0] : undefined;
      return {
        ...activity,
        observedMs: activity.lastAt - activity.start,
        issue: matched?.issue,
        project: matched?.project,
        projectName: matched && projectName(matched),
        confidence: matched?.confidence,
        selected: matched?.selected,
      };
    }),
    totals: totals && { assignedMs: totals.totalMs, unassignedMs: totals.unassignedMs, cumulativeMs: totals.cumulativeMs ?? totals.totalMs + totals.unassignedMs, elapsedMs: totals.elapsedMs, selectedElapsedMs: totals.selectedElapsedMs, rows: totals.rows },
    recovery: status.recovery && { restartCount: status.recovery.restartCount },
    queue: status.queue,
  };
}

type Snapshot = Awaited<ReturnType<typeof snapshot>>;

function display(value: Snapshot): void {
  console.log(`${new Date(value.sampledAt).toLocaleString()} | daemon ${value.state} | restarts ${value.recovery?.restartCount ?? "—"}`);
  if (value.queue) console.log(`Queue: ${value.queue.pending} pending, ${value.queue.temporary} temporary, ${value.queue.quarantined} quarantined`);
  if (value.active.length) console.table(value.active.map((item) => ({
    actor: item.actor, kind: item.kind, project: item.project ?? item.projectName ?? "—", issue: item.issue ?? "—",
    start: new Date(item.start).toLocaleTimeString(), lastSeen: new Date(item.lastAt).toLocaleTimeString(),
    observed: duration(item.observedMs), state: item.stale ? "stale" : "open",
  })));
  else console.log("No open agent activity.");
  if (!value.totals) {
    console.log("Daily totals unavailable. Use today to consult the stored timesheet.");
    return;
  }
  console.table(value.totals.rows.map((row) => ({
    organization: row.organization ?? "—", project: row.project ?? row.projectName ?? "—", issue: row.issue ?? "—",
    human: duration(row.human), ai: duration(row.ai), waiting: duration(row.waiting), subagent: duration(row.subagent), total: duration(row.total),
  })));
  console.log(`Assigned: ${duration(value.totals.assignedMs)} | Unassigned: ${duration(value.totals.unassignedMs)} | Cumulative: ${duration(value.totals.cumulativeMs)} | Selected elapsed: ${duration(value.totals.selectedElapsedMs ?? value.totals.elapsedMs)} | Observed elapsed: ${duration(value.totals.elapsedMs)}`);
}

export async function watch(location: Paths, options: { interval?: string; count?: string; json?: boolean; byProject?: boolean }): Promise<void> {
  const seconds = positiveInteger(options.interval, "Interval", 3600) ?? 5;
  const count = positiveInteger(options.count, "Count", 100000);
  for (let sample = 0; count === undefined || sample < count; sample++) {
    const value = await snapshot(location, options.byProject ?? false);
    if (options.json) console.log(JSON.stringify(value));
    else {
      if (process.stdout.isTTY && count !== 1) console.clear();
      display(value);
    }
    if (count === undefined || sample + 1 < count) await delay(seconds * 1000);
  }
}
