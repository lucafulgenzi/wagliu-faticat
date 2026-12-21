import { execFile, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { basename } from "node:path";
import { candidatesFrom } from "../core/events.js";
import { isExcluded } from "../core/config.js";
import type { Config } from "../core/config.js";
import type { ActivityEvent, WorkspaceContext } from "../core/types.js";

const exec = promisify(execFile);
async function command(program: string, args: string[]): Promise<string | undefined> {
  try { return (await exec(program, args, { timeout: 1000, maxBuffer: 65536, encoding: "utf8" })).stdout.trim(); }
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

  read(seconds: number): number | undefined {
    if (this.child && this.threshold !== seconds) this.close();
    if (!this.child && Date.now() >= this.retryAt) {
      this.threshold = seconds;
      this.idle = false;
      this.retryAt = Date.now() + 60000;
      // Explicitly ignore the user's swayidle configuration. These callbacks only emit a status signal.
      const child = spawn("swayidle", ["-C", "/dev/null", "-w", "timeout", String(seconds), "printf 'idle\\n'", "resume", "printf 'active\\n'"], { stdio: ["ignore", "pipe", "ignore"] });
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

async function linux(idleWatcher: WaylandIdle, threshold: number): Promise<DesktopReading> {
  const wayland = process.env.XDG_SESSION_TYPE === "wayland" || Boolean(process.env.WAYLAND_DISPLAY);
  let idleSeconds: number | undefined;
  const xIdle = !wayland && await command("xprintidle", []);
  if (xIdle && /^\d+$/.test(xIdle)) idleSeconds = Number(xIdle) / 1000;
  if (idleSeconds === undefined) {
    const gnome = await command("gdbus", ["call", "--session", "--dest", "org.gnome.Mutter.IdleMonitor", "--object-path", "/org/gnome/Mutter/IdleMonitor/Core", "--method", "org.gnome.Mutter.IdleMonitor.GetIdletime"]);
    const match = gnome?.match(/uint64\s+(\d+)/);
    if (match) idleSeconds = Number(match[1]) / 1000;
  }
  if (idleSeconds === undefined) {
    const kde = await command("qdbus6", ["org.freedesktop.ScreenSaver", "/ScreenSaver", "org.freedesktop.ScreenSaver.GetSessionIdleTime"]);
    if (kde && /^\d+$/.test(kde)) idleSeconds = Number(kde);
  }
  if (wayland) {
    if (idleSeconds === undefined) idleSeconds = idleWatcher.read(threshold);
    else idleWatcher.close();
    const id = await command("kdotool", ["getactivewindow"]);
    if (!id) return { idleSeconds, provider: "wayland (window unavailable)" };
    const [app, title] = await Promise.all([command("kdotool", ["getwindowclassname", id]), command("kdotool", ["getwindowname", id])]);
    return { idleSeconds, app, title, provider: "kdotool" };
  }
  const root = await command("xprop", ["-root", "_NET_ACTIVE_WINDOW"]);
  const id = root?.match(/0x[0-9a-f]+/i)?.[0];
  const info = id && id !== "0x0" ? await command("xprop", ["-id", id, "WM_CLASS", "_NET_WM_NAME", "WM_NAME"]) : undefined;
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
      this.status = "paused";
      return;
    }
    if (this.lastSample && now - this.lastSample > config.sampleSeconds * 3000) this.emit("system.suspended", this.lastSample, emit);
    this.lastSample = now;
    const external = this.readOverride ? await this.readOverride(config) : config.activityWatch ? await activityWatch() : undefined;
    if (external) this.idleWatcher.close();
    const reading = external ?? (process.platform === "darwin" ? await mac() : await linux(this.idleWatcher, config.idleSeconds));
    if (this.closed) { this.idleWatcher.close(); return; }
    this.status = `${reading.provider}; idle ${reading.idleSeconds === undefined ? "unavailable" : "available"}; window ${reading.app ? "available" : "unavailable"}`;
    const workspace = matchWorkspace(reading.title, workspaces);
    if (reading.idleSeconds === undefined || reading.idleSeconds >= config.idleSeconds || isExcluded(config, workspace?.worktree, reading.app)
      || isExcluded(config, workspace?.repository) || config.excludedPaths.some((path) => reading.title?.includes(path))) {
      if (this.lastKind !== "human.idle") this.emit("human.idle", now, emit);
      return;
    }
    const event: ActivityEvent = { id: randomUUID(), version: 1, source: "desktop", type: "human.active", at: now, session: this.sessionFor(now), app: reading.app?.slice(0, 512), repository: workspace?.repository, worktree: workspace?.worktree, candidates: candidatesFrom(reading.title, "window") };
    this.lastKind = event.type;
    emit(event);
  }

  close(): void { this.closed = true; this.idleWatcher.close(); }

  private sessionFor(at: number): string { return `${this.session}:${new Date(at).toISOString().slice(0, 10)}`; }

  private emit(type: ActivityEvent["type"], at: number, emit: (event: ActivityEvent) => void): void {
    this.lastKind = type;
    emit({ id: randomUUID(), version: 1, source: "desktop", type, at, session: this.sessionFor(at), candidates: [] });
  }
}
