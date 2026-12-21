import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync, chmodSync, openSync, closeSync, fsyncSync, unlinkSync, lstatSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, relative, resolve, isAbsolute, sep } from "node:path";
import type { CountingPolicy } from "./types.js";

export type Config = {
  paused: boolean;
  monitorHuman: boolean;
  activityWatch: boolean;
  idleSeconds: number;
  sampleSeconds: number;
  retentionDays: number | null;
  excludedPaths: string[];
  excludedApps: string[];
  policy: CountingPolicy;
};
export type Paths = { home: string; database: string; socket: string; queue: string; config: string; pid: string; log: string; control: string };
export const defaults: Config = {
  paused: false, monitorHuman: true, activityWatch: false, idleSeconds: 300, sampleSeconds: 15, retentionDays: null,
  excludedPaths: [], excludedApps: [], policy: { human: true, ai: true, waiting: false, subagent: true },
};

function privateDirectory(directory: string): void {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const entry = lstatSync(directory);
  if (!entry.isDirectory() || (process.getuid && entry.uid !== process.getuid())) throw new Error(`Unsafe data directory: ${directory}`);
  chmodSync(directory, 0o700);
}

export function paths(home = process.env.WAGLIU_HOME ?? (process.platform === "darwin"
  ? join(homedir(), "Library", "Application Support", "wagliu-faticat")
  : join(process.env.XDG_STATE_HOME ?? join(homedir(), ".local", "state"), "wagliu-faticat"))): Paths {
  home = resolve(home);
  privateDirectory(home);
  const queue = join(home, "queue");
  privateDirectory(queue);
  let socket = join(home, "daemon.sock");
  if (Buffer.byteLength(socket) > 95) {
    const directory = join(tmpdir(), `wagliu-${process.getuid?.() ?? "user"}-${createHash("sha256").update(home).digest("hex").slice(0, 12)}`);
    privateDirectory(directory);
    socket = join(directory, "daemon.sock");
  }
  return { home, database: join(home, "data.sqlite"), socket, queue, config: join(home, "config.json"), pid: join(home, "daemon.pid"), log: join(home, "daemon.log"), control: join(home, "coordination.sqlite") };
}

export function atomicJson(file: string, value: unknown): void {
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  const fd = openSync(temp, "wx", 0o600);
  try { writeFileSync(fd, JSON.stringify(value, null, 2)); fsyncSync(fd); }
  catch (error) { closeSync(fd); unlinkSync(temp); throw error; }
  closeSync(fd);
  try { renameSync(temp, file); } catch (error) { unlinkSync(temp); throw error; }
  // Flush the directory entry as well when the filesystem supports it.
  const directory = openSync(dirname(file), "r");
  try { fsyncSync(directory); } catch { /* directory fsync is unavailable on some filesystems */ }
  finally { closeSync(directory); }
}

export function validateConfig(value: unknown): Config {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid configuration");
  const input = value as Partial<Config>;
  if (input.policy !== undefined && (!input.policy || typeof input.policy !== "object" || Array.isArray(input.policy))) throw new Error("Invalid counting policy");
  const config = {
    paused: input.paused ?? defaults.paused,
    monitorHuman: input.monitorHuman ?? defaults.monitorHuman,
    activityWatch: input.activityWatch ?? defaults.activityWatch,
    idleSeconds: input.idleSeconds ?? defaults.idleSeconds,
    sampleSeconds: input.sampleSeconds ?? defaults.sampleSeconds,
    retentionDays: input.retentionDays === undefined ? defaults.retentionDays : input.retentionDays,
    excludedPaths: input.excludedPaths ?? defaults.excludedPaths,
    excludedApps: input.excludedApps ?? defaults.excludedApps,
    policy: {
      human: input.policy?.human ?? defaults.policy.human,
      ai: input.policy?.ai ?? defaults.policy.ai,
      waiting: input.policy?.waiting ?? defaults.policy.waiting,
      subagent: input.policy?.subagent ?? defaults.policy.subagent,
    },
  };
  if (typeof config.paused !== "boolean" || typeof config.monitorHuman !== "boolean" || typeof config.activityWatch !== "boolean") throw new Error("Invalid collector setting");
  for (const [label, numeric, min, max] of [["idleSeconds", config.idleSeconds, 15, 86400], ["sampleSeconds", config.sampleSeconds, 5, 3600]] as const) {
    if (!Number.isSafeInteger(numeric) || numeric < min || numeric > max) throw new Error(`Invalid ${label}`);
  }
  if (config.retentionDays !== null && (!Number.isSafeInteger(config.retentionDays) || config.retentionDays < 1)) throw new Error("Retention must be a positive number of days or unlimited");
  for (const list of [config.excludedPaths, config.excludedApps]) if (!Array.isArray(list) || list.some((item) => typeof item !== "string" || !item)) throw new Error("Invalid exclusions");
  for (const key of ["human", "ai", "waiting", "subagent"] as const) if (typeof config.policy[key] !== "boolean") throw new Error(`Invalid policy ${key}`);
  return config;
}

export function loadConfig(location: Paths): Config {
  try { return validateConfig(JSON.parse(readFileSync(location.config, "utf8"))); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return structuredClone(defaults); throw error; }
}

export function saveConfig(location: Paths, config: Config): void {
  atomicJson(location.config, validateConfig(config));
}

export function editConfig(config: Config, key: string, value: string): Config {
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

function canonicalPath(path: string): string {
  try { return realpathSync.native(path); }
  catch { return resolve(path); }
}

function containsPath(root: string, target: string): boolean {
  const remaining = relative(root, target);
  return remaining === "" || (!isAbsolute(remaining) && remaining !== ".." && !remaining.startsWith(`..${sep}`));
}

export function isExcluded(config: Config, repository?: string, app?: string): boolean {
  if (config.paused || (app && config.excludedApps.some((name) => name.toLowerCase() === app.toLowerCase()))) return true;
  if (!repository || !config.excludedPaths.length) return false;
  const target = resolve(repository);
  const canonicalTarget = canonicalPath(repository);
  return config.excludedPaths.some((path) => containsPath(resolve(path), target) || containsPath(canonicalPath(path), canonicalTarget));
}
