import { randomUUID } from "node:crypto";
import { readdirSync, unlinkSync } from "node:fs";
import { resolve, join, posix } from "node:path";
import { loadConfig, saveConfig, validateConfig } from "../core/config.js";
import type { Paths } from "../core/config.js";
import { reconstruct } from "../core/intervals.js";
import { applyCorrections, assignment, computeReport } from "../core/report.js";
import type { ActivityKind, Assignment, Correction, Interval, Range, SessionAssignment } from "../core/types.js";
import type { Store } from "../storage/store.js";
import type { Request } from "./ipc.js";
import { drain } from "./queue.js";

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

export class Service {
  constructor(private readonly store: Store, private readonly location: Paths, private readonly desktopStatus: () => string = () => "unavailable") {}

  private activities(time?: Range): Interval[] {
    const sampleSeconds = loadConfig(this.location).sampleSeconds;
    const padding = sampleSeconds * 2000;
    const events = this.store.events(time && { start: Math.max(0, time.start - padding), end: time.end + padding });
    const unique = new Map(events.map((event) => [event.id, event]));
    if (time) for (const [id, edits] of this.store.corrections()) {
      if (!edits.some((edit) => edit.mode === "adjust" && (edit.start ?? Infinity) < time.end && (edit.end ?? 0) > time.start)) continue;
      const at = this.store.eventTime(id.split(":")[0]!);
      if (at === undefined || unique.has(id.split(":")[0]!)) continue;
      for (const event of this.store.events({ start: Math.max(0, at - padding), end: at + padding })) unique.set(event.id, event);
    }
    return [...reconstruct([...unique.values()], sampleSeconds).intervals, ...this.store.manual()];
  }
  private rawInterval(id: string): Interval {
    const originalId = id.split("/")[0]!;
    const time = this.store.eventTime(originalId.split(":")[0]!);
    const intervals = this.activities(time === undefined ? undefined : { start: time, end: time + 1 });
    const matching = intervals.filter((item) => item.id === originalId || item.id.startsWith(originalId));
    if (matching.length !== 1) throw new Error(matching.length ? "Ambiguous interval ID" : "Interval not found");
    return matching[0]!;
  }
  private report(time: Range) {
    drain(this.location, this.store);
    return computeReport(applyCorrections(this.activities(time), this.store.rules(), this.store.corrections(), this.store.sessionAssignments()), time, loadConfig(this.location).policy);
  }

  handle(message: Request): unknown {
    switch (message.action) {
      case "ping": return { running: true };
      case "ingest": return { inserted: this.store.ingest(message.data) };
      case "status": {
        drain(this.location, this.store);
        const config = loadConfig(this.location);
        const active = reconstruct(this.store.events({ start: Date.now() - 7 * 86400000, end: Date.now() }), config.sampleSeconds).active.map((item) => ({ ...item, stale: Date.now() - item.lastAt > 600000 }));
        return { running: true, config, desktop: this.desktopStatus(), active, database: this.location.database };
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
      case "report": return this.report(range(message.data));
      case "approved": return this.store.approval(range(message.data)) ?? null;
      case "approve": {
        const time = range(message.data);
        const report = this.report(time);
        return { id: this.store.approve(time, report), report };
      }
      case "assign": {
        const data = object(message.data);
        const interval = this.rawInterval(string(data.id));
        const edit = readAssignment(data.assignment);
        const previous = this.store.corrections().get(interval.id);
        const existing = previous?.length === 1 ? previous[0] : undefined;
        this.store.correct(interval.id, [{ ...existing, ...edit }]);
        return { id: interval.id, assignment: edit };
      }
      case "edit": {
        const data = object(message.data);
        const interval = this.rawInterval(string(data.id));
        const existing = this.store.corrections().get(interval.id);
        const preferred = existing?.length === 1 ? existing[0] : undefined;
        const original = applyCorrections([interval], this.store.rules(), new Map(), this.store.sessionAssignments())[0]!;
        const start = data.start === undefined ? preferred?.start ?? interval.start : numeric(data.start);
        const end = data.end === undefined ? preferred?.end ?? interval.end : numeric(data.end);
        if (end <= start) throw new Error("End must be after start");
        const edit: Correction = { ...assignment(preferred && (preferred.issue || preferred.project) ? preferred : original), mode: "adjust", start, end };
        this.store.correct(interval.id, [edit]);
        return { id: interval.id, ...edit };
      }
      case "ignore": {
        const interval = this.rawInterval(string(object(message.data).id));
        this.store.correct(interval.id, [{ mode: "ignore" }]);
        return { id: interval.id, ignored: true };
      }
      case "restore": {
        const interval = this.rawInterval(string(object(message.data).id));
        this.store.correct(interval.id, []);
        return { id: interval.id, restored: true };
      }
      case "split": {
        const data = object(message.data);
        const interval = this.rawInterval(string(data.id));
        const at = numeric(data.at);
        if (at <= interval.start || at >= interval.end) throw new Error("Split point must be inside interval");
        const first: Correction = { ...readAssignment(data.first), start: interval.start, end: at };
        const second: Correction = { ...readAssignment(data.second), start: at, end: interval.end };
        this.store.correct(interval.id, [first, second]);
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
        const suggestions = new Map<string, { repository: string; project: string; count: number }>();
        for (const interval of this.activities()) {
          if (!interval.repository || this.store.rules().some((rule) => rule.repository === interval.repository)) continue;
          const entries = corrections.get(interval.id);
          const projects = new Set(entries?.map((edit) => edit.project).filter((value): value is string => Boolean(value)));
          for (const project of projects) {
            const key = `${interval.repository}:${project}`;
            const item = suggestions.get(key) ?? { repository: interval.repository, project, count: 0 };
            item.count++;
            suggestions.set(key, item);
          }
        }
        return { rules: this.store.rules(), suggestions: [...suggestions.values()].filter((item) => item.count >= 2) };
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
      case "config.set": {
        const original = loadConfig(this.location);
        const config = validateConfig(message.data);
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
      case "backup": { const destination = resolve(string(object(message.data).destination)); this.store.backup(destination); return { destination }; }
      case "purge": {
        if (object(message.data).all !== true) throw new Error("Use purge --all to explicitly remove local history");
        this.store.purge();
        for (const file of readdirSync(this.location.queue)) if (file.endsWith(".json") || file.endsWith(".invalid")) {
          try { unlinkSync(join(this.location.queue, file)); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
        }
        return true;
      }
      default: throw new Error(`Unknown action: ${message.action}`);
    }
  }
}
