import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { computeReport, elapsed, period, projectName } from "../core/report.js";
import type { Report } from "../core/report.js";
import type { Paths } from "../core/config.js";
import { loadConfig } from "../core/config.js";
import type { ResolvedInterval, TrackedSession } from "../core/types.js";
import { APP_VERSION, invocation } from "../core/runtime.js";
import type { RecoveryStatus } from "../daemon/coordination.js";
import { callService, daemonStatus } from "../daemon/client.js";

const dateInput = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("Local calendar date (YYYY-MM-DD) anchoring the requested period");
const periodInput = {
  period: z.enum(["today", "week", "month"]).default("today"),
  date: dateInput,
};
const pagination = {
  limit: z.number().int().min(1).max(100).default(50),
  offset: z.number().int().min(0).max(100000).default(0),
};
const assignmentInput = {
  issue: z.string().regex(/^[A-Za-z][A-Za-z0-9]{1,39}-[1-9][0-9]{0,11}$/).optional(),
  project: z.string().regex(/^[A-Za-z][A-Za-z0-9]{1,39}$/).optional(),
  organization: z.string().trim().min(1).max(200).optional(),
};
const sessionInput = { source: z.enum(["claude", "codex"]), sessionId: z.string().min(1).max(256) };
const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const localWrite = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };

type ReportInput = { period: "today" | "week" | "month"; date?: string; approved?: boolean; issue?: string; organization?: string; groupBy?: "issue" | "project" };
type Approval = { id: number; approvedAt: number; report: Report };

function result(value: Record<string, unknown>) {
  // structuredContent lets clients consume data without parsing the fallback text.
  const structured = JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
  return { content: [{ type: "text" as const, text: JSON.stringify(structured) }], structuredContent: structured };
}

async function getReport(location: Paths, input: ReportInput): Promise<{ report: Report; approval?: { id: number; approvedAt: number } }> {
  const range = period(input.period, input.date);
  const data = await callService(location, input.approved ? "approved" : "report", { ...range, projection: "native" }) as Report | Approval | null;
  if (!data) throw new Error("No approved timesheet for this period. Request a draft or approve the period explicitly.");
  const approval = "report" in data ? { id: data.id, approvedAt: data.approvedAt } : undefined;
  const report = "report" in data ? data.report : data;
  const filtered = input.issue || input.organization || input.groupBy === "project" ? computeReport(report.intervals.filter((item) => (!input.issue || item.issue === input.issue.toUpperCase()) && (!input.organization || item.organization === input.organization)), report.range, report.policy, input.groupBy) : report;
  return { report: filtered, approval };
}

function summarize(report: Report, limit: number, offset: number): Record<string, unknown> {
  return {
    range: report.range, timezone: report.timezone, durationUnit: "milliseconds", policy: report.policy,
    totalMs: report.totalMs, unassignedMs: report.unassignedMs, cumulativeMs: report.cumulativeMs ?? report.totalMs + report.unassignedMs,
    elapsedMs: report.elapsedMs, selectedElapsedMs: report.selectedElapsedMs ?? elapsed(report.intervals.filter((item) => item.selected)), reviewCount: report.reviewCount,
    rows: report.rows.slice(offset, offset + limit).map((row) => ({
      issue: row.issue, project: row.project, organization: row.organization, projectName: row.projectName,
      humanMs: row.human, aiMs: row.ai, waitingMs: row.waiting, subagentMs: row.subagent, totalMs: row.total,
    })), totalRows: report.rows.length, offset,
    nextOffset: offset + limit < report.rows.length ? offset + limit : null,
  };
}

function visibleActivity(item: ResolvedInterval) {
  return {
    intervalId: item.id, source: item.source, sessionId: item.session, start: new Date(item.start).toISOString(), end: new Date(item.end).toISOString(),
    durationMs: item.end - item.start, kind: item.kind, issue: item.issue, project: item.project, organization: item.organization, projectName: projectName(item),
    confidence: item.confidence, quality: item.quality, selected: item.selected, excluded: item.excluded ?? false, candidates: item.candidates, relatedIssues: item.transcript?.relatedIssues,
  };
}

export function mcpConfiguration(location: Paths, cli: string, readOnlyMode = false) {
  const [command, ...args] = invocation(cli, "mcp", ...(readOnlyMode ? ["--read-only"] : []));
  return { command, args, env: { WAGLIU_HOME: location.home } };
}

export function createMcpServer(location: Paths, readOnlyMode = false): McpServer {
  const server = new McpServer({ name: "wagliu-faticat", version: APP_VERSION }, {
    instructions: "Timesheets are local. Cumulative work can exceed elapsed time. Inspect activities before changing them. Only approve a timesheet or assign activities when the user explicitly requests that action. No tool publishes worklogs to Jira.",
  });

  server.registerTool("get_timesheet", {
    description: "Prepare or retrieve a daily, weekly or monthly timesheet. Optionally group by repository/project folder, filter by Jira issue and organization or request its last approved revision. Durations are milliseconds.",
    inputSchema: { ...periodInput, ...pagination, approved: z.boolean().default(false), issue: assignmentInput.issue, organization: assignmentInput.organization, groupBy: z.enum(["issue", "project"]).default("issue") },
    annotations: readOnly,
  }, async (input) => {
    const { report, approval } = await getReport(location, input);
    return result({ ...summarize(report, input.limit, input.offset), approval: approval ?? null });
  });

  server.registerTool("list_activities", {
    description: "List individual recorded intervals, including IDs for manual assignment. By default show activities needing review. Set needsReview=false for all intervals. The output excludes original prompts, source code and window titles.",
    inputSchema: { ...periodInput, ...pagination, needsReview: z.boolean().default(true), issue: assignmentInput.issue, organization: assignmentInput.organization },
    annotations: readOnly,
  }, async (input) => {
    const { report } = await getReport(location, input);
    const items = report.intervals.filter((item) => !input.needsReview || (!item.excluded && (!item.issue || item.quality === "estimated" || item.confidence === "medium")));
    return result({ range: report.range, timezone: report.timezone, totalActivities: items.length, offset: input.offset, nextOffset: input.offset + input.limit < items.length ? input.offset + input.limit : null, activities: items.slice(input.offset, input.offset + input.limit).map(visibleActivity) });
  });

  server.registerTool("list_sessions", {
    description: "List recorded Claude Code and Codex session IDs for a calendar period. Use the exact source and sessionId for a requested session assignment. Session assignment overrides automatic issue inference; interval-level manual corrections take precedence.",
    inputSchema: { ...periodInput, ...pagination }, annotations: readOnly,
  }, async (input) => {
    const sessions = await callService(location, "sessions.list", { range: period(input.period, input.date), limit: input.limit, offset: input.offset }) as TrackedSession[];
    return result({ sessions, offset: input.offset, nextOffset: sessions.length === input.limit ? input.offset + input.limit : null });
  });

  server.registerTool("get_status", {
    description: "Inspect the daemon and current agent activity without starting monitoring. Does not expose filesystem configuration or credentials.",
    inputSchema: {}, annotations: readOnly,
  }, async () => {
    const status = await daemonStatus(location) as { running: boolean; reachable?: boolean; desktop?: string; active?: unknown[]; recovery?: RecoveryStatus; queue?: { pending: number; temporary: number; quarantined: number } };
    const config = loadConfig(location);
    return result({ running: status.running, reachable: status.reachable, paused: config.paused, desktop: status.desktop ?? (status.recovery?.workerPid ? "daemon unreachable" : "daemon stopped"), active: status.active ?? [], retentionDays: config.retentionDays, recovery: status.recovery, queue: status.queue });
  });

  if (!readOnlyMode) {
    server.registerTool("assign_activity", {
      description: "Assign a specific interval to the requested issue or project. Call only when the user explicitly requests the correction. Use list_activities to obtain an intervalId.",
      inputSchema: { intervalId: z.string().min(1).max(256), ...assignmentInput }, annotations: localWrite,
    }, async ({ intervalId, ...assigned }) => {
      if (!assigned.issue && !assigned.project) throw new Error("Provide issue or project");
      return result({ assignment: await callService(location, "assign", { id: intervalId, assignment: assigned }) });
    });

    server.registerTool("assign_session", {
      description: "Assign an existing Claude Code or Codex session to an issue or project, applying to past and future automatic associations until cleared. Existing explicit corrections and approved revisions are preserved. Call only when the user explicitly requests this assignment.",
      inputSchema: { ...sessionInput, ...assignmentInput }, annotations: localWrite,
    }, async ({ source, sessionId, ...assigned }) => {
      return result({ assignment: await callService(location, "session.assign", { source, sessionId, assignment: assigned }) });
    });

    server.registerTool("clear_session_assignment", {
      description: "Remove a session-level assignment and return its intervals to automatic attribution, subject to individual corrections. Call only on the user's explicit request.",
      inputSchema: sessionInput, annotations: localWrite,
    }, async (input) => result({ assignment: await callService(location, "session.clear", input) }));

    server.registerTool("approve_timesheet", {
      description: "Record a local, immutable approval of the entire proposed period, including any unresolved intervals. Only call when the user explicitly asks to approve the timesheet. This does not synchronize or publish to Jira.",
      inputSchema: periodInput, annotations: localWrite,
    }, async (input) => {
      const approved = await callService(location, "approve", period(input.period, input.date)) as { id: number; report: Report };
      return result({ approvalId: approved.id, ...summarize(approved.report, 50, 0) });
    });
  }
  return server;
}

export async function serveMcp(location: Paths, readOnlyMode = false): Promise<void> {
  const server = createMcpServer(location, readOnlyMode);
  await server.connect(new StdioServerTransport());
}
