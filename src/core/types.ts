export const eventTypes = [
  "session.started", "session.ended", "turn.started", "turn.completed", "turn.interrupted", "turn.failed",
  "tool.started", "tool.completed", "permission.requested", "activity.resumed", "agent.started", "agent.completed",
  "context.changed", "human.active", "human.idle", "human.unavailable", "system.suspended", "system.resumed", "system.rebooted", "monitor.paused",
] as const;
export type EventType = typeof eventTypes[number];
export type EvidenceSource = "prompt" | "mention" | "jira" | "session" | "branch" | "commit" | "window" | "manual";
export type Candidate = { key: string; source: EvidenceSource };
export type ActivityEvent = {
  id: string;
  version: 1;
  at: number;
  source: "claude" | "codex" | "desktop";
  type: EventType;
  session: string;
  turn?: string;
  startReason?: "startup" | "resume" | "clear" | "compact" | "fork" | "reset";
  agent?: string;
  repository?: string;
  worktree?: string;
  directory?: string;
  branch?: string;
  app?: string;
  candidates: Candidate[];
};
export type ActivityKind = "human" | "ai" | "waiting" | "subagent";
export type TranscriptHint = {
  issue?: string;
  project?: string;
  projectName?: string;
  projectId?: string;
  relatedIssues?: string[];
  confidence: "medium" | "high";
};
export type Interval = {
  id: string;
  start: number;
  end: number;
  kind: ActivityKind;
  source: ActivityEvent["source"] | "manual";
  session: string;
  actor: string;
  turn?: string;
  projectId?: string;
  transcript?: TranscriptHint;
  repository?: string;
  worktree?: string;
  directory?: string;
  app?: string;
  candidates: Candidate[];
  quality: "observed" | "estimated" | "manual";
  reason?: string;
  eventIds: string[];
};
export type Assignment = { project?: string; issue?: string; organization?: string };
export type ResolvedInterval = Interval & Assignment & {
  confidence: "confirmed" | "high" | "medium" | "unassigned" | "conflict";
  selected: boolean;
  excluded?: boolean;
};
export type CountingPolicy = { human: boolean; ai: boolean; waiting: boolean; subagent: boolean };
export type Range = { start: number; end: number; timezone?: string };
export type Correction = Assignment & { start?: number; end?: number; mode?: "adjust" | "ignore" };
export type ProjectRule = { repository: string; pathPrefix?: string; project: string; organization?: string };
export type WorkspaceContext = { repository?: string; worktree: string };

export type SessionAssignment = Assignment & { source: "claude" | "codex"; sessionId: string };
export type TrackedSession = { source: SessionAssignment["source"]; sessionId: string; firstAt: number; lastAt: number; assignment?: SessionAssignment };
