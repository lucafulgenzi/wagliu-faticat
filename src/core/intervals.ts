import { uniqueCandidates } from "./events.js";
import type { ActivityEvent, ActivityKind, Interval } from "./types.js";

type OpenInterval = { interval: Interval; lastAt: number; actorIdentity: string; branch?: string };
type SessionHint = { key: string; worktree?: string; repository?: string; branch?: string; suspended?: boolean };

function sameWorkspace(hint: SessionHint, event: ActivityEvent): boolean {
  return hint.repository === event.repository && hint.worktree === event.worktree && hint.branch === event.branch;
}

function actorKey(event: ActivityEvent): string {
  return `${event.source}:${event.session}:${event.agent ?? "main"}`;
}

function actorIdentity(event: ActivityEvent): string {
  return JSON.stringify([event.source, event.session, event.agent ?? null]);
}

function streamKey(event: ActivityEvent): string {
  return JSON.stringify([event.source, event.session, event.agent ?? null, event.turn ?? null]);
}

const terminalEvents = new Set(["turn.completed", "turn.interrupted", "turn.failed", "agent.completed"]);
function priority(event: ActivityEvent): number {
  if (event.type === "system.rebooted") return 0;
  if (event.type === "session.started") return 1;
  if (event.type === "turn.started") return 2;
  if (event.type === "agent.started") return 3;
  if (event.type === "permission.requested") return 4;
  if (terminalEvents.has(event.type)) return 6;
  if (event.type === "session.ended") return 7;
  return 5;
}

function desktopEpoch(session: string): string {
  return session.replace(/:\d{4}-\d{2}-\d{2}$/, "");
}

function makeInterval(event: ActivityEvent, kind: ActivityKind, context?: Interval, estimated = false): OpenInterval {
  return { lastAt: event.at, actorIdentity: actorIdentity(event), branch: event.branch, interval: {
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
  // An inherited issue is reliable only while the observed workspace remains the same.
  const workspaceChanged = (event.worktree !== undefined && open.interval.worktree !== undefined && event.worktree !== open.interval.worktree)
    || (event.repository !== undefined && open.interval.repository !== undefined && event.repository !== open.interval.repository);
  const branchChanged = event.branch !== undefined && open.branch !== undefined && event.branch !== open.branch;
  if (workspaceChanged || branchChanged) {
    const branchKeys = [...new Set(event.candidates.filter((candidate) => candidate.source === "branch").map((candidate) => candidate.key))];
    const confirmsIssue = branchKeys.length === 1 && open.interval.candidates.some((candidate) => candidate.source === "session" && candidate.key === branchKeys[0]);
    if (workspaceChanged || !confirmsIssue) open.interval.candidates = open.interval.candidates.filter((candidate) => candidate.source !== "session");
  }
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
  const sessionHints = new Map<string, SessionHint>();
  const turnContext = new Map<string, Interval>();
  const closed = new Set<string>();
  let human: OpenInterval | undefined;
  const close = (open: OpenInterval, end: number, estimated = false, reason?: string): void => {
    if (end <= open.interval.start) return;
    intervals.push({ ...open.interval, end, quality: estimated || open.interval.quality === "estimated" ? "estimated" : "observed", reason });
  };
  const closeHuman = (end: number, reason: string): void => {
    if (human) close(human, Math.min(end, human.lastAt + sampleSeconds * 2000), true, reason);
    human = undefined;
  };
  const unique = [...new Map(events.map((event) => [event.id, event])).values()];
  const sameTimeTerminals = new Map(unique.filter((event) => terminalEvents.has(event.type) && event.turn).map((event) => [`${streamKey(event)}:${event.at}`, event]));
  for (const event of unique.sort((a, b) => a.at - b.at || priority(a) - priority(b))) {
    if (event.source === "desktop") {
      if (event.type === "human.active") {
        const sameContext = human && human.interval.session === event.session && human.interval.app === event.app && human.interval.repository === event.repository && human.interval.worktree === event.worktree
          && JSON.stringify(human.interval.candidates) === JSON.stringify(event.candidates);
        if (human && (desktopEpoch(human.interval.session) !== desktopEpoch(event.session) || event.at - human.lastAt > sampleSeconds * 2000)) closeHuman(human.lastAt, "desktop collector resumed after gap");
        else if (human && !sameContext) closeHuman(event.at, "sampled desktop activity");
        if (!human) human = makeInterval(event, "human", undefined, true);
        else touch(human, event);
      } else if (event.type === "system.rebooted" || event.type === "system.suspended" || event.type === "system.resumed") {
        if (human) closeHuman(human.lastAt, "desktop interrupted");
      } else if (["human.idle", "monitor.paused"].includes(event.type)) closeHuman(event.at, "desktop inactive or paused");
      if (event.type === "monitor.paused" || event.type === "system.rebooted") {
        for (const open of active.values()) close(open, event.type === "system.rebooted" ? open.lastAt : event.at, true, event.type === "system.rebooted" ? "system reboot; last activity observed" : "tracking paused");
        active.clear();
        sessionContext.clear();
        sessionHints.clear();
        turnContext.clear();
      }
      continue;
    }
    const sessionKey = `${event.source}:${event.session}`;
    const key = streamKey(event);
    // Claude may omit turn IDs for subagent lifecycle events. Match their actor separately.
    const untaggedKey = streamKey({ ...event, turn: undefined });
    const existingKey = active.has(key) ? key : !event.turn
      ? [...active.entries()].find(([, item]) => item.actorIdentity === actorIdentity(event))?.[0]
      : event.type === "agent.completed" && active.has(untaggedKey) ? untaggedKey : undefined;
    const current = existingKey ? active.get(existingKey) : undefined;
    const removeCurrent = (): void => { if (existingKey) active.delete(existingKey); };
    const context = sessionContext.get(sessionKey);
    const kind = event.agent ? "subagent" : "ai";
    if (event.type === "session.started") {
      if (event.startReason && event.startReason !== "compact") {
        for (const [openKey, open] of active) {
          if (open.interval.source === event.source && open.interval.session === event.session) { close(open, open.lastAt, true, "session restarted"); active.delete(openKey); }
        }
        for (const [turnKey, previous] of turnContext) if (previous.source === event.source && previous.session === event.session) turnContext.delete(turnKey);
      }
      const hint = sessionHints.get(sessionKey);
      if (hint) {
        const resumes = event.startReason === "resume" || event.startReason === "compact";
        if (!sameWorkspace(hint, event) || (hint.suspended && !resumes) || ["startup", "clear", "reset", "fork"].includes(event.startReason ?? "")) sessionHints.delete(sessionKey);
        else if (resumes) sessionHints.set(sessionKey, { ...hint, suspended: false });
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
      const hint = sessionHints.get(sessionKey);
      if (hint) sessionHints.set(sessionKey, { ...hint, suspended: true });
      for (const [turnKey, previous] of turnContext) if (previous.source === event.source && previous.session === event.session) turnContext.delete(turnKey);
      continue;
    }
    // Native turn IDs and subagent IDs disambiguate late observations from new work.
    // Untagged main-agent observations can still reconstruct a missing start.
    if (event.turn && closed.has(key)) continue;
    if (event.agent && !event.turn) {
      if (event.type === "agent.started") closed.delete(key);
      else if (closed.has(key)) continue;
    }
    if (event.type === "turn.started" || event.type === "agent.started") {
      if (event.type === "agent.started") closed.delete(untaggedKey);
      if (current && (event.agent || event.turn) && existingKey === key) { touch(current, event); continue; }
      for (const [openKey, open] of active) {
        if (open.actorIdentity !== actorIdentity(event)) continue;
        const terminal = sameTimeTerminals.get(`${openKey}:${event.at}`);
        if (terminal) { touch(open, terminal); close(open, terminal.at); }
        else close(open, Math.min(event.at, open.lastAt), true, "missing previous activity end");
        active.delete(openKey);
        turnContext.delete(openKey);
        closed.add(openKey);
      }
      const parent = event.type === "agent.started" ? [...active.values()].find((item) => item.actorIdentity === actorIdentity({ ...event, agent: undefined }))?.interval : undefined;
      const fallback = parent ?? (context && !event.repository ? makeInterval(context, kind).interval : undefined);
      let attributed = event;
      if (event.type === "turn.started" && !event.agent) {
        const promptKeys = [...new Set(event.candidates.filter((candidate) => candidate.source === "prompt").map((candidate) => candidate.key))];
        const hint = sessionHints.get(sessionKey);
        if (promptKeys.length === 1) sessionHints.set(sessionKey, { key: promptKeys[0]!, repository: event.repository, worktree: event.worktree, branch: event.branch });
        else if (promptKeys.length > 1 || (hint && (hint.suspended || !sameWorkspace(hint, event)))) sessionHints.delete(sessionKey);
        else if (hint) attributed = { ...event, candidates: uniqueCandidates([...event.candidates, { key: hint.key, source: "session" }]) };
      }
      const opened = makeInterval(attributed, kind, fallback);
      active.set(key, opened);
      turnContext.set(key, opened.interval);
      continue;
    }
    if (event.type === "context.changed") {
      sessionContext.set(sessionKey, event);
      const hint = sessionHints.get(sessionKey);
      if (hint && !sameWorkspace(hint, event)) sessionHints.delete(sessionKey);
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
    if (terminalEvents.has(event.type)) {
      if (current) { touch(current, event); close(current, event.at); removeCurrent(); }
      closed.add(key);
      if (event.agent) closed.add(untaggedKey);
      if (existingKey) {
        closed.add(existingKey);
        turnContext.delete(existingKey);
      }
      turnContext.delete(key);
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
