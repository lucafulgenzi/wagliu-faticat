import { uniqueCandidates } from "./events.js";
import { logicalProject } from "./report.js";
import type { ActivityEvent, ActivityKind, Interval } from "./types.js";

type OpenInterval = { interval: Interval; lastAt: number; actorIdentity: string; branch?: string; boundaryBranch?: string };
type ScopedEvent = ActivityEvent & { projectId?: string };
type Workspace = Pick<ScopedEvent, "worktree" | "repository" | "projectId" | "branch">;
type SessionHint = Workspace & { key: string; suspended?: boolean };

function taskHint(key: string, event: ScopedEvent): SessionHint {
  const { projectId, worktree, repository, branch } = event;
  return { key, projectId, worktree, repository, branch };
}

function scopedEvent(event: ActivityEvent, context?: ScopedEvent): ScopedEvent {
  if (!event.repository && !event.worktree) {
    if (!context || event.agent || !["session.started", "turn.started"].includes(event.type)) return event;
    return {
      ...event, repository: context.repository, worktree: context.worktree, directory: context.directory,
      branch: event.branch ?? context.branch, projectId: context.projectId,
    };
  }
  // Keep the observed directory for review. A scratch folder alone is not a new project.
  const scratch = !event.repository && event.worktree && /^(?:\/(?:private\/)?(?:var\/)?tmp(?:\/|$))|(?:^|\/)(?:\.?notes|scratchpad|\.scratch)(?:\/|$)/i.test(event.worktree);
  const projectId = scratch && context?.projectId ? context.projectId : logicalProject(event, context?.projectId).projectId;
  return { ...event, projectId };
}

function relatedWorkspace(previous: Workspace, event: ScopedEvent): boolean {
  if (!previous.projectId || previous.projectId !== event.projectId) return false;
  // Two linked checkouts of the same Git repository can be on different tasks.
  return !previous.repository || previous.repository !== event.repository || previous.worktree === event.worktree;
}

function sameWorkspace(hint: SessionHint, event: ScopedEvent): boolean {
  if (hint.repository === event.repository && hint.worktree === event.worktree) return hint.branch === event.branch;
  return relatedWorkspace(hint, event) && !event.candidates.some((item) => item.source === "branch" && item.key !== hint.key);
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

function makeInterval(event: ScopedEvent, kind: ActivityKind, context?: Interval, estimated = false): OpenInterval {
  const inheritWorkspace = !event.repository && !event.worktree;
  return { lastAt: event.at, actorIdentity: actorIdentity(event), branch: event.branch, boundaryBranch: event.branch, interval: {
    id: `${event.id}:${kind}`, start: event.at, end: event.at, kind, source: event.source,
    session: event.session, actor: actorKey(event), turn: event.turn ?? context?.turn, projectId: event.projectId ?? context?.projectId,
    repository: inheritWorkspace ? context?.repository : event.repository, worktree: inheritWorkspace ? context?.worktree : event.worktree,
    directory: inheritWorkspace ? context?.directory : event.directory, app: event.app ?? context?.app,
    candidates: uniqueCandidates([...(context?.candidates ?? []), ...event.candidates]),
    quality: estimated ? "estimated" : "observed", eventIds: [event.id],
  } };
}

function touch(open: OpenInterval, event: ScopedEvent): void {
  open.lastAt = Math.max(open.lastAt, event.at);
  open.interval.eventIds.push(event.id);
  // Keep the historical segmentation key independent of task attribution. A tool
  // can report a different branch without changing the project's intended work.
  open.boundaryBranch = event.branch ?? open.boundaryBranch;
  // An inherited issue is reliable only while the observed workspace remains the same.
  const workspaceChanged = (event.worktree !== undefined && open.interval.worktree !== undefined && event.worktree !== open.interval.worktree)
    || (event.repository !== undefined && open.interval.repository !== undefined && event.repository !== open.interval.repository);
  const branchChanged = event.branch !== undefined && open.branch !== undefined && event.branch !== open.branch;
  if (workspaceChanged || branchChanged) {
    const branchKeys = [...new Set(event.candidates.filter((candidate) => candidate.source === "branch").map((candidate) => candidate.key))];
    const confirmsIssue = branchKeys.length === 1 && open.interval.candidates.some((candidate) => candidate.source === "session" && candidate.key === branchKeys[0]);
    const compatible = workspaceChanged ? relatedWorkspace(open.interval, event) && (!branchKeys.length || confirmsIssue) : confirmsIssue;
    if (!compatible) open.interval.candidates = open.interval.candidates.filter((candidate) => candidate.source !== "session");
  }
  // A tool may briefly execute in another checkout. Its branch does not describe this task.
  if (!workspaceChanged) open.interval.candidates = uniqueCandidates([...open.interval.candidates, ...event.candidates]);
  open.interval.projectId ??= event.projectId;
  if (workspaceChanged) return;
  open.interval.repository ??= event.repository;
  open.interval.worktree ??= event.worktree;
  open.interval.directory ??= event.directory;
  open.branch = event.branch ?? open.branch;
}

export function reconstruct(events: ActivityEvent[], sampleSeconds = 15): { intervals: Interval[]; active: { actor: string; kind: ActivityKind; start: number; lastAt: number }[] } {
  const intervals: Interval[] = [];
  const active = new Map<string, OpenInterval>();
  const sessionContext = new Map<string, ScopedEvent>();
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
  for (const raw of unique.sort((a, b) => a.at - b.at || priority(a) - priority(b))) {
    const sessionKey = `${raw.source}:${raw.session}`;
    const reset = raw.type === "session.started" && ["startup", "clear", "reset", "fork"].includes(raw.startReason ?? "");
    const context = reset ? undefined : sessionContext.get(sessionKey);
    const event: ScopedEvent = raw.source === "desktop" ? raw : scopedEvent(raw, context);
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
      else if (event.type === "human.unavailable" && human) closeHuman(human.lastAt, "desktop observation unavailable");
      if (event.type === "monitor.paused" || event.type === "system.rebooted") {
        for (const open of active.values()) close(open, event.type === "system.rebooted" ? open.lastAt : event.at, true, event.type === "system.rebooted" ? "system reboot; last activity observed" : "tracking paused");
        active.clear();
        sessionContext.clear();
        sessionHints.clear();
        turnContext.clear();
      }
      continue;
    }
    const key = streamKey(event);
    // Claude may omit turn IDs for subagent lifecycle events. Match their actor separately.
    const untaggedKey = streamKey({ ...event, turn: undefined });
    const existingKey = active.has(key) ? key : !event.turn
      ? [...active.entries()].find(([, item]) => item.actorIdentity === actorIdentity(event))?.[0]
      : event.type === "agent.completed" && active.has(untaggedKey) ? untaggedKey : undefined;
    const current = existingKey ? active.get(existingKey) : undefined;
    const removeCurrent = (): void => { if (existingKey) active.delete(existingKey); };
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
      const parent = event.type === "agent.started" ? [...active.values()].find((item) =>
        item.actorIdentity === actorIdentity({ ...event, agent: undefined })
        && (!event.turn || !item.interval.turn || event.turn === item.interval.turn)
        && (!event.projectId || !item.interval.projectId || relatedWorkspace(item.interval, event)))?.interval : undefined;
      const fallback = parent ?? (!event.agent && context && !raw.repository && !raw.worktree ? makeInterval(context, kind).interval : undefined);
      let attributed = event;
      if (event.type === "turn.started" && !event.agent) {
        sessionContext.set(sessionKey, { ...event, candidates: event.candidates.filter((item) => item.source === "branch"), turn: undefined });
        const promptKeys = [...new Set(event.candidates.filter((candidate) => candidate.source === "prompt").map((candidate) => candidate.key))];
        const hint = sessionHints.get(sessionKey);
        if (promptKeys.length === 1) sessionHints.set(sessionKey, taskHint(promptKeys[0]!, event));
        else if (promptKeys.length > 1 || (hint && (hint.suspended || !sameWorkspace(hint, event)))) sessionHints.delete(sessionKey);
        else if (hint) {
          if (event.repository) sessionHints.set(sessionKey, taskHint(hint.key, event));
          attributed = { ...event, candidates: uniqueCandidates([...event.candidates, { key: hint.key, source: "session" }]) };
        }
      }
      const opened = makeInterval(attributed, kind, fallback);
      active.set(key, opened);
      turnContext.set(key, opened.interval);
      continue;
    }
    if (event.type === "context.changed") {
      if (!event.agent) sessionContext.set(sessionKey, { ...event, turn: undefined });
      const hint = event.agent ? undefined : sessionHints.get(sessionKey);
      if (hint && !sameWorkspace(hint, event)) sessionHints.delete(sessionKey);
      else if (hint && !hint.suspended && event.repository) sessionHints.set(sessionKey, taskHint(hint.key, event));
      if (current && (event.worktree !== current.interval.worktree || (event.branch !== undefined && event.branch !== current.boundaryBranch))) {
        close(current, event.at, true, "context changed");
        removeCurrent();
        const next = makeInterval({ ...event, turn: event.turn ?? current.interval.turn }, current.interval.kind, undefined, true);
        if (hint && sessionHints.has(sessionKey) && !hint.suspended) next.interval.candidates.push({ source: "session", key: hint.key });
        active.set(existingKey ?? key, next);
        turnContext.set(existingKey ?? key, next.interval);
      } else if (current) touch(current, event);
      continue;
    }
    if (event.type === "permission.requested") {
      if (current?.interval.kind === "waiting") { touch(current, event); continue; }
      if (current) { touch(current, event); close(current, event.at); removeCurrent(); }
      active.set(existingKey ?? key, makeInterval(event, "waiting", current?.interval, !current));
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
        active.set(existingKey ?? key, makeInterval(event, kind, current.interval, event.type !== "activity.resumed"));
      } else if (current) touch(current, event);
      else {
        const fallback = !event.agent && context && !event.repository && !event.worktree ? makeInterval(context, kind).interval : undefined;
        active.set(key, makeInterval(event, kind, turnContext.get(key) ?? fallback, true));
      }
    }
  }
  for (const open of active.values()) close(open, open.lastAt, true, "missing end; last observed activity");
  if (human) close(human, human.lastAt, true, "last desktop sample");
  return {
    intervals: intervals.sort((a, b) => a.start - b.start || a.id.localeCompare(b.id)),
    active: [...active.values()].map(({ interval, lastAt }) => ({ actor: interval.actor, kind: interval.kind, start: interval.start, lastAt })),
  };
}
