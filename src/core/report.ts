import { validIssue } from "./events.js";
import { basename, dirname } from "node:path";
import type { Assignment, Correction, CountingPolicy, Interval, ProjectRule, Range, ResolvedInterval } from "./types.js";

export function period(kind: "today" | "week" | "month", date?: string): Range {
  let start = new Date();
  if (date !== undefined) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error("Use YYYY-MM-DD for dates");
    const [year, month, day] = date.split("-").map(Number);
    start = new Date(year!, month! - 1, day!);
    if (start.getFullYear() !== year || start.getMonth() !== month! - 1 || start.getDate() !== day) throw new Error("Invalid date");
  }
  start.setHours(0, 0, 0, 0);
  if (kind === "week") start.setDate(start.getDate() - (start.getDay() + 6) % 7);
  if (kind === "month") start.setDate(1);
  const end = new Date(start);
  if (kind === "month") end.setMonth(end.getMonth() + 1);
  else end.setDate(end.getDate() + (kind === "week" ? 7 : 1));
  return { start: start.getTime(), end: end.getTime(), timezone: Intl.DateTimeFormat().resolvedOptions().timeZone };
}

export function assignment(input: Assignment): Assignment {
  const issue = typeof input.issue === "string" ? input.issue.toUpperCase() : input.issue;
  const project = typeof input.project === "string" ? input.project.toUpperCase() : input.project;
  const organization = input.organization;
  if (issue !== undefined && (typeof issue !== "string" || !validIssue(issue))) throw new Error("Expected issue key, e.g. APP-123");
  if (project !== undefined && (typeof project !== "string" || !/^[A-Z][A-Z0-9]{1,39}$/.test(project))) throw new Error("Invalid project key");
  if (organization !== undefined && (typeof organization !== "string" || organization.length > 200 || !organization.trim())) throw new Error("Invalid organization");
  const issueProject = issue?.split("-")[0];
  if (project && issueProject && project !== issueProject) throw new Error("Issue and project do not match");
  return { issue, project: project ?? issueProject, organization };
}

export type AttributionPolicy = (interval: Interval) => boolean;

function resolveInterval(raw: Interval, rules: ReadonlyMap<string, ProjectRule[]>, sessionAssignments: ReadonlyMap<string, Assignment>, current: boolean): ResolvedInterval {
  const interval = current ? raw : { ...raw, candidates: raw.candidates.filter((candidate) => candidate.source !== "session") };
  const repository = interval.repository ?? interval.worktree;
  const rule = repository === undefined ? undefined : rules.get(repository)?.find((item) => !item.pathPrefix || interval.directory === item.pathPrefix || interval.directory?.startsWith(`${item.pathPrefix}/`));
  const sessionAssignment = sessionAssignments.get(`${interval.source}:${interval.session}`);
  if (sessionAssignment) return { ...interval, ...assignment(sessionAssignment), organization: sessionAssignment.organization ?? rule?.organization, confidence: "confirmed", selected: false };
  const prompt = [...new Set(interval.candidates.filter((candidate) => candidate.source === "prompt").map((candidate) => candidate.key))];
  const inherited = [...new Set(interval.candidates.filter((candidate) => candidate.source === "session").map((candidate) => candidate.key))];
  const allKeys = [...new Set(interval.candidates.map((candidate) => candidate.key))];
  // A single explicit issue in the current prompt takes priority over stale Git evidence.
  const preferred = current ? (prompt.length ? prompt : inherited.length ? inherited : allKeys) : allKeys;
  const high = interval.candidates.some((candidate) => preferred.includes(candidate.key) && ["prompt", "branch", "manual"].includes(candidate.source));
  const issue = preferred.length === 1 && (high || inherited.length || interval.candidates.some((candidate) => candidate.source === "window")) ? preferred[0] : undefined;
  const candidateProjects = [...new Set(preferred.map((key) => key.split("-")[0]))];
  const project = issue?.split("-")[0] ?? rule?.project ?? (candidateProjects.length === 1 ? candidateProjects[0] : undefined);
  const conflict = preferred.length > 1 || Boolean(rule && candidateProjects.some((key) => key !== rule.project));
  const inheritedOnly = current && !prompt.length && inherited.length > 0;
  return {
    ...interval, issue: conflict ? undefined : issue, project, organization: rule?.organization,
    confidence: conflict ? "conflict" : issue && high && !inheritedOnly ? "high" : allKeys.length ? "medium" : "unassigned", selected: false,
  };
}

export function isWholeIgnore(edit: Correction): boolean {
  return edit.mode === "ignore" && edit.start === undefined && edit.end === undefined;
}

function applyIntervalEdits(resolved: ResolvedInterval, edits: Correction[]): ResolvedInterval[] {
  if (!edits.length) return [resolved];
  const adjustment = edits[0]?.mode === "adjust" ? edits[0] : undefined;
  const base: ResolvedInterval = adjustment ? { ...resolved, ...assignment(adjustment), start: adjustment.start ?? resolved.start, end: adjustment.end ?? resolved.end, quality: "manual", confidence: "confirmed", reason: "manually adjusted" } : resolved;
  const segments = adjustment ? edits.slice(1) : edits;
  if (!segments.length) return [base];
  const { id, start: originalStart, end: originalEnd } = base;
  // Clip saved splits against reconstructed evidence, which may have shortened after replay.
  const result: ResolvedInterval[] = [];
  let cursor = originalStart;
  for (const [index, edit] of segments.entries()) {
    const start = Math.max(cursor, edit.start ?? originalStart);
    const end = Math.min(originalEnd, edit.end ?? originalEnd);
    if (end <= start) continue;
    if (start > cursor) result.push({ ...base, id: `${id}/gap-${index}`, start: cursor, end: start });
    const entire = segments.length === 1 && edit.start === undefined && edit.end === undefined;
    const piece = { ...base, id: entire ? id : `${id}/${index}`, start, end };
    const assigned = edit.mode !== "ignore" || edit.issue || edit.project || edit.organization ? { ...piece, ...assignment(edit), confidence: "confirmed" as const } : piece;
    result.push(edit.mode === "ignore" ? { ...assigned, excluded: true, reason: "excluded by user" } : assigned);
    cursor = end;
  }
  if (cursor < originalEnd) result.push({ ...base, id: `${id}/gap-end`, start: cursor });
  return result;
}

export function applyCorrections(intervals: Interval[], rules: ProjectRule[], corrections: Map<string, Correction[]>, sessionAssignments: ReadonlyMap<string, Assignment> = new Map(), current: AttributionPolicy = () => true): ResolvedInterval[] {
  const indexed = new Map<string, ProjectRule[]>();
  for (const rule of rules) {
    const list = indexed.get(rule.repository) ?? [];
    list.push(rule);
    indexed.set(rule.repository, list);
  }
  for (const list of indexed.values()) list.sort((a, b) => (b.pathPrefix?.length ?? 0) - (a.pathPrefix?.length ?? 0));
  return intervals.flatMap((interval) => {
    const resolved = resolveInterval(interval, indexed, sessionAssignments, current(interval));
    const edits = corrections.get(interval.id) ?? [];
    const result = applyIntervalEdits(resolved, edits.filter((edit) => !isWholeIgnore(edit)));
    return edits.some(isWholeIgnore) ? result.map((item) => ({ ...item, excluded: true, reason: "excluded by user" })) : result;
  });
}

export function elapsed(intervals: { start: number; end: number }[]): number {
  let total = 0;
  let currentEnd = Number.NEGATIVE_INFINITY;
  for (const interval of [...intervals].sort((a, b) => a.start - b.start)) {
    total += Math.max(0, interval.end - Math.max(interval.start, currentEnd));
    currentEnd = Math.max(currentEnd, interval.end);
  }
  return total;
}

export function projectName(interval: Pick<Interval, "repository" | "worktree">): string | undefined {
  if (!interval.repository) return interval.worktree ? basename(interval.worktree) || undefined : undefined;
  const name = basename(interval.repository) === ".git" ? basename(dirname(interval.repository)) : basename(interval.repository).replace(/\.git$/, "");
  return name || undefined;
}

export type ReportRow = { issue?: string; project?: string; organization?: string; projectName?: string; human: number; ai: number; waiting: number; subagent: number; total: number };
export type Report = { range: Range; timezone: string; policy: CountingPolicy; rows: ReportRow[]; intervals: ResolvedInterval[]; elapsedMs: number; totalMs: number; unassignedMs: number; reviewCount: number };
export type ReportGrouping = "issue" | "project";

export function computeReport(intervals: ResolvedInterval[], range: Range, policy: CountingPolicy, groupBy: ReportGrouping = "issue"): Report {
  const clipped = intervals.filter((item) => item.start < range.end && item.end > range.start).map((item) => ({
    ...item, start: Math.max(item.start, range.start), end: Math.min(item.end, range.end), selected: !item.excluded && policy[item.kind],
  }));
  const grouped = new Map<string, ReportRow>();
  let totalMs = 0;
  let unassignedMs = 0;
  for (const interval of clipped) {
    // When no explicit project or issue is known, keep independent repositories and folders separate.
    const repository = groupBy === "project" || (!interval.project && !interval.issue) ? interval.repository ?? interval.worktree : undefined;
    const project = groupBy === "project" && repository ? undefined : interval.project;
    const issue = groupBy === "project" ? undefined : interval.issue;
    const key = JSON.stringify([interval.organization, project, issue, repository]);
    const row = grouped.get(key) ?? {
      organization: interval.organization, project, issue,
      projectName: repository ? projectName(interval) : undefined, human: 0, ai: 0, waiting: 0, subagent: 0, total: 0,
    };
    const duration = interval.end - interval.start;
    row[interval.kind] += duration;
    if (interval.selected) {
      row.total += duration;
      if (interval.issue) totalMs += duration;
      else unassignedMs += duration;
    }
    grouped.set(key, row);
  }
  const rows = [...grouped.values()].sort((a, b) => (a.organization ?? "").localeCompare(b.organization ?? "") || (a.issue ?? "~").localeCompare(b.issue ?? "~")
    || (a.project ?? a.projectName ?? "").localeCompare(b.project ?? b.projectName ?? ""));
  return {
    range, timezone: range.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone, policy, rows, intervals: clipped, elapsedMs: elapsed(clipped),
    totalMs, unassignedMs,
    reviewCount: clipped.filter((interval) => !interval.excluded && (!interval.issue || interval.quality === "estimated" || interval.confidence === "medium")).length,
  };
}

export function duration(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  return `${Math.floor(seconds / 3600)}h ${String(Math.floor(seconds / 60) % 60).padStart(2, "0")}m ${String(seconds % 60).padStart(2, "0")}s`;
}

export function csv(report: Report): string {
  const field = (value: string | number | undefined): string => `"${String(value ?? "").replace(/^([=+@-])/, "'$1").replace(/"/g, '""')}"`;
  return ["organization,project,issue,human_seconds,ai_seconds,waiting_seconds,subagent_seconds,total_seconds,project_name", ...report.rows.map((row) => [row.organization, row.project, row.issue, row.human / 1000, row.ai / 1000, row.waiting / 1000, row.subagent / 1000, row.total / 1000, row.projectName].map(field).join(","))].join("\n") + "\n";
}
