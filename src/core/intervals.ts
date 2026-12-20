import { uniqueCandidates } from "./events.js";
import type { ActivityEvent, ActivityKind, Interval } from "./types.js";

type OpenInterval = { interval: Interval; lastAt: number; branch?: string };

function actorKey(event: ActivityEvent): string {
  return `${event.source}:${event.session}:${event.agent ?? "main"}`;
}

function streamKey(event: ActivityEvent): string {
  return `${actorKey(event)}:${event.turn ?? "current"}`;
}

function makeInterval(event: ActivityEvent, kind: ActivityKind, context?: Interval, estimated = false): OpenInterval {
  return { lastAt: event.at, branch: event.branch, interval: {
    id: `${event.id}:${kind}`, start: event.at, end: event.at, kind, source: event.source,
    session: event.session, actor: actorKey(event), repository: event.repository ?? context?.repository,
    worktree: event.worktree ?? context?.worktree, directory: event.directory ?? context?.directory, app: event.app ?? context?.app,
    candidates: uniqueCandidates([...(context?.candidates ?? []), ...event.candidates]),
    quality: estimated ? "estimated" : "observed", eventIds: [event.id],
  } };
}

function touch(open: OpenInterval, event: ActivityEvent): void {
  open.lastAt = Math.max(open.lastAt, event.at);
  open.interval.eventIds.push(event.id);
  open.interval.candidates = uniqueCandidates([...open.interval.candidates, ...event.candidates]);
  open.interval.repository ??= event.repository;
  open.interval.worktree ??= event.worktree;
  open.interval.directory ??= event.directory;
  open.branch = event.branch ?? open.branch;
}

export function reconstruct(events: ActivityEvent[], sampleSeconds = 15): { intervals: Interval[]; active: { actor: string; kind: ActivityKind; start: number; lastAt: number }[] } {
  const intervals: Interval[] = [];
  const active = new Map<string, OpenInterval>();
  const sessionContext = new Map<string, ActivityEvent>();
  const turnContext = new Map<string, Interval>();
  let human: OpenInterval | undefined;
  const close = (open: OpenInterval, end: number, estimated = false, reason?: string): void => {
    if (end <= open.interval.start) return;
    intervals.push({ ...open.interval, end, quality: estimated || open.interval.quality === "estimated" ? "estimated" : "observed", reason });
  };
  const closeHuman = (end: number, reason: string): void => {
    if (human) close(human, Math.min(end, human.lastAt + sampleSeconds * 2000), true, reason);
    human = undefined;
  };
  for (const event of [...events].sort((a, b) => a.at - b.at)) {
    if (event.source === "desktop") {
      if (event.type === "human.active") {
        const sameContext = human && human.interval.session === event.session && human.interval.app === event.app && human.interval.repository === event.repository
          && JSON.stringify(human.interval.candidates) === JSON.stringify(event.candidates);
        if (human && (!sameContext || event.at - human.lastAt > sampleSeconds * 2000)) closeHuman(event.at, "sampled desktop activity");
        if (!human) human = makeInterval(event, "human", undefined, true);
        else touch(human, event);
      } else if (["human.idle", "system.suspended", "system.resumed", "monitor.paused"].includes(event.type)) closeHuman(event.at, "desktop inactive or suspended");
      if (event.type === "monitor.paused") {
        for (const open of active.values()) close(open, event.at, true, "tracking paused");
        active.clear();
        sessionContext.clear();
        turnContext.clear();
      }
      continue;
    }
    const sessionKey = `${event.source}:${event.session}`;
    const key = streamKey(event);
    // Claude may omit turn IDs for subagent lifecycle events. Match their actor separately.
    const existingKey = active.has(key) ? key : [...active.keys()].find((item) => item.startsWith(`${actorKey(event)}:`) && (!event.turn || event.type === "agent.completed"));
    const current = existingKey ? active.get(existingKey) : undefined;
    const removeCurrent = (): void => { if (existingKey) active.delete(existingKey); };
    const context = sessionContext.get(sessionKey);
    const kind = event.agent ? "subagent" : "ai";
    if (event.type === "session.started") {
      if (event.startReason && event.startReason !== "compact") for (const [openKey, open] of active) {
        if (open.interval.source === event.source && open.interval.session === event.session) {
          close(open, open.lastAt, true, "session restarted");
          active.delete(openKey);
        }
      }
      sessionContext.set(sessionKey, event);
      continue;
    }
    if (event.type === "session.ended") {
      for (const [openKey, open] of active) {
        if (open.interval.source === event.source && open.interval.session === event.session) {
          open.interval.eventIds.push(event.id);
          close(open, open.lastAt, true, "session ended without matching activity end; last activity observed");
          active.delete(openKey);
        }
      }
      sessionContext.delete(sessionKey);
      for (const [turnKey, previous] of turnContext) if (previous.source === event.source && previous.session === event.session) turnContext.delete(turnKey);
      continue;
    }
    if (event.type === "turn.started" || event.type === "agent.started") {
      if (current && (event.agent || event.turn) && existingKey === key) { touch(current, event); continue; }
      if (current) { close(current, Math.min(event.at, current.lastAt), true, "missing previous activity end"); removeCurrent(); }
      const parent = event.type === "agent.started" ? [...active.values()].find((item) => item.interval.source === event.source && item.interval.session === event.session && item.interval.kind === "ai")?.interval : undefined;
      const fallback = parent ?? (context && !event.repository ? makeInterval(context, kind).interval : undefined);
      const opened = makeInterval(event, kind, fallback);
      active.set(key, opened);
      turnContext.set(key, opened.interval);
      continue;
    }
    if (event.type === "context.changed") {
      sessionContext.set(sessionKey, event);
      if (current && (event.worktree !== current.interval.worktree || (event.branch !== undefined && event.branch !== current.branch))) {
        close(current, event.at, true, "context changed");
        removeCurrent();
        active.set(key, makeInterval(event, current.interval.kind, undefined, true));
      } else if (current) touch(current, event);
      continue;
    }
    if (event.type === "permission.requested") {
      if (current?.interval.kind === "waiting") { touch(current, event); continue; }
      if (current) { touch(current, event); close(current, event.at); removeCurrent(); }
      active.set(key, makeInterval(event, "waiting", current?.interval, !current));
      continue;
    }
    if (["turn.completed", "turn.interrupted", "turn.failed", "agent.completed"].includes(event.type)) {
      if (current) { touch(current, event); close(current, event.at); removeCurrent(); }
      continue;
    }
    if (["tool.started", "tool.completed", "activity.resumed"].includes(event.type)) {
      if (current?.interval.kind === "waiting") {
        touch(current, event);
        close(current, event.at, event.type !== "activity.resumed", event.type !== "activity.resumed" ? "resume inferred from next activity" : undefined);
        removeCurrent();
        active.set(key, makeInterval(event, kind, current.interval, event.type !== "activity.resumed"));
      } else if (current) touch(current, event);
      else active.set(key, makeInterval(event, kind, turnContext.get(key) ?? (context ? makeInterval(context, kind).interval : undefined), true));
    }
  }
  for (const open of active.values()) close(open, open.lastAt, true, "missing end; last observed activity");
  if (human) close(human, human.lastAt, true, "last desktop sample");
  return {
    intervals: intervals.sort((a, b) => a.start - b.start || a.id.localeCompare(b.id)),
    active: [...active.values()].map(({ interval, lastAt }) => ({ actor: interval.actor, kind: interval.kind, start: interval.start, lastAt })),
  };
}
