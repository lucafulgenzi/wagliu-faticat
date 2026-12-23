import { eventTypes } from "./types.js";
import type { ActivityEvent, Candidate, EvidenceSource } from "./types.js";

const issuePattern = /\b[A-Z][A-Z0-9]{1,39}-[1-9][0-9]{0,11}\b/g;
// Session evidence is derived during reconstruction, never accepted as a raw hook observation.
const sources = new Set(["prompt", "mention", "jira", "branch", "commit", "window", "manual"]);
const types = new Set<string>(eventTypes);

export function issueKeys(text: unknown, allowLowercase = false): string[] {
  if (typeof text !== "string") return [];
  const pattern = allowLowercase ? new RegExp(issuePattern.source, "gi") : issuePattern;
  return [...new Set((text.match(pattern) ?? []).map((key) => key.toUpperCase()))].slice(0, 40);
}

// Agent notifications often quote a ticket from a different task. They are not user intent.
export function syntheticPrompt(text: string): boolean {
  return /^\s*<(?:task-notification|teammate-message|peer-message|subagent_notification|system-reminder|local-command-stdout|tool_result|tool-result|command-message)\b/i.test(text)
    || /^\s*(?:\[?peer[-_ ](?:result|message)|Another Claude session sent a message|(?:Commit|Push) security review found|This session is being continued from a previous conversation)\b/i.test(text);
}

const requestVerb = /^(?:work on|start|continue|implement|fix|resolve|review|analyse|analyze|investigate|tackle|address|complete|update|close|verifichiamo e facciamo|lavora|lavorare|lavoriamo|continua|prosegui|riprendi|inizia|implementa|implementare|risolvi|risolvere|sistema|analizza|verifica|verifichiamo|vediamo|facciamo|passiamo|procediamo|concludiamo|leggi|leggiamo|completa|aggiorna|chiudi|sviluppa|occupati)\b/i;
const taskLabel = /^(?:(?:the|la|il)\s+)?(?:jira|issue|ticket|task|bug|story)(?:\s+jira)?\s*[:#-]?$/i;

function promptCandidates(text: string): Candidate[] {
  if (syntheticPrompt(text)) return [];
  const keys = issueKeys(text).filter((key) => !/^L\d+-/.test(key));
  if (!keys.length) return [];
  // Interpret only a leading task label or a direct request to work on the issue.
  // Unstructured prose, pasted logs and examples remain inspectable as weak evidence.
  const beginning = text.trimStart().slice(0, 512);
  const mentions = [...beginning.matchAll(issuePattern)];
  const match = mentions[0];
  const prefix = beginning.slice(0, match?.index).trimEnd()
    .replace(/(?:https?:\/\/[^\s/]+\/browse\/|[\x60\[#])$/i, "").trimEnd();
  const request = prefix.replace(/^(?:(?:please|per favore|puoi|potresti|can you|could you|s[iì]|ok|adesso|prima)[,\s]+)+/i, "");
  const target = requestVerb.test(request)
    ? request.replace(requestVerb, "").trimStart().replace(/^(?:on|with|su|sulla|sul|di|del|della|per)\b\s*/i, "")
    : request;
  const audit = /\b(?:timesheet|time[- ]?report|worklog|consuntiv[oi]|misattribut\w*|wrongly assigned|attribu\w+ (?:errat\w+|per errore)|false positive|falso positivo)\b/i.test(beginning);
  const explicit = !audit && match && keys.includes(match[0]) && (!target || taskLabel.test(target));
  const targets = new Set<string>();
  if (explicit && match) {
    targets.add(match[0]);
    for (let index = 1; index < mentions.length; index++) {
      const previous = mentions[index - 1]!;
      const next = mentions[index]!;
      const connector = beginning.slice(previous.index + previous[0].length, next.index);
      if (!/^[\s,;+&/]*(?:(?:and|or|e|o|oppure)\s+)?[\s,;+&/]*$/i.test(connector)) break;
      targets.add(next[0]);
    }
  }
  return keys.map((key) => ({ key, source: targets.has(key) ? "prompt" : "mention" }));
}

export function jiraCandidate(toolName: unknown, input: unknown): Candidate | undefined {
  if (typeof toolName !== "string" || !/(?:^|__)jira_(?:get_issue|get_issue_comments|add_comment|edit_comment|update_issue|transition_issue)$/i.test(toolName) || !input || typeof input !== "object" || Array.isArray(input)) return undefined;
  const data = input as Record<string, unknown>;
  const key = data.issue_key ?? data.issueKey ?? data.issueIdOrKey;
  return typeof key === "string" && validIssue(key.toUpperCase()) ? { key: key.toUpperCase(), source: "jira" } : undefined;
}

export function candidatesFrom(text: unknown, source: EvidenceSource): Candidate[] {
  if (source === "prompt" && typeof text === "string") return promptCandidates(text);
  return issueKeys(text, source === "branch").map((key) => ({ key, source }));
}

export function uniqueCandidates(items: Candidate[]): Candidate[] {
  return [...new Map(items.map((item) => [`${item.key}:${item.source}`, item])).values()];
}

export function validIssue(value: string): boolean {
  return issueKeys(value).includes(value);
}

export function validateEvent(input: unknown): ActivityEvent {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Invalid event");
  const data = input as Record<string, unknown>;
  const field = (name: string, max = 4096): string | undefined => {
    const value = data[name];
    if (value === undefined) return undefined;
    if (typeof value !== "string" || value.length === 0 || value.length > max || value.includes("\0")) throw new Error(`Invalid ${name}`);
    return value;
  };
  const id = field("id", 128);
  const session = field("session", 256);
  const source = field("source", 20);
  const type = field("type", 40);
  if (!id || !session || !source || !type || !["claude", "codex", "desktop"].includes(source) || !types.has(type) || data.version !== 1) throw new Error("Invalid event identity");
  const desktopEvent = type.startsWith("human.") || type.startsWith("system.") || type === "monitor.paused";
  if ((source === "desktop") !== desktopEvent) throw new Error("Event type does not match source");
  if (typeof data.at !== "number" || !Number.isSafeInteger(data.at) || data.at < 0 || data.at > 8_640_000_000_000_000) throw new Error("Invalid timestamp");
  if (!Array.isArray(data.candidates) || data.candidates.length > 200) throw new Error("Invalid candidates");
  const candidates = data.candidates.map((item: unknown) => {
    if (!item || typeof item !== "object") throw new Error("Invalid candidate");
    const candidate = item as Record<string, unknown>;
    if (typeof candidate.key !== "string" || !validIssue(candidate.key) || typeof candidate.source !== "string" || !sources.has(candidate.source)) throw new Error("Invalid candidate");
    return { key: candidate.key, source: candidate.source as EvidenceSource };
  });
  return {
    id, session, source: source as ActivityEvent["source"], type: type as ActivityEvent["type"], version: 1, at: data.at,
    turn: field("turn", 256), startReason: ["startup", "resume", "clear", "compact", "fork", "reset"].includes(String(data.startReason)) ? data.startReason as ActivityEvent["startReason"] : undefined, agent: field("agent", 256), repository: field("repository"), worktree: field("worktree"),
    directory: field("directory"), branch: field("branch", 512), app: field("app", 512), candidates: uniqueCandidates(candidates),
  };
}
