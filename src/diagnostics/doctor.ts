import { accessSync, constants, existsSync } from "node:fs";
import { delimiter, join } from "node:path";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import type { Config, Paths } from "../core/config.js";
import { loadConfig } from "../core/config.js";
import { hookNames, hookSettingsPath, managedHookNames } from "../collectors/hooks.js";
import type { AgentSource } from "../collectors/hooks.js";
import { daemonStatus } from "../daemon/client.js";
import { APP_VERSION } from "../core/runtime.js";
import type { RecoveryStatus } from "../daemon/coordination.js";
import { STORAGE_SCHEMA_VERSION } from "../storage/store.js";

export type Check = { id: string; status: "ok" | "warning" | "error" | "info"; message: string };

export function executableAvailable(name: string, searchPath = process.env.PATH ?? ""): boolean {
  return searchPath.split(delimiter).some((directory) => {
    if (!directory) return false;
    try { accessSync(join(directory, name), constants.X_OK); return true; } catch { return false; }
  });
}

function checkExecutable(name: string): Check {
  if (!executableAvailable(name)) return { id: `tool.${name}`, status: "warning", message: `${name} is not available on PATH` };
  const result = spawnSync(name, ["--version"], { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] });
  const version = result.status === 0 ? result.stdout.trim().split("\n")[0]?.slice(0, 100) : undefined;
  return { id: `tool.${name}`, status: version ? "ok" : "warning", message: version ?? `${name} exists but version detection failed` };
}

function checkHooks(source: AgentSource): Check {
  try {
    const installed = managedHookNames(hookSettingsPath(source));
    const expected = hookNames[source];
    const missing = expected.filter((name) => !installed.includes(name));
    return { id: `hooks.${source}`, status: missing.length ? "warning" : "ok", message: `${installed.filter((name) => expected.includes(name)).length}/${expected.length} managed hooks configured${missing.length ? `. Missing ${missing.join(", ")}` : ""}${source === "codex" ? ". Review hook trust in Codex separately." : ""}` };
  } catch { return { id: `hooks.${source}`, status: "error", message: "Could not parse agent hook settings" }; }
}

function checkDatabase(location: Paths): Check {
  if (!existsSync(location.database)) return { id: "database", status: "info", message: "No database yet; it will be created on first use" };
  let database: DatabaseSync | undefined;
  try {
    database = new DatabaseSync(location.database, { readOnly: true });
    const rows = database.prepare("PRAGMA quick_check").all();
    const version = Number(database.prepare("PRAGMA user_version").get()?.user_version);
    if (version > STORAGE_SCHEMA_VERSION) return { id: "database", status: "error", message: "Database requires a newer version of wagliu-faticat" };
    const valid = rows.length === 1 && Object.values(rows[0] ?? {})[0] === "ok";
    return { id: "database", status: valid ? "ok" : "error", message: valid ? `SQLite quick_check passed (schema ${version})` : "SQLite integrity check failed" };
  } catch { return { id: "database", status: "error", message: "Database unavailable or invalid" }; }
  finally { database?.close(); }
}

function checkDesktop(config: Config): Check[] {
  if (!config.monitorHuman) return [{ id: "desktop", status: "info", message: "Human monitoring is disabled" }];
  const mac = process.platform === "darwin";
  const wayland = process.env.XDG_SESSION_TYPE === "wayland" || Boolean(process.env.WAYLAND_DISPLAY);
  const windowTools = mac ? ["osascript"] : wayland ? ["kdotool"] : ["xprop"];
  const idleTools = mac ? ["ioreg"] : wayland ? ["swayidle", "gdbus", "qdbus6"] : ["xprintidle", "gdbus", "qdbus6"];
  const candidates = (names: string[]) => names.filter((name) => executableAvailable(name));
  const window = candidates(windowTools);
  const idle = [...(wayland ? ["native ext_idle_notifier_v1"] : []), ...candidates(idleTools)];
  const environment = mac ? "macOS" : wayland ? "Wayland" : "X11 or headless";
  return [
    { id: "desktop.window", status: window.length || config.activityWatch ? "info" : "warning", message: `${environment}: window candidates ${window.join(", ") || "none"}${config.activityWatch ? "; ActivityWatch enabled" : ""}` },
    { id: "desktop.idle", status: idle.length || config.activityWatch ? "info" : "warning", message: `${environment}: idle candidates ${idle.join(", ") || "none"}. Actual compositor support and permissions require a live sample.` },
  ];
}

export async function diagnose(location: Paths): Promise<{ version: string; checks: Check[]; ok: boolean }> {
  const supported = process.platform === "linux" || process.platform === "darwin";
  const checks: Check[] = [
    { id: "runtime", status: Number(process.versions.node.split(".")[0]) >= 24 ? "ok" : "error", message: `Node.js ${process.versions.node}` },
    { id: "platform", status: supported ? "ok" : "warning", message: `${process.platform}/${process.arch}` },
    checkExecutable("git"), checkExecutable("claude"), checkExecutable("codex"), checkHooks("claude"), checkHooks("codex"), checkDatabase(location),
  ];
  try {
    const config = loadConfig(location);
    checks.push({ id: "config", status: "ok", message: `Configuration valid; retention ${config.retentionDays === null ? "unlimited" : `${config.retentionDays} days`}; tracking ${config.paused ? "paused" : "enabled"}` });
    checks.push(...checkDesktop(config));
    if (config.activityWatch) {
      try {
        const response = await fetch("http://127.0.0.1:5600/api/0/info", { signal: AbortSignal.timeout(700), redirect: "error" });
        checks.push({ id: "activitywatch", status: response.ok ? "ok" : "warning", message: response.ok ? "Local ActivityWatch endpoint reachable" : "Local ActivityWatch endpoint did not return success" });
      } catch { checks.push({ id: "activitywatch", status: "warning", message: "Local ActivityWatch endpoint unavailable" }); }
    }
  } catch { checks.push({ id: "config", status: "error", message: "Invalid configuration" }); }
  try {
    const status = await daemonStatus(location) as { running: boolean; reachable?: boolean; desktop?: string; lastError?: string; recovery?: RecoveryStatus; queue?: { pending: number; temporary: number; quarantined: number } };
    checks.push({ id: "daemon", status: status.running ? "ok" : "info", message: status.running ? "Daemon reachable" : "Daemon stopped; diagnosis did not start it" });
    if (!status.running && status.reachable === false && status.recovery?.workerPid) checks.push({ id: "daemon.socket", status: "warning", message: "Worker process is present but its IPC endpoint is unreachable" });
    if (status.recovery) {
      const recovery = status.recovery;
      checks.push({ id: "daemon.recovery", status: recovery.desired && (!recovery.supervisorPid || !recovery.workerPid) ? "warning" : "ok", message: recovery.desired ? `Automatic recovery enabled; ${recovery.restartCount} recorded restarts${recovery.lastFailure ? `; last failure: ${recovery.lastFailure}` : ""}` : "Recovery is stopped until explicitly started" });
    }
    if (status.queue) checks.push({ id: "daemon.queue", status: status.queue.pending || status.queue.temporary || status.queue.quarantined ? "warning" : "ok", message: `${status.queue.pending} pending, ${status.queue.temporary} temporary, ${status.queue.quarantined} quarantined events` });
    if (status.desktop) checks.push({ id: "desktop.live", status: status.desktop.includes("unavailable") ? "warning" : "info", message: status.desktop });
    if (status.lastError) checks.push({ id: "daemon.error", status: "warning", message: "The daemon reported a recent collector or queue error; inspect status locally" });
  } catch { checks.push({ id: "daemon", status: "error", message: "Daemon socket did not respond correctly" }); }
  return { version: APP_VERSION, checks, ok: !checks.some((check) => check.status === "error") };
}
