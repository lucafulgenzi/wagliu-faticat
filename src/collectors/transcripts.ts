import { readdirSync, readFileSync, lstatSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, normalize, sep } from "node:path";
import { candidatesFrom, issueKeys, syntheticPrompt } from "../core/events.js";
import { logicalProject } from "../core/report.js";
import type { Interval, Range, TranscriptHint } from "../core/types.js";

// Transcript contents are read only during an explicit replay. Keep only the
// derived task evidence, workspace identity and timing metadata in memory.
type RecordValue = Record<string, unknown>;
type Signal = { at: number; issues: string[]; joint: boolean; reset: boolean; human: boolean; taskNumber?: string; sharedScope: boolean; cwd?: string };
type Turn = { start: number; end: number; signal: Signal; jiraRead: Set<string>; jiraWrite: Set<string>; lastAt: number; nativeId?: string };
type Evidence = { root?: string; main: Turn[]; agents: Map<string, Turn[]> };
export type TranscriptReplay = {
  hints: Map<string, TranscriptHint>;
  sessions: number;
  matchedSessions: number;
  matchedIntervals: number;
  matchedMs: number;
  transcriptMs: number;
  overlapMs: number;
};
export type TranscriptLocations = { claude: string; codex: string };
const maxFileSize = 128 * 1024 * 1024;
const timingTolerance = 1500;

function record(value: unknown): RecordValue {
  return value && typeof value === "object" && !Array.isArray(value) ? value as RecordValue : {};
}
function string(value: unknown): string { return typeof value === "string" ? value : ""; }
function entries(directory: string) {
  try { return readdirSync(directory, { withFileTypes: true }); } catch { return []; }
}
function readRows(file: string, processRow: (row: RecordValue) => void): void {
  try {
    const info = lstatSync(file);
    if (!info.isFile() || info.size > maxFileSize) return;
    for (const line of readFileSync(file, "utf8").split("\n")) {
      if (!line || line.length > 8 * 1024 * 1024) continue;
      let row: RecordValue;
      try { row = record(JSON.parse(line)); } catch { continue; /* malformed or partial native record */ }
      processRow(row);
    }
  } catch { /* transcripts may have been rotated or removed */ }
}
function contentText(value: unknown): string {
  return typeof value === "string" ? value : Array.isArray(value) ? value.map(record).filter((part) => part.type === "text" || part.type === "input_text").map((part) => string(part.text)).join("\n") : "";
}
function taskBranch(text: string): string | undefined {
  // An explicit implementation task takes priority over its stacked branch.
  const task = text.match(/\bTask\s+\d+:[^\n]{0,180}\(([A-Z][A-Z0-9]+-\d+)\)/i)?.[1];
  const branch = text.match(/\b(?:branch|ramo)\s+(?:(?:cut from|based on|named|di)\s+)?[`"']?(?:[\w.-]+\/)?([A-Z][A-Z0-9]+-\d+)(?:[-\w]*)/i)?.[1];
  return (task ?? branch)?.toUpperCase();
}
function promptSignal(text: string, at: number, human: boolean, delegated = false): Signal {
  const strong = candidatesFrom(text, "prompt").filter((candidate) => candidate.source === "prompt").map((candidate) => candidate.key);
  const keys = issueKeys(text).filter((issue) => !/^L\d+-\d+$/.test(issue));
  const tracking = /\b(?:timesheet|time[- ]?report|worklog|consuntiv[oi]|wagliu.faticat|replay|registrazion[ei] (?:del|dei) temp[oi]|tracciamento|tracking)\b/i.test(text);
  const instruction = text.trim().replace(/^(?:s[iì]|ok|va bene|fatto(?: io)?)[\s,.!:]+/i, "");
  const switchTask = /^(?:[-*]\s*)?(?:vediamo|verifichiamo|facciamo|passiamo|procediamo|concludiamo|implementa|lavoriamo|analizziamo|prima|adesso|come siamo|a che punto|su|per|leggi|prepara)\b/i.test(instruction) || /^\s*[A-Z][A-Z0-9]+-\d+\s*[.!?]?\s*$/.test(text);
  const referenceBranch = /\b(?:sul|nel|su|del|dal|on (?:the )?|from (?:the )?)\s*(?:branch|ramo)\b/i.test(text);
  const taskNumber = delegated ? text.match(/\btask[- ](\d+)(?=[:\s-])/i)?.[1] : undefined;
  const sharedScope = delegated && keys.length > 1 && /(?:documentation(?: task|,)|whole-branch review|whole-branch reviewer|design document)/i.test(text.slice(0, 350)) && !/single fix subagent/i.test(text.slice(0, 100));
  const branch = delegated && !sharedScope ? taskBranch(text) : undefined;
  const comparative = /^vale anche per\b/i.test(instruction);
  const cleanup = /^(?:passa al ramo develop|aggiorna develop|cancella anche gli altri|switch to develop|clean up (?:local )?branches)\b/i.test(instruction);
  const issues = tracking || cleanup || referenceBranch && !delegated || sharedScope ? [] : branch ? [branch] : (switchTask || comparative) && keys.length === 1 ? keys : strong;
  return { at, issues: human || delegated ? issues : [], human, reset: human && (tracking && keys.length > 0 || cleanup), joint: (comparative || /\b(?:insieme|both|congiunt[oaie]|together|tutt[ei] e due|commenti pubblicati oggi|se sia tutto corretto)\b/i.test(text)) && (human || delegated), taskNumber, sharedScope };
}
function issueFromTool(input: RecordValue): string | undefined {
  const key = string(input.issue_key ?? input.issueKey ?? input.issueIdOrKey);
  return issueKeys(key).find((issue) => issue === key.toUpperCase());
}
function addTool(turn: Turn | undefined, row: RecordValue): void {
  if (!turn) return;
  const message = record(row.message);
  if (!Array.isArray(message.content)) return;
  for (const part of message.content.map(record)) {
    if (part.type !== "tool_use" || !/\bjira[_-]/i.test(string(part.name).replace(/__/g, " "))) continue;
    const issue = issueFromTool(record(part.input));
    if (!issue) continue;
    if (/jira_(?:add|edit)_comment|jira_(?:update|transition)_issue/i.test(string(part.name))) turn.jiraWrite.add(issue);
    else if (/jira_(?:get_issue|get_issue_comments)/i.test(string(part.name))) turn.jiraRead.add(issue);
  }
}
function newTurn(signal: Signal): Turn {
  return { start: signal.at, end: signal.at, signal, lastAt: signal.at, jiraRead: new Set(), jiraWrite: new Set() };
}
function finishTurn(turn: Turn | undefined, at?: number): void {
  if (turn) turn.end = Math.max(turn.start, at ?? turn.lastAt);
}
function rootPath(cwd: string): string | undefined {
  if (!isAbsolute(cwd) || cwd === sep || cwd.length > 4096 || cwd.includes("\0")) return undefined;
  return normalize(cwd).split(`${sep}.claude${sep}worktrees${sep}`)[0];
}

function claudeEvidence(file: string, agent?: string): { root?: string; turns: Turn[] } {
  let root: string | undefined;
  const turns: Turn[] = [];
  let current: Turn | undefined;
  readRows(file, (row) => {
    if (agent && row.agentId !== agent) return;
    const expectedSession = basename(agent ? dirname(dirname(file)) : file, ".jsonl");
    if (row.sessionId && row.sessionId !== expectedSession) return;
    const at = Date.parse(string(row.timestamp));
    if (!Number.isFinite(at)) return;
    root ??= rootPath(string(row.cwd));
    const type = row.type;
    if (type === "user") {
      const message = record(row.message);
      const text = contentText(message.content);
      const origin = string(row.turnOrigin);
      const delegated = Boolean(agent) || origin === "host_synthetic" && /You are operating in a git worktree|You work in|Your task/i.test(text);
      const isPrompt = agent ? typeof message.content === "string" && !syntheticPrompt(text) && !/^\s*<system-reminder>/i.test(text)
        : Boolean(row.turnPromptId) || Boolean(origin) && typeof message.content === "string" && !row.toolUseResult || typeof message.content === "string" && !row.toolUseResult && !/^\s*<system-reminder>/i.test(text);
      if (isPrompt && text && !text.startsWith("This session is being continued from a previous conversation")) {
        // Ignore inherited or out-of-order compacted history.
        if (current && at < current.start) return;
        finishTurn(current);
        const human = !agent && (origin === "human" || !origin && !syntheticPrompt(text));
        current = newTurn(promptSignal(text, at, human, delegated));
        current.signal.cwd = rootPath(string(row.cwd));
        turns.push(current);
      } else if (current && (row.toolUseResult !== undefined || Array.isArray(message.content))) current.lastAt = Math.max(current.lastAt, at);
    } else if (type === "system" && row.subtype === "stop_hook_summary" && !row.preventedContinuation) {
      finishTurn(current, at);
      current = undefined;
    } else if (current && ["assistant", "api-request", "call-started"].includes(String(type))) {
      current.lastAt = Math.max(current.lastAt, at);
      addTool(current, row);
    }
  });
  finishTurn(current);
  return { root, turns };
}
function codexEvidence(file: string): Evidence {
  let root: string | undefined;
  let cwd: string | undefined;
  const main: Turn[] = [];
  let turn: Turn | undefined;
  let native = false;
  readRows(file, (row) => {
    const at = Date.parse(string(row.timestamp));
    if (!Number.isFinite(at)) return;
    const payload = record(row.payload);
    if (row.type === "session_meta" || row.type === "turn_context") {
      cwd = rootPath(string(payload.cwd)) ?? cwd;
      root ??= cwd;
    }
    if (row.type === "event_msg" && payload.type === "task_started") {
      finishTurn(turn);
      turn = newTurn(promptSignal("", at, false));
      turn.nativeId = string(payload.turn_id) || undefined;
      turn.signal.cwd = cwd;
      native = true;
      main.push(turn);
    } else if (row.type === "response_item" && payload.type === "message" && payload.role === "user" || row.type === "event_msg" && payload.type === "user_message") {
      const text = payload.type === "user_message" ? string(payload.message) : contentText(payload.content);
      if (!text || /^\s*<(?:environment_context|send_user_message_question_reply|user_query)>/.test(text)) return;
      const signal = promptSignal(text, at, true);
      signal.cwd = cwd;
      if (turn && native) {
        // Steering messages within one native task must not manufacture shorter turns.
        if (!turn.signal.human) turn.signal = { ...signal, at: turn.start };
        else if (signal.reset) { turn.signal.reset = true; turn.signal.issues = []; }
        else if (signal.issues.length) turn.signal.issues = unique([...turn.signal.issues, ...signal.issues]);
        turn.lastAt = Math.max(turn.lastAt, at);
      } else {
        finishTurn(turn);
        turn = newTurn(signal);
        main.push(turn);
      }
    } else if (row.type === "event_msg" && ["task_complete", "turn_aborted"].includes(string(payload.type))) {
      finishTurn(turn, at);
      turn = undefined;
      native = false;
    } else if (turn && (row.type === "response_item" || row.type === "event_msg")) {
      turn.lastAt = Math.max(turn.lastAt, at);
      // Codex tool calls store the arguments as a JSON string.
      if (payload.type === "function_call" && /jira_/i.test(string(payload.name))) {
        try {
          const issue = issueFromTool(record(JSON.parse(string(payload.arguments))));
          if (issue) (/comment|update_issue|transition_issue/i.test(string(payload.name)) ? turn.jiraWrite : turn.jiraRead).add(issue);
        } catch { /* unsupported native call format */ }
      }
    }
  });
  finishTurn(turn);
  return { root, main, agents: new Map() };
}
function transcriptFiles(locations: TranscriptLocations, requested: Set<string>): Map<string, string> {
  const result = new Map<string, string>();
  const requestedClaude = new Set([...requested].filter((key) => key.startsWith("claude:")).map((key) => key.slice(7)));
  for (const folder of entries(join(locations.claude, "projects"))) if (folder.isDirectory()) {
    for (const file of entries(join(locations.claude, "projects", folder.name))) if (file.isFile() && file.name.endsWith(".jsonl")) {
      const id = file.name.slice(0, -6);
      if (requestedClaude.has(id)) result.set(`claude:${id}`, join(locations.claude, "projects", folder.name, file.name));
    }
  }
  const walkCodex = (directory: string, depth: number): void => {
    for (const file of entries(directory)) {
      if (file.isDirectory() && depth > 0) walkCodex(join(directory, file.name), depth - 1);
      else if (file.isFile() && file.name.endsWith(".jsonl")) {
        const id = file.name.match(/([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\.jsonl$/i)?.[1];
        if (id && requested.has(`codex:${id}`)) result.set(`codex:${id}`, join(directory, file.name));
      }
    }
  };
  walkCodex(join(locations.codex, "archived_sessions"), 0);
  walkCodex(join(locations.codex, "sessions"), 3);
  return result;
}
function logicalRoot(root: string, roots: Set<string>): string {
  const parent = dirname(root);
  if (roots.has(parent)) return parent;
  const parentName = basename(parent).toLowerCase();
  const prefix = `${parentName}-`;
  if (parentName && basename(root).toLowerCase().startsWith(prefix) && [...roots].some((other) => other !== root && dirname(other) === parent && basename(other).toLowerCase().startsWith(prefix))) return parent;
  return logicalProject({ worktree: root }).projectId ?? root;
}
function findTurn(turns: Turn[], at: number, nativeId?: string): Turn | undefined {
  if (nativeId) {
    const native = turns.find((turn) => turn.nativeId === nativeId);
    if (native && at >= native.start - timingTolerance && at <= native.end + timingTolerance) return native;
  }
  // Prefer a containing turn, then tolerate the small hook delivery skew.
  let low = 0;
  let high = turns.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (turns[mid]!.start <= at) low = mid + 1; else high = mid;
  }
  const previous = turns[low - 1];
  const next = turns[low];
  if (previous && at <= previous.end) return previous;
  if (next && next.start - at <= timingTolerance && (!previous || next.start - at < at - previous.end)) return next;
  return previous && at - previous.end <= timingTolerance ? previous : undefined;
}
function unique(values: Iterable<string>): string[] { return [...new Set(values)]; }
function relatedPath(ancestor: string, child: string): boolean { return child === ancestor || child.startsWith(ancestor + sep); }
function temporaryPath(path: string): boolean { return /^\/(?:private\/)?(?:var\/)?tmp(?:\/|$)|(?:^|\/)(?:\.?notes|scratchpad|\.scratch)(?:\/|$)/i.test(path); }
function containerPath(path: string): boolean { return /^(?:home|users|dev|src|code|repos|projects?|workspaces?|worktrees?|tmp|var|opt|work|git|desktop|documents)$/i.test(basename(path)); }
function turnScopes(turns: Turn[], initial: string | undefined, roots: Set<string>): Map<Turn, string | undefined> {
  let active = initial && logicalRoot(initial, roots);
  const result = new Map<Turn, string | undefined>();
  for (const turn of turns) {
    const cwd = turn.signal.cwd;
    if (cwd && !temporaryPath(cwd)) {
      const observed = [...roots].filter((root) => !containerPath(root) && relatedPath(root, cwd)).sort((a, b) => b.length - a.length)[0];
      if (observed) active = logicalRoot(observed, roots);
      else if (!active || containerPath(active) || !relatedPath(active, cwd)) active = logicalRoot(cwd, roots);
    }
    result.set(turn, active);
  }
  return result;
}
function focuses(turns: Turn[], scopes: ReadonlyMap<Turn, string | undefined> = new Map()): Map<Turn, string[]> {
  let active: string[] = [];
  let previous: string[] = [];
  let previousScope: string | undefined;
  const result = new Map<Turn, string[]>();
  for (const turn of turns) {
    const { signal, jiraRead, jiraWrite } = turn;
    const scope = scopes.get(turn);
    if (scope && previousScope && scope !== previousScope) { active = []; previous = []; }
    previousScope = scope ?? previousScope;
    if (signal.reset) { active = []; previous = []; }
    if (signal.joint && signal.issues.length) active = unique([...active, ...signal.issues]);
    else if (signal.issues.length) {
      if (JSON.stringify(active) !== JSON.stringify(signal.issues)) previous = active;
      active = signal.issues;
    } else if (signal.joint) active = unique([...previous, ...active]);
    if (!active.length && !signal.reset && signal.human) {
      const targets = unique([...jiraWrite, ...jiraRead]);
      if (targets.length === 1) active = targets;
    }
    // Synthetic notifications and subagent handbacks do not change the conversation's objective.
    result.set(turn, [...active]);
  }
  return result;
}
const clip = (start: number, end: number, range: Range): number => Math.max(0, Math.min(end, range.end) - Math.max(start, range.start));
function matchedOverlap(interval: Interval, turn: Turn, range: Range): number {
  return clip(Math.max(interval.start, turn.start), Math.min(interval.end, turn.end), range);
}

export function reconcileTranscripts(intervals: Interval[], range: Range, locations: TranscriptLocations = { claude: process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"), codex: process.env.CODEX_HOME ?? join(homedir(), ".codex") }): TranscriptReplay {
  const requested = new Set(intervals.filter((item) => item.source === "claude" || item.source === "codex").map((item) => `${item.source}:${item.session}`));
  const bySession = new Map<string, Interval[]>();
  for (const interval of intervals) {
    const key = `${interval.source}:${interval.session}`;
    const list = bySession.get(key) ?? [];
    list.push(interval);
    bySession.set(key, list);
  }
  const evidence = new Map<string, Evidence>();
  for (const [key, file] of transcriptFiles(locations, requested)) {
    if (key.startsWith("codex:")) { evidence.set(key, codexEvidence(file)); continue; }
    const main = claudeEvidence(file);
    const agents = new Map<string, Turn[]>();
    const directory = join(file.slice(0, -6), "subagents");
    for (const entry of entries(directory)) if (entry.isFile() && /^agent-[a-zA-Z0-9_-]+\.jsonl$/.test(entry.name)) {
      const agent = entry.name.slice(6, -6);
      agents.set(agent, claudeEvidence(join(directory, entry.name), agent).turns);
    }
    evidence.set(key, { root: main.root, main: main.turns, agents });
  }
  const roots = new Set([...evidence.values()].flatMap((item) => item.root ? [item.root] : []));
  const hints = new Map<string, TranscriptHint>();
  const matchedSessions = new Set<string>();
  let matchedMs = 0;
  let overlapMs = 0;
  const countedTurns = new Set<Turn>();
  for (const [key, session] of evidence) {
    const scopes = turnScopes(session.main, session.root, roots);
    const mainFocus = focuses(session.main, scopes);
    const root = session.root && logicalRoot(session.root, roots);
    const knownProjects = unique([...mainFocus.values()].flat().map((issue) => issue.split("-")[0]!)).filter((project) => root && basename(root).toUpperCase().startsWith(project));
    const agents = new Map([...session.agents].map(([id, turns]) => [id, focuses(turns)]));
    const implementationTasks = new Map<string, Set<string>>();
    for (const turns of session.agents.values()) for (const turn of turns) {
      const number = turn.signal.taskNumber;
      if (!number || turn.signal.issues.length !== 1) continue;
      const tasks = implementationTasks.get(number) ?? new Set<string>();
      tasks.add(turn.signal.issues[0]!);
      implementationTasks.set(number, tasks);
    }
    for (const interval of bySession.get(key) ?? []) {
      if (!clip(interval.start, interval.end, range)) continue;
      const actor = interval.actor.slice(key.length + 1);
      const agent = actor !== "main" ? actor : undefined;
      const turns = agent ? session.agents.get(agent) ?? [] : session.main;
      const turn = findTurn(turns, interval.start, interval.turn);
      if (!turn) continue;
      const parent = agent ? findTurn(session.main, turn.start) : undefined;
      const localRoot = scopes.get(parent ?? turn) ?? root;
      const projectInfo = localRoot ? { projectId: localRoot, projectName: basename(localRoot) } : {};
      let focus = (agent ? agents.get(agent) : mainFocus)?.get(turn) ?? [];
      if (agent && (!focus.length || turn.signal.sharedScope)) {
        const parentFocus = parent ? mainFocus.get(parent) ?? [] : [];
        const branch = unique(interval.candidates.filter((candidate) => candidate.source === "branch").map((candidate) => candidate.key));
        const number = turn.signal.taskNumber;
        const task = number ? [...implementationTasks.get(number) ?? []] : [];
        // A task-specific agent on the parent's working branch is attributable
        // only if that branch is compatible with the objective of its parent.
        focus = turn.signal.sharedScope ? parentFocus : task.length === 1 ? task : branch.length === 1 && parentFocus.includes(branch[0]!) ? branch : parentFocus;
      }
      const projectKeys = unique(focus.map((issue) => issue.split("-")[0]!));
      const issue = focus.length === 1 ? focus[0] : undefined;
      const project = projectKeys.length === 1 ? projectKeys[0] : !projectKeys.length && localRoot === root && knownProjects.length === 1 ? knownProjects[0] : undefined;
      hints.set(interval.id, { ...projectInfo, issue, project, relatedIssues: focus.length > 1 ? focus : undefined, confidence: issue && turn.signal.issues.includes(issue) ? "high" : "medium" });
      matchedSessions.add(key);
      matchedMs += clip(interval.start, interval.end, range);
      overlapMs += matchedOverlap(interval, turn, range);
      countedTurns.add(turn);
    }
  }
  return { hints, sessions: requested.size, matchedSessions: matchedSessions.size, matchedIntervals: hints.size, matchedMs, transcriptMs: [...countedTurns].reduce((sum, turn) => sum + clip(turn.start, turn.end, range), 0), overlapMs };
}
