import { validIssue } from "./events.js";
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

function resolveInterval(interval: Interval, rules: ProjectRule[], sessionAssignments: ReadonlyMap<string, Assignment>): ResolvedInterval {
  const rule = rules.filter((item) => item.repository === interval.repository && (!item.pathPrefix || interval.directory === item.pathPrefix || interval.directory?.startsWith(`${item.pathPrefix}/`)))
    .sort((a, b) => (b.pathPrefix?.length ?? 0) - (a.pathPrefix?.length ?? 0))[0];
  const sessionAssignment = sessionAssignments.get(`${interval.source}:${interval.session}`);
  if (sessionAssignment) return { ...interval, ...assignment(sessionAssignment), organization: sessionAssignment.organization ?? rule?.organization, confidence: "confirmed", selected: false };
  const allKeys = [...new Set(interval.candidates.map((candidate) => candidate.key))];
  const high = [...new Set(interval.candidates.filter((candidate) => ["prompt", "branch", "manual"].includes(candidate.source)).map((candidate) => candidate.key))];
  const issue = allKeys.length === 1 && (high.length === 1 || interval.candidates.some((candidate) => candidate.source === "window")) ? allKeys[0] : undefined;
  const candidateProjects = [...new Set(allKeys.map((key) => key.split("-")[0]))];
  const project = issue?.split("-")[0] ?? rule?.project ?? (candidateProjects.length === 1 ? candidateProjects[0] : undefined);
  const conflict = allKeys.length > 1 || Boolean(rule && candidateProjects.some((key) => key !== rule.project));
  return {
    ...interval, issue: conflict ? undefined : issue, project, organization: rule?.organization,
    confidence: conflict ? "conflict" : issue && high.length ? "high" : allKeys.length ? "medium" : "unassigned", selected: false,
  };
}

export function applyCorrections(intervals: Interval[], rules: ProjectRule[], corrections: Map<string, Correction[]>, sessionAssignments: ReadonlyMap<string, Assignment> = new Map()): ResolvedInterval[] {
  return intervals.flatMap((interval) => {
    const resolved = resolveInterval(interval, rules, sessionAssignments);
    const edits = corrections.get(interval.id);
    if (!edits?.length) return [resolved];
    const single = edits.length === 1 ? edits[0] : undefined;
    if (single?.mode === "ignore") return [{ ...resolved, excluded: true, reason: "excluded by user" }];
    if (single?.mode === "adjust") return [{ ...resolved, ...assignment(single), start: single.start ?? interval.start, end: single.end ?? interval.end, quality: "manual", confidence: "confirmed", reason: "manually adjusted" }];
    // A single assignment without bounds follows the interval if its end is later reconstructed.
    const result: ResolvedInterval[] = [];
    let cursor = interval.start;
    for (const [index, edit] of edits.entries()) {
      const start = Math.max(interval.start, edit.start ?? interval.start);
      const end = Math.min(interval.end, edit.end ?? interval.end);
      if (start > cursor) result.push({ ...resolved, id: `${interval.id}/gap-${index}`, start: cursor, end: start });
      if (end > start) result.push({ ...resolved, ...assignment(edit), id: edits.length === 1 ? interval.id : `${interval.id}/${index}`, start, end, confidence: "confirmed" });
      cursor = Math.max(cursor, end);
    }
    if (cursor < interval.end) result.push({ ...resolved, id: `${interval.id}/gap-end`, start: cursor });
    return result;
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

export type ReportRow = { issue?: string; project?: string; organization?: string; human: number; ai: number; waiting: number; subagent: number; total: number };
export type Report = { range: Range; timezone: string; policy: CountingPolicy; rows: ReportRow[]; intervals: ResolvedInterval[]; elapsedMs: number; totalMs: number; unassignedMs: number; reviewCount: number };

export function computeReport(intervals: ResolvedInterval[], range: Range, policy: CountingPolicy): Report {
  const clipped = intervals.filter((item) => item.start < range.end && item.end > range.start).map((item) => ({
    ...item, start: Math.max(item.start, range.start), end: Math.min(item.end, range.end), selected: !item.excluded && policy[item.kind],
  }));
  const grouped = new Map<string, ReportRow>();
  for (const interval of clipped) {
    const key = JSON.stringify([interval.organization, interval.project, interval.issue]);
    const row = grouped.get(key) ?? { organization: interval.organization, project: interval.project, issue: interval.issue, human: 0, ai: 0, waiting: 0, subagent: 0, total: 0 };
    const duration = interval.end - interval.start;
    row[interval.kind] += duration;
    if (interval.selected) row.total += duration;
    grouped.set(key, row);
  }
  const rows = [...grouped.values()].sort((a, b) => (a.organization ?? "").localeCompare(b.organization ?? "") || (a.issue ?? "~").localeCompare(b.issue ?? "~"));
  return {
    range, timezone: range.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone, policy, rows, intervals: clipped, elapsedMs: elapsed(clipped),
    totalMs: rows.filter((row) => row.issue).reduce((sum, row) => sum + row.total, 0),
    unassignedMs: rows.filter((row) => !row.issue).reduce((sum, row) => sum + row.total, 0),
    reviewCount: clipped.filter((interval) => !interval.excluded && (!interval.issue || interval.quality === "estimated" || interval.confidence === "medium")).length,
  };
}

export function duration(ms: number): string {
  const minutes = Math.round(ms / 60000);
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
}

export function csv(report: Report): string {
  const field = (value: string | number | undefined): string => `"${String(value ?? "").replace(/^([=+@-])/, "'$1").replace(/"/g, '""')}"`;
  return ["organization,project,issue,human_seconds,ai_seconds,waiting_seconds,subagent_seconds,total_seconds", ...report.rows.map((row) => [row.organization, row.project, row.issue, row.human / 1000, row.ai / 1000, row.waiting / 1000, row.subagent / 1000, row.total / 1000].map(field).join(","))].join("\n") + "\n";
}
