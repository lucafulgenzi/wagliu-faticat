import { createHash, randomUUID } from "node:crypto";
import { resolve, posix } from "node:path";
import { editConfig, loadConfig, saveConfig, validateConfig } from "../core/config.js";
import type { Paths } from "../core/config.js";
import { reconstruct } from "../core/intervals.js";
import { applyCorrections, assignment, computeReport, isWholeIgnore, period, projectName } from "../core/report.js";
import type { ActivityKind, Assignment, Correction, Interval, Range, ResolvedInterval, SessionAssignment } from "../core/types.js";
import type { AttributionPolicy, Report } from "../core/report.js";
import type { Store } from "../storage/store.js";
import type { Request } from "./ipc.js";
import { drain, purgeQueue, queueStatus } from "./queue.js";
import { reconcileTranscripts } from "../collectors/transcripts.js";
import type { TranscriptLocations, TranscriptReplay } from "../collectors/transcripts.js";

function object(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Expected request data");
  return input as Record<string, unknown>;
}
function string(value: unknown): string { if (typeof value !== "string" || !value.trim() || value.length > 4096) throw new Error("Expected non-empty text"); return value; }
function numeric(value: unknown): number { if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > 8_640_000_000_000_000) throw new Error("Invalid timestamp"); return value; }
function range(input: unknown): Range {
  const data = object(input);
  const start = numeric(data.start);
  const end = numeric(data.end);
  if (end <= start) throw new Error("End must be after start");
  const timezone = typeof data.timezone === "string" ? data.timezone : undefined;
  if (timezone) new Intl.DateTimeFormat("en", { timeZone: timezone });
  return { start, end, timezone };
}
function prefix(value: unknown): string {
  if (value === undefined || value === "" || value === ".") return "";
  const normalized = posix.normalize(string(value)).replace(/\/$/, "");
  if (normalized.startsWith("/") || normalized === ".." || normalized.startsWith("../")) throw new Error("Project path must be relative to repository");
  return normalized;
}
function readAssignment(input: unknown): Assignment {
  const data = object(input);
  const value = (key: string): string | undefined => data[key] === undefined || data[key] === null ? undefined : string(data[key]);
  return assignment({ issue: value("issue"), project: value("project"), organization: value("organization") });
}

function mergeAssignment(previous: Assignment, change: Assignment): Assignment {
  return {
    issue: change.issue || change.project ? change.issue : previous.issue,
    project: change.issue || change.project ? change.project : previous.project,
    organization: change.organization ?? previous.organization,
  };
}

function eventId(intervalId: string): string {
  const separator = intervalId.lastIndexOf(":");
  return separator < 0 ? intervalId : intervalId.slice(0, separator);
}

type CorrectionTarget = { raw: Interval; automatic: ResolvedInterval; effective: ResolvedInterval; edits: Correction[]; ignored: boolean; segment?: { interval: ResolvedInterval; index?: number } };
type Attribution = Pick<ResolvedInterval, "issue" | "project" | "organization" | "confidence" | "projectId"> & { projectName?: string; relatedIssues?: string[] };
export type ReplayResult = {
  dryRun: boolean; range: Range; agent: string; session?: string; eligible: number; applied: number; planId: string;
  changes: { id: string; source: Interval["source"]; sessionId: string; start: number; end: number; durationMs: number; kind: ActivityKind; selected: boolean; before: Attribution; after: Attribution }[];
  summary: { affectedSessions: number; resolved: number; reassigned: number; removed: number; metadataOnly: number; newlyAssignedMs: number };
  transcripts?: Omit<TranscriptReplay, "hints">;
  before: Pick<Report, "totalMs" | "unassignedMs" | "elapsedMs" | "selectedElapsedMs" | "cumulativeMs" | "rows">;
  after: Pick<Report, "totalMs" | "unassignedMs" | "elapsedMs" | "selectedElapsedMs" | "cumulativeMs" | "rows">;
};

function historicalRange(intervals: Interval[]): Range {
  if (!intervals.length) return period("today");
  let start = intervals[0]!.start;
  let end = intervals[0]!.end;
  for (const interval of intervals) {
    start = Math.min(start, interval.start);
    end = Math.max(end, interval.end);
  }
  return { start, end, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone };
}

function summarizeReplay(changes: ReplayResult["changes"]): ReplayResult["summary"] {
  const affected = new Set<string>();
  const summary = { affectedSessions: 0, resolved: 0, reassigned: 0, removed: 0, metadataOnly: 0, newlyAssignedMs: 0 };
  for (const change of changes) {
    affected.add(JSON.stringify([change.source, change.sessionId]));
    if (!change.before.issue && change.after.issue) {
      summary.resolved++;
      if (change.selected) summary.newlyAssignedMs += change.durationMs;
    } else if (change.before.issue && !change.after.issue) summary.removed++;
    else if (change.before.issue !== change.after.issue) summary.reassigned++;
    else summary.metadataOnly++;
  }
  summary.affectedSessions = affected.size;
  return summary;
}

/** Older long-lived MCP clients perform project grouping locally using the repository field. */
function clientReport(report: Report, native: boolean): Report {
  if (native) return report;
  return {
    ...report,
    intervals: report.intervals.map((item) => item.projectId ? {
      ...item,
      observedRepository: item.repository,
      observedWorktree: item.worktree,
      repository: item.projectId,
      worktree: item.projectId,
    } : item),
  };
}

export class Service {
  constructor(private readonly store: Store, private readonly location: Paths, private readonly desktopStatus: () => string = () => "unavailable", private readonly transcriptLocations?: TranscriptLocations) {}

  private activities(time?: Range): Interval[] {
    const sampleSeconds = loadConfig(this.location).sampleSeconds;
    const padding = sampleSeconds * 2000;
    const events = this.store.events(time && { start: Math.max(0, time.start - padding), end: time.end + padding });
    const unique = new Map(events.map((event) => [event.id, event]));
    if (time) for (const [id, edits] of this.store.corrections()) {
      if (!edits.some((edit) => edit.mode === "adjust" && (edit.start ?? Infinity) < time.end && (edit.end ?? 0) > time.start)) continue;
      const sourceId = eventId(id);
      const at = this.store.eventTime(sourceId);
      if (at === undefined || unique.has(sourceId)) continue;
      for (const event of this.store.events({ start: Math.max(0, at - padding), end: at + padding })) unique.set(event.id, event);
    }
    const hints = this.store.transcriptHints();
    const reconstructed = reconstruct([...unique.values()], sampleSeconds).intervals.map((interval) => {
      const transcript = hints.get(interval.id);
      return transcript ? { ...interval, transcript } : interval;
    });
    return [...reconstructed, ...this.store.manual()];
  }
  private rawInterval(id: string): Interval {
    drain(this.location, this.store);
    const originalId = id.split("/")[0]!;
    const manual = this.store.manualInterval(originalId);
    if (manual) return manual;
    const time = this.store.eventTime(eventId(originalId));
    if (time === undefined) throw new Error("Interval not found");
    const intervals = this.activities({ start: time, end: time + 1 });
    const matching = intervals.filter((item) => item.id === originalId);
    if (matching.length !== 1) throw new Error(matching.length ? "Ambiguous interval ID" : "Interval not found");
    return matching[0]!;
  }
  private attributionPolicy(): AttributionPolicy {
    const { legacyThrough, replayed } = this.store.attributionState();
    return (interval) => legacyThrough === undefined || interval.start > legacyThrough || replayed.has(interval.id) || !["claude", "codex"].includes(interval.source);
  }
  private correctionTarget(id: string): CorrectionTarget {
    const raw = this.rawInterval(id);
    const rules = this.store.rules();
    const assignments = this.store.sessionAssignments();
    const policy = this.attributionPolicy();
    const automatic = applyCorrections([raw], rules, new Map(), assignments, policy)[0]!;
    const saved = this.store.corrections().get(raw.id) ?? [];
    const ignored = saved.some(isWholeIgnore);
    let edits = saved.filter((edit) => !isWholeIgnore(edit));
    if (ignored && !edits.length) {
      // Older versions replaced corrections when ignoring an activity. Recover the previous revision.
      edits = this.store.correctionHistory(raw.id).find((revision) => !revision.some(isWholeIgnore)) ?? [];
      const marker = saved.find(isWholeIgnore)!;
      if (marker.issue || marker.project || marker.organization) {
        const previous = edits.length === 1 ? edits[0] : undefined;
        edits = [{ ...previous, ...mergeAssignment(previous ?? automatic, marker) }];
      }
    }
    const adjustment = edits[0]?.mode === "adjust" ? edits[0] : undefined;
    const effective = adjustment ? applyCorrections([raw], rules, new Map([[raw.id, [adjustment]]]), assignments, policy)[0]! : automatic;
    if (id === raw.id) return { raw, automatic, effective, edits, ignored };
    const visible = applyCorrections([raw], rules, new Map([[raw.id, saved]]), assignments, policy).find((item) => item.id === id);
    if (!visible) throw new Error("Interval segment not found; refresh the report");
    const suffix = id.slice(raw.id.length + 1);
    const index = /^\d+$/.test(suffix) ? Number(suffix) + Number(Boolean(adjustment)) : undefined;
    return { raw, automatic, effective, edits, ignored, segment: { interval: visible, index } };
  }
  private saveCorrection(target: CorrectionTarget, edits: Correction[], ignored = target.ignored): void {
    this.store.correct(target.raw.id, ignored ? [...edits, { mode: "ignore" }] : edits);
  }
  private replaceSegment(target: CorrectionTarget, replacement: Correction[]): void {
    const segment = target.segment!;
    const edits = [...target.edits];
    if (segment.index === undefined) edits.push(...replacement);
    else edits.splice(segment.index, 1, ...replacement);
    const adjustment = edits[0]?.mode === "adjust" ? edits.shift() : undefined;
    edits.sort((a, b) => (a.start ?? target.effective.start) - (b.start ?? target.effective.start));
    this.saveCorrection(target, adjustment ? [adjustment, ...edits] : edits);
  }
  private report(time: Range) {
    drain(this.location, this.store);
    return computeReport(applyCorrections(this.activities(time), this.store.rules(), this.store.corrections(), this.store.sessionAssignments(), this.attributionPolicy()), time, loadConfig(this.location).policy);
  }

  private replay(input: unknown, apply: boolean, checked = false): ReplayResult {
    const data = object(input);
    if (data.all !== undefined && typeof data.all !== "boolean") throw new Error("Invalid all-history option");
    if (data.transcripts !== undefined && typeof data.transcripts !== "boolean") throw new Error("Invalid transcript replay option");
    if (data.all && data.range !== undefined) throw new Error("Choose all history or a date period");
    const requested = data.all ? undefined : range(data.range);
    const agent = data.agent ?? "all";
    if (agent !== "all" && agent !== "claude" && agent !== "codex") throw new Error("Choose claude, codex or all");
    const session = data.session === undefined ? undefined : string(data.session);
    const expected = checked ? string(data.expect) : undefined;
    if (expected !== undefined && !/^[a-f0-9]{64}$/.test(expected)) throw new Error("Expected a replay plan ID from a dry-run");
    if (apply) drain(this.location, this.store);
    const intervals = this.activities(requested).filter((item) => (item.source === "claude" || item.source === "codex") && (agent === "all" || item.source === agent) && (!session || item.session === session));
    const rules = this.store.rules();
    const corrections = this.store.corrections();
    const assignments = this.store.sessionAssignments();
    const counting = loadConfig(this.location).policy;
    const current = this.attributionPolicy();
    const original = applyCorrections(intervals, rules, corrections, assignments, current);
    const time = requested ?? historicalRange(original);
    const before = computeReport(original, time, counting);
    const visible = new Set(before.intervals.map((item) => item.id.split("/")[0]!));
    const eligible = new Set(intervals.filter((item) => visible.has(item.id) && !current(item)).map((item) => item.id));
    const transcriptReplay = data.transcripts ? reconcileTranscripts(intervals.filter((item) => visible.has(item.id)), time, this.transcriptLocations) : undefined;
    const savedHints = new Map(intervals.map((item) => [item.id, item.transcript]));
    const hints = new Map([...transcriptReplay?.hints ?? []].filter(([id, hint]) => JSON.stringify(hint) !== JSON.stringify(savedHints.get(id))));
    const proposed = intervals.map((item) => hints.has(item.id) ? { ...item, transcript: hints.get(item.id) } : item);
    const after = computeReport(applyCorrections(proposed, rules, corrections, assignments, (item) => current(item) || eligible.has(item.id) || hints.has(item.id)), time, counting);
    const previous = new Map(before.intervals.map((item) => [item.id, item]));
    const fields = (item: ResolvedInterval) => ({ issue: item.issue, project: item.project, organization: item.organization, confidence: item.confidence, projectId: item.projectId, projectName: projectName(item), relatedIssues: item.transcript?.relatedIssues });
    const changes = after.intervals.flatMap((item) => {
      const old = previous.get(item.id);
      if (!old || JSON.stringify(fields(old)) === JSON.stringify(fields(item))) return [];
      return [{ id: item.id, source: item.source, sessionId: item.session, start: item.start, end: item.end, durationMs: item.end - item.start, kind: item.kind, selected: item.selected, before: fields(old), after: fields(item) }];
    });
    // Hash only the historical plan so unrelated new activity does not invalidate an all-history preview.
    const planId = createHash("sha256").update(JSON.stringify({ scope: requested ?? "all", agent, session, eligible: [...eligible].sort(), hints: [...hints].sort(([a], [b]) => a.localeCompare(b)), changes })).digest("hex");
    if (expected !== undefined && expected !== planId) throw new Error("Replay preview changed; run a new dry-run before applying");
    const summary = (report: Report) => ({ totalMs: report.totalMs, unassignedMs: report.unassignedMs, elapsedMs: report.elapsedMs, selectedElapsedMs: report.selectedElapsedMs, cumulativeMs: report.cumulativeMs, rows: report.rows });
    const affected = new Set([...eligible, ...hints.keys()]);
    const applied = apply ? this.store.markAttributionReplayed([...eligible], hints) : 0;
    const transcripts = transcriptReplay && { sessions: transcriptReplay.sessions, matchedSessions: transcriptReplay.matchedSessions, matchedIntervals: transcriptReplay.matchedIntervals, matchedMs: transcriptReplay.matchedMs, transcriptMs: transcriptReplay.transcriptMs, overlapMs: transcriptReplay.overlapMs };
    return { dryRun: !apply, range: time, agent, session, eligible: affected.size, applied, planId, changes, summary: summarizeReplay(changes), transcripts, before: summary(before), after: summary(after) };
  }

  handle(message: Request): unknown {
    switch (message.action) {
      case "ping": return { running: true };
      case "ingest": return { inserted: this.store.ingest(message.data) };
      case "status": {
        drain(this.location, this.store);
        const config = loadConfig(this.location);
        const active = reconstruct(this.store.events({ start: Date.now() - 7 * 86400000, end: Date.now() }), config.sampleSeconds).active.map((item) => ({ ...item, stale: Date.now() - item.lastAt > 600000 }));
        return { running: true, config, desktop: this.desktopStatus(), active, queue: queueStatus(this.location), database: this.location.database };
      }
      case "sessions.list": {
        drain(this.location, this.store);
        const data = object(message.data);
        const limit = data.limit === undefined ? 50 : numeric(data.limit);
        const offset = data.offset === undefined ? 0 : numeric(data.offset);
        if (limit < 1 || limit > 100) throw new Error("Limit must be between 1 and 100");
        return this.store.sessions(range(data.range), limit, offset);
      }
      case "session.assign": case "session.clear": {
        drain(this.location, this.store);
        const data = object(message.data);
        const source = data.source;
        if (source !== "claude" && source !== "codex") throw new Error("Expected claude or codex session source");
        const sessionId = string(data.sessionId);
        if (!this.store.sessionExists(source, sessionId) && !(message.action === "session.clear" && this.store.sessionAssignments().has(`${source}:${sessionId}`))) throw new Error("Session not found");
        const assigned = message.action === "session.clear" ? null : readAssignment(data.assignment);
        if (assigned && !assigned.issue && !assigned.project) throw new Error("Provide issue or project");
        const value: SessionAssignment | null = assigned && { source, sessionId, ...assigned };
        this.store.setSessionAssignment(source, sessionId, value);
        return { source, sessionId, assignment: value };
      }
      case "report": return clientReport(this.report(range(message.data)), object(message.data).projection === "native");
      case "replay.preview": return this.replay(message.data, false);
      case "replay.apply": return this.replay(message.data, true);
      case "replay.applyChecked": return this.replay(message.data, true, true);
      case "approved": return this.store.approval(range(message.data)) ?? null;
      case "approve": {
        const time = range(message.data);
        const report = this.report(time);
        return { id: this.store.approve(time, report), report };
      }
      case "assign": {
        const data = object(message.data);
        const target = this.correctionTarget(string(data.id));
        const edit = readAssignment(data.assignment);
        if (!edit.issue && !edit.project && !edit.organization) throw new Error("Provide issue, project or organization");
        if (target.segment) {
          const previous = target.segment.index === undefined ? undefined : target.edits[target.segment.index];
          this.replaceSegment(target, [{ ...previous, ...mergeAssignment(target.segment.interval, edit), start: previous?.start ?? target.segment.interval.start, end: previous?.end ?? target.segment.interval.end }]);
        } else {
          const previous = target.edits.length === 1 || target.edits[0]?.mode === "adjust" ? target.edits[0] : undefined;
          this.saveCorrection(target, [{ ...previous, ...mergeAssignment(previous ?? target.automatic, edit) }]);
        }
        return { id: target.segment?.interval.id ?? target.raw.id, assignment: edit };
      }
      case "edit": {
        const data = object(message.data);
        const target = this.correctionTarget(string(data.id));
        const interval = target.segment?.interval ?? target.effective;
        const firstEdit = target.edits[0];
        const baseEdit = firstEdit?.mode === "adjust" ? firstEdit : undefined;
        const unbounded = firstEdit && target.edits.length === 1 && firstEdit.start === undefined && firstEdit.end === undefined ? firstEdit : undefined;
        const preferred = target.segment ? (target.segment.index === undefined ? undefined : target.edits[target.segment.index]) : baseEdit ?? unbounded;
        const original = target.segment?.interval ?? target.automatic;
        const start = data.start === undefined ? (target.segment ? interval.start : preferred?.start ?? interval.start) : numeric(data.start);
        const end = data.end === undefined ? (target.segment ? interval.end : preferred?.end ?? interval.end) : numeric(data.end);
        if (end <= start) throw new Error("End must be after start");
        const edit: Correction = { ...assignment(preferred && (preferred.issue || preferred.project) ? preferred : original), mode: "adjust", start, end };
        if (target.segment) {
          if (start < target.effective.start || end > target.effective.end || target.edits.some((other, index) => other.mode !== "adjust" && index !== target.segment?.index && (other.start ?? target.effective.start) < end && (other.end ?? target.effective.end) > start)) throw new Error("Edited segment overlaps another segment or exceeds the original interval");
          this.replaceSegment(target, [{ ...edit, mode: preferred?.mode === "ignore" ? "ignore" : undefined }]);
        } else {
          const segments = baseEdit ? target.edits.slice(1) : target.edits.filter((entry) => entry.start !== undefined || entry.end !== undefined);
          this.saveCorrection(target, [edit, ...segments]);
        }
        return { id: interval.id, ...edit };
      }
      case "ignore": {
        const target = this.correctionTarget(string(object(message.data).id));
        if (target.segment && !target.ignored) {
          const previous = target.segment.index === undefined ? undefined : target.edits[target.segment.index];
          this.replaceSegment(target, [{ ...previous, start: previous?.start ?? target.segment.interval.start, end: previous?.end ?? target.segment.interval.end, mode: "ignore" }]);
        } else if (!target.ignored) this.saveCorrection(target, target.edits, true);
        return { id: target.segment?.interval.id ?? target.raw.id, ignored: true };
      }
      case "restore": {
        const target = this.correctionTarget(string(object(message.data).id));
        if (target.segment) {
          if (target.ignored) throw new Error("Restore the original interval before restoring an individual segment");
          const previous = target.segment.index === undefined ? undefined : target.edits[target.segment.index];
          if (previous?.mode === "ignore" && (previous.issue || previous.project || previous.organization)) this.replaceSegment(target, [{ ...previous, mode: undefined }]);
          else this.replaceSegment(target, []);
        } else {
          const single = target.edits.length === 1 ? target.edits[0] : undefined;
          const restored = target.ignored ? target.edits : single?.mode === "ignore" && (single.issue || single.project || single.organization) ? [{ ...single, mode: undefined }] : [];
          this.saveCorrection(target, restored, false);
        }
        return { id: target.segment?.interval.id ?? target.raw.id, restored: true };
      }
      case "split": {
        const data = object(message.data);
        const target = this.correctionTarget(string(data.id));
        const interval = target.segment?.interval ?? target.effective;
        const at = numeric(data.at);
        if (at <= interval.start || at >= interval.end) throw new Error("Split point must be inside interval");
        const first: Correction = { ...mergeAssignment(interval, readAssignment(data.first)), start: interval.start, end: at };
        const second: Correction = { ...mergeAssignment(interval, readAssignment(data.second)), start: at, end: interval.end };
        if (target.segment) {
          const mode = target.segment.index === undefined ? undefined : target.edits[target.segment.index]?.mode;
          this.replaceSegment(target, [{ ...first, mode }, { ...second, mode }]);
        } else {
          const adjustment = target.edits[0]?.mode === "adjust" ? target.edits[0] : undefined;
          this.saveCorrection(target, adjustment ? [adjustment, first, second] : [first, second]);
        }
        return { id: interval.id, segments: [first, second] };
      }
      case "add": {
        const data = object(message.data);
        const time = range(data);
        const assigned = readAssignment(data.assignment);
        const kind = data.kind ?? "human";
        if (typeof kind !== "string" || !["human", "ai", "waiting", "subagent"].includes(kind)) throw new Error("Invalid activity kind");
        const interval: Interval = { ...time, id: randomUUID(), kind: kind as ActivityKind, source: "manual", session: "manual", actor: "manual", candidates: [], quality: "manual", eventIds: [] };
        this.store.addManual(interval, assigned);
        return interval;
      }
      case "projects": {
        const corrections = this.store.corrections();
        const rules = this.store.rules();
        const mapped = new Set(rules.map((rule) => rule.repository));
        const suggestions = new Map<string, { repository: string; project: string; count: number }>();
        for (const interval of this.activities()) {
          const repository = interval.repository ?? interval.worktree;
          if (!repository || mapped.has(repository)) continue;
          const entries = corrections.get(interval.id);
          const projects = new Set(entries?.map((edit) => edit.project).filter((value): value is string => Boolean(value)));
          for (const project of projects) {
            const key = `${repository}:${project}`;
            const item = suggestions.get(key) ?? { repository, project, count: 0 };
            item.count++;
            suggestions.set(key, item);
          }
        }
        return { rules, suggestions: [...suggestions.values()].filter((item) => item.count >= 2) };
      }
      case "project.set": {
        const data = object(message.data);
        const assigned = readAssignment(data);
        if (!assigned.project) throw new Error("Project required");
        const rule = { repository: resolve(string(data.repository)), pathPrefix: prefix(data.pathPrefix), project: assigned.project, organization: assigned.organization };
        this.store.setRule(rule);
        return rule;
      }
      case "project.remove": { const data = object(message.data); this.store.removeRule(resolve(string(data.repository)), prefix(data.pathPrefix)); return true; }
      case "config.get": return loadConfig(this.location);
      case "config.set": case "config.update": {
        const original = loadConfig(this.location);
        let updated = message.data;
        if (message.action === "config.update") {
          const data = object(message.data);
          if (typeof data.key !== "string" || typeof data.value !== "string") throw new Error("Expected configuration key and value");
          // Read, modify and persist under the existing single-writer coordination.
          updated = editConfig(original, data.key, data.value);
        }
        const config = validateConfig(updated);
        if (!original.paused && config.paused) {
          drain(this.location, this.store);
          this.store.ingest({ id: randomUUID(), version: 1, source: "desktop", type: "monitor.paused", at: Date.now(), session: "control", candidates: [] });
        }
        saveConfig(this.location, config);
        return config;
      }
      case "prune": {
        const days = loadConfig(this.location).retentionDays;
        return { removed: days === null ? 0 : this.store.prune(Date.now() - days * 86400000), retentionDays: days };
      }
      case "backup": {
        const destination = resolve(string(object(message.data).destination));
        drain(this.location, this.store);
        this.store.backup(destination);
        return { destination };
      }
      case "purge": {
        if (object(message.data).all !== true) throw new Error("Use purge --all to explicitly remove local history");
        this.store.purge();
        purgeQueue(this.location);
        return true;
      }
      default: throw new Error(`Unknown action: ${message.action}`);
    }
  }
}
