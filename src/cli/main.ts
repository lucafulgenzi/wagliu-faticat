#!/usr/bin/env node
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { loadConfig, paths } from "../core/config.js";
import type { Config } from "../core/config.js";
import { computeReport, csv, duration, period, projectName } from "../core/report.js";
import type { Report } from "../core/report.js";
import { normalizeHook, installHooks } from "../collectors/hooks.js";
import type { AgentSource } from "../collectors/hooks.js";
import { gitContext } from "../collectors/git.js";
import { deliver } from "../daemon/queue.js";
import { ensureSupervisor } from "../daemon/supervisor.js";
import { recoveryStatus } from "../daemon/coordination.js";
import { callService as call, daemonStatus } from "../daemon/client.js";
import { runDaemon, startDaemon, stopDaemon, supervise, setRecoveryIntent } from "../daemon/main.js";
import { APP_VERSION } from "../core/runtime.js";
import { startup } from "./startup.js";
import { watch } from "./watch.js";
import type { ReplayResult } from "../daemon/service.js";

const cli = fileURLToPath(import.meta.url);
const help = `wagliu-faticat ${APP_VERSION} — local AI-aware time tracking

Usage:
  wagliu-faticat setup [--agent claude|codex|all] [--no-start] [--autostart]
  wagliu-faticat daemon start|stop|run
  wagliu-faticat startup install|remove
  wagliu-faticat hooks install|remove claude|codex|all
  wagliu-faticat status [--json]
  wagliu-faticat watch [--interval SECONDS] [--count N] [--by-project] [--json]
  wagliu-faticat sessions [--period today|week|month] [--date YYYY-MM-DD]
  wagliu-faticat session assign|clear <claude|codex> <session-id> [--issue APP-123] [--project APP] [--organization NAME]
  wagliu-faticat mcp [--read-only]
  wagliu-faticat mcp config [--read-only]
  wagliu-faticat doctor [--json]
  wagliu-faticat today|week|month [--date YYYY-MM-DD] [--approved] [--by-project] [--json]
  wagliu-faticat review [--period today|week|month] [--date YYYY-MM-DD] [--all] [--json]
  wagliu-faticat replay [--dry-run | --apply [--expect PLAN_ID]] [--all | --period today|week|month] [--date YYYY-MM-DD] [--agent claude|codex|all] [--session SESSION_ID] [--json]
  wagliu-faticat approve [--period today|week|month] [--date YYYY-MM-DD]
  wagliu-faticat export [--period today|week|month] [--date YYYY-MM-DD] [--format csv|json] [--approved] [--by-project]
  wagliu-faticat assign <interval-id> [--issue APP-123] [--project APP] [--organization NAME]
  wagliu-faticat edit <interval-id> [--start TIMESTAMP] [--end TIMESTAMP]
  wagliu-faticat ignore|restore <interval-id>
  wagliu-faticat split <interval-id> --at TIMESTAMP --first APP-123 --second APP-456
  wagliu-faticat add --start TIMESTAMP --end TIMESTAMP [--issue APP-123] [--project APP] [--kind human|ai|waiting|subagent]
  wagliu-faticat projects [set <repository> <project> [--path SUBDIRECTORY] [--organization NAME] | remove <repository> [--path SUBDIRECTORY]]
  wagliu-faticat config [set <key> <value>]
  wagliu-faticat pause|resume
  wagliu-faticat retention [unlimited|DAYS]
  wagliu-faticat prune
  wagliu-faticat backup <destination.sqlite>
  wagliu-faticat purge --all

CLI uses local time for date periods and accepts ISO timestamps with or without an offset.
All data remains local. Retention is unlimited by default.
`;
const json = (value: unknown) => console.log(JSON.stringify(value, null, 2));
function required(value: string | undefined, label: string): string { if (!value) throw new Error(`${label} required`); return value; }
function timestamp(value: string | undefined): number { const ms = Date.parse(required(value, "Timestamp")); if (!Number.isFinite(ms)) throw new Error("Invalid timestamp"); return ms; }
function agentSources(value: string): AgentSource[] {
  if (value === "all") return ["claude", "codex"];
  if (value === "claude" || value === "codex") return [value];
  throw new Error("Choose claude, codex or all");
}
function showReport(report: Report): void {
  console.log(`Period: ${new Date(report.range.start).toLocaleDateString()} – ${new Date(report.range.end - 1).toLocaleDateString()}`);
  console.table(report.rows.map((row) => ({ organization: row.organization ?? "—", project: row.project ?? row.projectName ?? "—", issue: row.issue ?? "—", human: duration(row.human), ai: duration(row.ai), waiting: duration(row.waiting), subagent: duration(row.subagent), total: duration(row.total) })));
  console.log(`Assigned: ${duration(report.totalMs)}  |  Unassigned: ${duration(report.unassignedMs)}  |  Elapsed: ${duration(report.elapsedMs)}  |  Review: ${report.reviewCount}`);
}
function showReview(report: Report, includeAll: boolean): void {
  const intervals = includeAll ? report.intervals : report.intervals.filter((item) => !item.excluded && (!item.issue || item.quality === "estimated" || item.confidence === "medium"));
  if (!intervals.length) { console.log("No activities need review. Use --all to inspect every interval."); return; }
  console.table(intervals.map((item) => ({ id: item.id, start: new Date(item.start).toLocaleString(), end: new Date(item.end).toLocaleString(), project: item.project ?? projectName(item) ?? "—", issue: item.issue ?? "—", kind: item.kind, source: item.source, duration: duration(item.end - item.start), confidence: item.confidence, quality: item.quality, included: item.selected, candidates: item.candidates.map((candidate) => `${candidate.key}(${candidate.source})`).join(", ") })));
}

async function hook(args: string[]): Promise<void> {
  const provider = args[0];
  let input: unknown;
  try {
    if (provider !== "claude" && provider !== "codex") return;
    // Never print or persist the original hook payload. Cap input before parsing.
    process.stdin.setEncoding("utf8");
    let body = "";
    let size = 0;
    for await (const chunk of process.stdin) {
      size += Buffer.byteLength(chunk);
      if (size > 8 * 1024 * 1024) return;
      body += chunk.toString();
    }
    input = JSON.parse(body);
    const location = paths();
    const event = normalizeHook(provider, input, loadConfig(location));
    if (event && !await deliver(location, event)) ensureSupervisor(location, cli);
  } catch { /* tracking must never interrupt the coding agent */ }
  finally { if (provider === "codex") process.stdout.write("{}\n"); }
}


function editConfig(config: Config, key: string, value: string): Config {
  if (["paused", "monitorHuman", "activityWatch"].includes(key)) {
    if (!["true", "false"].includes(value)) throw new Error("Use true or false");
    return { ...config, [key]: value === "true" };
  }
  if (["idleSeconds", "sampleSeconds", "retentionDays"].includes(key)) return { ...config, [key]: key === "retentionDays" && value === "unlimited" ? null : Number(value) };
  if (["excludedPaths", "excludedApps"].includes(key)) return { ...config, [key]: JSON.parse(value) };
  if (/^policy\.(human|ai|waiting|subagent)$/.test(key)) {
    if (!["true", "false"].includes(value)) throw new Error("Use true or false");
    return { ...config, policy: { ...config.policy, [key.split(".")[1]!]: value === "true" } };
  }
  throw new Error(`Unknown configuration key: ${key}`);
}

async function main(args: string[]): Promise<void> {
  if (args[0] === "hook") { await hook(args.slice(1)); return; }
  if (!args.length || args[0] === "help" || args.includes("--help")) { console.log(help); return; }
  if (args[0] === "--version") { console.log(APP_VERSION); return; }
  const { positionals, values } = parseArgs({ args, allowPositionals: true, options: {
    date: { type: "string" }, period: { type: "string" }, json: { type: "boolean" }, approved: { type: "boolean" },
    format: { type: "string", default: "csv" }, issue: { type: "string" }, project: { type: "string" }, organization: { type: "string" },
    at: { type: "string" }, first: { type: "string" }, second: { type: "string" }, start: { type: "string" }, end: { type: "string" },
    interval: { type: "string" }, count: { type: "string" }, "by-project": { type: "boolean" }, "dry-run": { type: "boolean" }, apply: { type: "boolean" }, session: { type: "string" }, expect: { type: "string" },
    agent: { type: "string" }, path: { type: "string" }, kind: { type: "string" }, "no-start": { type: "boolean" }, autostart: { type: "boolean" }, "read-only": { type: "boolean" }, all: { type: "boolean" },
  } });
  const [command, sub, third, fourth] = positionals;
  const location = paths();
  const timeRange = (name = values.period ?? "today"): ReturnType<typeof period> => {
    if (name !== "today" && name !== "week" && name !== "month") throw new Error("Choose today, week or month");
    return period(name, values.date);
  };
  const assigned = { issue: values.issue, project: values.project, organization: values.organization };
  switch (command) {
    case "daemon":
      if (sub === "run") await supervise(location, cli, setRecoveryIntent(location, true).generation);
      else if (sub === "service") { const state = recoveryStatus(location); if (state.desired) await supervise(location, cli, state.generation); }
      else if (sub === "supervise" || sub === "worker") {
        const generation = Number(third);
        if (!Number.isSafeInteger(generation) || generation < 1) throw new Error("Invalid daemon generation");
        if (sub === "supervise") await supervise(location, cli, generation);
        else await runDaemon(location, cli, generation);
      }
      else if (sub === "start") { await startDaemon(location, cli); console.log("Daemon running"); }
      else if (sub === "stop") { await stopDaemon(location); console.log("Daemon stopped"); }
      else throw new Error("Choose daemon start, stop or run");
      return;
    case "startup":
      if (sub !== "install" && sub !== "remove") throw new Error("Choose startup install or remove");
      console.log(startup(location, cli, sub === "remove"));
      if (sub === "install") setRecoveryIntent(location, true);
      return;
    case "setup": {
      const available = (["claude", "codex"] as AgentSource[]).filter((source) => spawnSync(source, ["--version"], { timeout: 2000, stdio: "ignore" }).status === 0);
      const sources = values.agent ? agentSources(values.agent) : available;
      for (const source of sources) json({ source, ...installHooks(source, location, cli) });
      if (!sources.length) console.log("No agent detected. Install integrations later using hooks install.");
      if (sources.includes("codex")) console.log("Review and trust the new Codex hooks using /hooks in Codex.");
      if (values.autostart) { console.log(startup(location, cli, false)); setRecoveryIntent(location, true); }
      if (!values["no-start"]) await startDaemon(location, cli);
      return;
    }
    case "hooks":
      if (sub !== "install" && sub !== "remove") throw new Error("Choose hooks install or remove");
      for (const source of agentSources(required(third, "Agent"))) json({ source, ...installHooks(source, location, cli, sub === "remove") });
      if (sub === "install" && third !== "claude") console.log("Review and trust the new Codex hooks using /hooks in Codex.");
      return;
    case "status": json(await daemonStatus(location)); return;
    case "watch": await watch(location, { interval: values.interval, count: values.count, json: values.json, byProject: values["by-project"] }); return;
    case "mcp": {
      const { serveMcp, mcpConfiguration } = await import("../mcp/server.js");
      if (sub === "config") json({ mcpServers: { "wagliu-faticat": mcpConfiguration(location, cli, values["read-only"]) } });
      else if (!sub) await serveMcp(location, values["read-only"]);
      else throw new Error("Choose mcp or mcp config");
      return;
    }
    case "sessions": json(await call(location, "sessions.list", { range: timeRange(), limit: 100 })); return;
    case "session": {
      if (sub !== "assign" && sub !== "clear") throw new Error("Choose session assign or clear");
      const source = required(third, "Agent");
      const sessionId = required(fourth, "Session ID");
      json(await call(location, sub === "assign" ? "session.assign" : "session.clear", { source, sessionId, assignment: assigned }));
      return;
    }
    case "doctor": {
      const { diagnose } = await import("../diagnostics/doctor.js");
      const diagnosis = await diagnose(location);
      if (values.json) json(diagnosis);
      else console.table(diagnosis.checks);
      if (!diagnosis.ok) process.exitCode = 1;
      return;
    }
    case "replay": {
      if (values["dry-run"] && values.apply) throw new Error("Choose --dry-run or --apply");
      if (values.all && (values.period || values.date)) throw new Error("Choose --all or a date period");
      if (values.expect !== undefined && !values.apply) throw new Error("--expect requires --apply");
      const action = values.apply ? (values.expect === undefined ? "replay.apply" : "replay.applyChecked") : "replay.preview";
      const replay = await call(location, action, { all: values.all, range: values.all ? undefined : timeRange(), agent: values.agent, session: values.session, expect: values.expect }) as ReplayResult;
      if (values.json) json(replay);
      else {
        console.log(`${replay.dryRun ? "Preview" : "Applied"}: ${replay.eligible} eligible intervals, ${replay.changes.length} attribution changes, ${replay.applied} persisted`);
        if (replay.summary) {
          console.log(`${replay.summary.affectedSessions} affected sessions | New issue: ${replay.summary.resolved} | Reassigned: ${replay.summary.reassigned} | Removed issue: ${replay.summary.removed} | Metadata only: ${replay.summary.metadataOnly}`);
          console.log(`Newly assigned work: ${duration(replay.summary.newlyAssignedMs)}`);
        }
        if (replay.dryRun && replay.planId) console.log(`Replay plan: ${replay.planId}`);
        if (replay.changes.length) console.table(replay.changes.map((item) => ({
          source: item.source, start: new Date(item.start).toLocaleString(), duration: duration(item.durationMs),
          before: item.before.issue ?? item.before.project ?? "—", after: item.after.issue ?? item.after.project ?? "—", confidence: item.after.confidence,
        })));
        console.log(`Assigned: ${duration(replay.before.totalMs)} → ${duration(replay.after.totalMs)} | Unassigned: ${duration(replay.before.unassignedMs)} → ${duration(replay.after.unassignedMs)}`);
      }
      return;
    }
    case "today": case "week": case "month": case "review": case "export": {
      const range = timeRange(command === "review" || command === "export" ? values.period : command);
      const result = await call(location, values.approved ? "approved" : "report", range) as Report | { report: Report } | null;
      if (!result) throw new Error("No approved consuntivo for this period");
      const base = "report" in result ? result.report : result;
      const report = values["by-project"] ? computeReport(base.intervals, base.range, base.policy, "project") : base;
      if (command === "export") {
        if (values.format === "csv") process.stdout.write(csv(report));
        else if (values.format === "json") json(report);
        else throw new Error("Choose csv or json");
      } else if (values.json) json(report);
      else if (command === "review") showReview(report, values.all ?? false);
      else showReport(report);
      return;
    }
    case "approve": {
      const result = await call(location, "approve", timeRange()) as { id: number; report: Report };
      console.log(`Approved revision ${result.id}`);
      showReport(result.report); return;
    }
    case "assign": json(await call(location, "assign", { id: required(sub, "Interval ID"), assignment: assigned })); return;
    case "edit":
      if (!values.start && !values.end) throw new Error("Specify --start or --end");
      json(await call(location, "edit", { id: required(sub, "Interval ID"), start: values.start ? timestamp(values.start) : undefined, end: values.end ? timestamp(values.end) : undefined })); return;
    case "ignore": case "restore": json(await call(location, command, { id: required(sub, "Interval ID") })); return;
    case "split": json(await call(location, "split", { id: required(sub, "Interval ID"), at: timestamp(values.at), first: { issue: required(values.first, "First issue"), organization: values.organization }, second: { issue: required(values.second, "Second issue"), organization: values.organization } })); return;
    case "add": json(await call(location, "add", { start: timestamp(values.start), end: timestamp(values.end), assignment: assigned, kind: values.kind })); return;
    case "projects": {
      if (!sub) json(await call(location, "projects"));
      else {
        const repositoryPath = resolve(required(third, "Repository"));
        const context = gitContext(repositoryPath);
        const repository = context.repository ?? context.worktree ?? repositoryPath;
        if (sub === "set") json(await call(location, "project.set", { repository, project: required(fourth, "Project"), pathPrefix: values.path, organization: values.organization }));
        else if (sub === "remove") json(await call(location, "project.remove", { repository, pathPrefix: values.path }));
        else throw new Error("Choose projects set or remove");
      }
      return;
    }
    case "config": case "pause": case "resume": case "retention": {
      const config = await call(location, "config.get") as Config;
      if (command === "config" && !sub) json(config);
      else if (command === "retention" && !sub) json({ retentionDays: config.retentionDays, unlimited: config.retentionDays === null });
      else {
        const updated = command === "pause" || command === "resume" ? { ...config, paused: command === "pause" }
          : command === "retention" ? editConfig(config, "retentionDays", required(sub, "Retention"))
          : sub === "set" ? editConfig(config, required(third, "Config key"), required(fourth, "Config value")) : undefined;
        if (!updated) throw new Error("Use config set <key> <value>");
        json(await call(location, "config.set", updated));
      }
      return;
    }
    case "prune": json(await call(location, "prune")); return;
    case "backup": json(await call(location, "backup", { destination: required(sub, "Backup destination") })); return;
    case "purge": if (!values.all) throw new Error("Use purge --all to remove local history"); json(await call(location, "purge", { all: true })); return;
    default: throw new Error(`Unknown command: ${command}. Run wagliu-faticat --help`);
  }
}

main(process.argv.slice(2)).catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Unexpected error");
  process.exitCode = 1;
});
