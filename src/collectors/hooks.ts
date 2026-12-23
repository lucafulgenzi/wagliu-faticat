import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { atomicJson, isExcluded } from "../core/config.js";
import type { Config, Paths } from "../core/config.js";
import { candidatesFrom, jiraCandidate, uniqueCandidates, validateEvent } from "../core/events.js";
import type { ActivityEvent, EventType } from "../core/types.js";
import { gitContext } from "./git.js";
import { invocation } from "../core/runtime.js";

export type AgentSource = "claude" | "codex";
const mapping: Record<string, EventType> = {
  SessionStart: "session.started", SessionEnd: "session.ended", UserPromptSubmit: "turn.started",
  PreToolUse: "tool.started", PostToolUse: "tool.completed", PostToolUseFailure: "tool.completed",
  PermissionRequest: "permission.requested", SubagentStart: "agent.started", SubagentStop: "agent.completed",
  Stop: "turn.completed", StopFailure: "turn.failed", Interrupt: "turn.interrupted", CwdChanged: "context.changed",
  PreModelRequest: "activity.resumed",
};

export function normalizeHook(source: AgentSource, input: unknown, config: Config, now = Date.now()): ActivityEvent | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
  const data = input as Record<string, unknown>;
  if (typeof data.hook_event_name !== "string" || typeof data.session_id !== "string" || !data.session_id || !Object.hasOwn(mapping, data.hook_event_name)) return undefined;
  const type = mapping[data.hook_event_name]!;
  const cwd = type === "context.changed" && typeof data.new_cwd === "string" ? data.new_cwd : data.cwd;
  if (config.paused || (typeof cwd === "string" && isExcluded(config, cwd))) return undefined;
  const git = gitContext(cwd, type === "tool.completed", now);
  if (isExcluded(config, git.repository) || isExcluded(config, git.worktree)) return undefined;
  const jira = type === "tool.completed" ? jiraCandidate(data.tool_name, data.tool_input) : undefined;
  const candidates = uniqueCandidates([...git.candidates, ...(type === "turn.started" ? candidatesFrom(data.prompt, "prompt") : []), ...(jira ? [jira] : [])]);
  return validateEvent({
    id: randomUUID(), version: 1, at: now, source, type, session: data.session_id,
    startReason: type === "session.started" ? data.source : undefined,
    turn: typeof data.turn_id === "string" && data.turn_id ? data.turn_id : undefined,
    agent: typeof data.agent_id === "string" && data.agent_id ? data.agent_id : undefined,
    repository: git.repository, worktree: git.worktree, directory: git.directory, branch: git.branch, candidates,
  });
}

const commonHooks = ["SessionStart", "SessionEnd", "UserPromptSubmit", "PreToolUse", "PostToolUse", "PermissionRequest", "SubagentStart", "SubagentStop", "Stop", "Interrupt"];
export const hookNames: Record<AgentSource, string[]> = {
  claude: [...commonHooks, "CwdChanged", "StopFailure", "PostToolUseFailure"],
  codex: [...commonHooks, "PreModelRequest"],
};
const marker = "WAGLIU_FATICAT_HOOK=1 ";
const quote = (value: string): string => `'${value.replace(/'/g, `'"'"'`)}'`;

type Hook = Record<string, unknown>;
type HookGroup = Record<string, unknown> & { hooks: Hook[] };

function isManaged(hook: Hook): boolean { return typeof hook.command === "string" && hook.command.startsWith(marker); }

export function editHooks(file: string, source: AgentSource, command?: string): number {
  const document = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown> : {};
  if (!document || typeof document !== "object" || Array.isArray(document)) throw new Error("Invalid hook settings document");
  if (document.hooks !== undefined && (!document.hooks || typeof document.hooks !== "object" || Array.isArray(document.hooks))) throw new Error("Invalid existing hooks configuration");
  const hooks = { ...(document.hooks as Record<string, unknown> | undefined) };
  let changes = 0;
  for (const [name, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) continue;
    const cleaned: unknown[] = [];
    for (const group of groups) {
      if (!group || typeof group !== "object" || !Array.isArray((group as HookGroup).hooks)) { cleaned.push(group); continue; }
      const existing = (group as HookGroup).hooks;
      const remaining = existing.filter((hook) => !hook || typeof hook !== "object" || !isManaged(hook));
      changes += existing.length - remaining.length;
      if (remaining.length || existing.length === 0) cleaned.push({ ...group, hooks: remaining });
    }
    if (cleaned.length) hooks[name] = cleaned;
    else delete hooks[name];
  }
  if (command) for (const name of hookNames[source]) {
    const groups = hooks[name] ?? [];
    if (!Array.isArray(groups)) throw new Error(`Invalid existing hook groups for ${name}`);
    hooks[name] = [...groups, { hooks: [{ type: "command", command, timeout: 5 }] }];
    changes++;
  }
  if (changes) {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    atomicJson(file, { ...document, hooks });
  }
  return changes;
}

export function hookSettingsPath(source: AgentSource): string {
  return source === "claude" ? join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"), "settings.json") : join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "hooks.json");
}

export function managedHookNames(file: string): string[] {
  if (!existsSync(file)) return [];
  const settings = JSON.parse(readFileSync(file, "utf8")) as { hooks?: Record<string, unknown> };
  if (!settings || typeof settings !== "object" || Array.isArray(settings) || (settings.hooks !== undefined && (!settings.hooks || typeof settings.hooks !== "object" || Array.isArray(settings.hooks)))) throw new Error("Invalid hooks configuration");
  return Object.entries(settings.hooks ?? {}).filter(([, groups]) => Array.isArray(groups) && groups.some((group: HookGroup) => Array.isArray(group?.hooks) && group.hooks.some((hook) => hook && typeof hook === "object" && isManaged(hook)))).map(([name]) => name);
}

export function installHooks(source: AgentSource, location: Paths, cli: string, remove = false, file?: string): { file: string; changes: number } {
  const target = file ?? hookSettingsPath(source);
  const command = remove ? undefined : `${marker}WAGLIU_HOME=${quote(location.home)} ${invocation(cli, "hook", source).map(quote).join(" ")}`;
  return { file: target, changes: editHooks(target, source, command) };
}
