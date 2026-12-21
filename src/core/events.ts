import { eventTypes } from "./types.js";
import type { ActivityEvent, Candidate, EvidenceSource } from "./types.js";

const issuePattern = /\b[A-Z][A-Z0-9]{1,39}-[1-9][0-9]{0,11}\b/g;
// Session evidence is derived during reconstruction, never accepted as a raw hook observation.
const sources = new Set(["prompt", "branch", "commit", "window", "manual"]);
const types = new Set<string>(eventTypes);

export function issueKeys(text: unknown, allowLowercase = false): string[] {
  if (typeof text !== "string") return [];
  const pattern = allowLowercase ? new RegExp(issuePattern.source, "gi") : issuePattern;
  return [...new Set((text.match(pattern) ?? []).map((key) => key.toUpperCase()))].slice(0, 40);
}

export function candidatesFrom(text: unknown, source: EvidenceSource): Candidate[] {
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
