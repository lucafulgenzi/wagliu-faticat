import { execFile, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { homedir, hostname } from "node:os";
import { basename, join } from "node:path";
import { existsSync } from "node:fs";
import { candidatesFrom } from "../core/events.js";
import { isExcluded } from "../core/config.js";
import type { Config } from "../core/config.js";
import type { ActivityEvent, WorkspaceContext } from "../core/types.js";
import { desktopEnvironment, NativeWaylandIdle, waylandSocket } from "./wayland.js";

const exec = promisify(execFile);
async function command(program: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string | undefined> {
  try { return (await exec(program, args, { timeout: 1000, maxBuffer: 65536, encoding: "utf8", env })).stdout.trim(); }
  catch { return undefined; }
}

export type DesktopReading = { idleSeconds?: number; app?: string; title?: string; provider: string };

async function activityWatch(): Promise<DesktopReading | undefined> {
  try {
    const base = "http://127.0.0.1:5600/api/0";
    const get = async (path: string): Promise<unknown> => {
      const response = await fetch(`${base}${path}`, { signal: AbortSignal.timeout(1000), redirect: "error" });
      if (!response.ok) throw new Error("ActivityWatch unavailable");
      return response.json();
    };
    const buckets = Object.values(await get("/buckets/") as Record<string, { id: string; type: string; hostname?: string }>);
    const latest = async (type: string): Promise<Record<string, unknown> | undefined> => {
      const matching = buckets.filter((item) => item.type === type);
      const bucket = matching.find((item) => item.hostname === hostname()) ?? (matching.length === 1 && !matching[0]?.hostname ? matching[0] : undefined);
      if (!bucket) return undefined;
      const results = await get(`/buckets/${encodeURIComponent(bucket.id)}/events?limit=1`) as { timestamp: string; duration: number; data: Record<string, unknown> }[];
      const event = results[0];
      if (!event || Date.now() - (Date.parse(event.timestamp) + event.duration * 1000) > 180000) return undefined;
      return event.data;
    };
    const [afk, window] = await Promise.all([latest("afkstatus"), latest("currentwindow")]);
    if (!afk || !["afk", "not-afk"].includes(String(afk.status))) return undefined;
    return { idleSeconds: afk.status === "afk" ? Infinity : 0, app: typeof window?.app === "string" ? window.app : undefined, title: typeof window?.title === "string" ? window.title : undefined, provider: "activitywatch" };
  } catch { return undefined; }
}

class WaylandIdle {
  private child?: ChildProcess;
  private threshold = 0;
  private idle = false;
  private retryAt = 0;

  read(seconds: number, env?: NodeJS.ProcessEnv): number | undefined {
    if (this.child && this.threshold !== seconds) this.close();
    if (!this.child && Date.now() >= this.retryAt) {
      this.threshold = seconds;
      this.idle = false;
      this.retryAt = Date.now() + 60000;
      // Explicitly ignore the user's swayidle configuration. These callbacks only emit a status signal.
      const child = spawn("swayidle", ["-C", "/dev/null", "-w", "timeout", String(seconds), "printf 'idle\\n'", "resume", "printf 'active\\n'"], { stdio: ["ignore", "pipe", "ignore"], env });
      this.child = child;
      let pending = "";
      child.stdout?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => {
        if (this.child !== child) return;
        pending += chunk;
        let newline: number;
        while ((newline = pending.indexOf("\n")) >= 0) {
          const line = pending.slice(0, newline);
          pending = pending.slice(newline + 1);
          if (line === "idle") this.idle = true;
          else if (line === "active") this.idle = false;
        }
        if (pending.length > 1024) pending = "";
      });
      const ended = (): void => { if (this.child === child) this.child = undefined; };
      child.on("error", ended);
      child.on("exit", ended);
      return undefined;
    }
    return this.child?.pid ? (this.idle ? seconds : 0) : undefined;
  }

  close(): void {
    const child = this.child;
    this.child = undefined;
    this.retryAt = 0;
    child?.kill();
  }
}

async function linux(idleWatcher: WaylandIdle, nativeIdle: NativeWaylandIdle, threshold: number, environment: NodeJS.ProcessEnv): Promise<DesktopReading> {
  const wayland = environment.XDG_SESSION_TYPE === "wayland" || Boolean(environment.WAYLAND_DISPLAY);
  let idleSeconds: number | undefined;
  const xIdle = !wayland && await command("xprintidle", [], environment);
  if (xIdle && /^\d+$/.test(xIdle)) idleSeconds = Number(xIdle) / 1000;
  if (idleSeconds === undefined) {
    const gnome = await command("gdbus", ["call", "--session", "--dest", "org.gnome.Mutter.IdleMonitor", "--object-path", "/org/gnome/Mutter/IdleMonitor/Core", "--method", "org.gnome.Mutter.IdleMonitor.GetIdletime"], environment);
    const match = gnome?.match(/uint64\s+(\d+)/);
    if (match) idleSeconds = Number(match[1]) / 1000;
  }
  if (idleSeconds === undefined) {
    const kde = await command("qdbus6", ["org.freedesktop.ScreenSaver", "/ScreenSaver", "org.freedesktop.ScreenSaver.GetSessionIdleTime"], environment);
    if (kde && /^\d+$/.test(kde)) idleSeconds = Number(kde);
  }
  if (wayland) {
    if (idleSeconds === undefined) idleSeconds = nativeIdle.read(waylandSocket(environment), threshold);
    else nativeIdle.close();
    if (idleSeconds === undefined && !nativeIdle.connected) idleSeconds = idleWatcher.read(threshold, environment);
    else idleWatcher.close();
    const installed = join(homedir(), ".local", "bin", "kdotool");
    const windowTool = existsSync(installed) ? installed : "kdotool";
    const id = await command(windowTool, ["getactivewindow"], environment);
    const provider = nativeIdle.connected ? "wayland native idle" : "wayland";
    if (!id) return { idleSeconds, provider };
    const [app, title] = await Promise.all([command(windowTool, ["getwindowclassname", id], environment), command(windowTool, ["getwindowname", id], environment)]);
    return { idleSeconds, app, title, provider: `${provider}; kdotool` };
  }
  nativeIdle.close();
  idleWatcher.close();
  const root = await command("xprop", ["-root", "_NET_ACTIVE_WINDOW"], environment);
  const id = root?.match(/0x[0-9a-f]+/i)?.[0];
  const info = id && id !== "0x0" ? await command("xprop", ["-id", id, "WM_CLASS", "_NET_WM_NAME", "WM_NAME"], environment) : undefined;
  const app = info?.match(/WM_CLASS[^=]*=\s*"[^"]*",\s*"([^"]*)"/)?.[1];
  const title = info?.match(/(?:_NET_WM_NAME|WM_NAME)[^=]*=\s*"(.*)"/)?.[1];
  return { idleSeconds, app, title, provider: "x11" };
}

async function mac(): Promise<DesktopReading> {
  const [idle, window] = await Promise.all([
    command("ioreg", ["-c", "IOHIDSystem", "-d", "4"]),
    command("osascript", ["-e", 'tell application "System Events"', "-e", 'tell first application process whose frontmost is true', "-e", 'set appName to name', "-e", 'try', "-e", 'set windowName to name of front window', "-e", 'on error', "-e", 'set windowName to ""', "-e", 'end try', "-e", 'return appName & linefeed & windowName', "-e", 'end tell', "-e", 'end tell']),
  ]);
  const idleNanos = idle?.match(/"HIDIdleTime"\s*=\s*(\d+)/)?.[1];
  const [app, title] = window?.split("\n") ?? [];
  return { idleSeconds: idleNanos === undefined ? undefined : Number(idleNanos) / 1e9, app, title, provider: "macos" };
}

export function matchWorkspace(title: string | undefined, workspaces: WorkspaceContext[]): WorkspaceContext | undefined {
  if (!title) return undefined;
  const byPath = workspaces.filter((item) => title.includes(item.worktree)).sort((a, b) => b.worktree.length - a.worktree.length);
  if (byPath.length) return byPath[0];
  const matches = workspaces.filter((item) => {
    const name = basename(item.worktree);
    if (name.length < 3) return false;
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(^|[^a-zA-Z0-9_-])${escaped}($|[^a-zA-Z0-9_-])`, "i").test(title);
  });
  return matches.length === 1 ? matches[0] : undefined;
}

export class DesktopCollector {
  private readonly session = randomUUID();
  private readonly idleWatcher = new WaylandIdle();
  private readonly nativeIdle = new NativeWaylandIdle();
  private environment = process.env;
  private environmentCheckedAt = 0;
  private closed = false;
  private lastSample = 0;
  private lastKind: ActivityEvent["type"] | undefined;
  status = "not sampled";

  constructor(private readonly readOverride?: (config: Config) => Promise<DesktopReading>) {}

  async sample(config: Config, emit: (event: ActivityEvent) => void, workspaces: WorkspaceContext[] = []): Promise<void> {
    if (this.closed) return;
    const now = Date.now();
    if (config.paused || !config.monitorHuman) {
      if (this.lastKind === "human.active") this.emit("human.idle", now, emit);
      this.idleWatcher.close();
      this.nativeIdle.close();
      this.status = "paused";
      return;
    }
    if (this.lastSample && now - this.lastSample > config.sampleSeconds * 3000) this.emit("system.suspended", this.lastSample, emit);
    this.lastSample = now;
    const external = this.readOverride ? await this.readOverride(config) : config.activityWatch ? await activityWatch() : undefined;
    if (external) { this.idleWatcher.close(); this.nativeIdle.close(); }
    if (!external && process.platform === "linux" && now - this.environmentCheckedAt >= 30000) {
      this.environmentCheckedAt = now;
      this.environment = desktopEnvironment(process.env, await command("systemctl", ["--user", "show-environment"]) ?? "");
    }
    const reading = external ?? (process.platform === "darwin" ? await mac() : await linux(this.idleWatcher, this.nativeIdle, config.idleSeconds, this.environment));
    if (this.closed) { this.idleWatcher.close(); this.nativeIdle.close(); return; }
    this.status = `${reading.provider}; idle ${reading.idleSeconds === undefined ? "unavailable" : "available"}; window ${reading.app ? "available" : "unavailable"}`;
    const workspace = matchWorkspace(reading.title, workspaces);
    if (reading.idleSeconds === undefined) {
      if (this.lastKind !== "human.unavailable") this.emit("human.unavailable", now, emit);
      return;
    }
    if (reading.idleSeconds >= config.idleSeconds || isExcluded(config, workspace?.worktree, reading.app)
      || isExcluded(config, workspace?.repository) || config.excludedPaths.some((path) => reading.title?.includes(path))) {
      if (this.lastKind !== "human.idle") this.emit("human.idle", now, emit);
      return;
    }
    const event: ActivityEvent = { id: randomUUID(), version: 1, source: "desktop", type: "human.active", at: now, session: this.sessionFor(now), app: reading.app?.slice(0, 512), repository: workspace?.repository, worktree: workspace?.worktree, candidates: candidatesFrom(reading.title, "window") };
    this.lastKind = event.type;
    emit(event);
  }

  close(): void { this.closed = true; this.idleWatcher.close(); this.nativeIdle.close(); }

  private sessionFor(at: number): string { return `${this.session}:${new Date(at).toISOString().slice(0, 10)}`; }

  private emit(type: ActivityEvent["type"], at: number, emit: (event: ActivityEvent) => void): void {
    this.lastKind = type;
    emit({ id: randomUUID(), version: 1, source: "desktop", type, at, session: this.sessionFor(at), candidates: [] });
  }
}
