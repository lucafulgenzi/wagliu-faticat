import { existsSync, unlinkSync, writeFileSync, readFileSync, openSync, closeSync, statSync } from "node:fs";
import { spawn } from "node:child_process";
import type { Paths } from "../core/config.js";
import { loadConfig } from "../core/config.js";
import { invocation } from "../core/runtime.js";
import { Store } from "../storage/store.js";
import { DesktopCollector } from "../collectors/desktop.js";
import { listen, request } from "./ipc.js";
import type { Request } from "./ipc.js";
import { drain } from "./queue.js";
import { Service } from "./service.js";

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function acquire(location: Paths): void {
  try { writeFileSync(location.pid, String(process.pid), { flag: "wx", mode: 0o600 }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const pid = Number(readFileSync(location.pid, "utf8"));
    let alive = Number.isSafeInteger(pid) && pid > 0;
    if (!alive && Date.now() - statSync(location.pid).mtimeMs < 5000) throw new Error("Daemon already starting");
    if (alive) try { process.kill(pid, 0); } catch (failure) { if ((failure as NodeJS.ErrnoException).code === "ESRCH") alive = false; }
    if (alive) throw new Error("Daemon already starting or running");
    unlinkSync(location.pid);
    writeFileSync(location.pid, String(process.pid), { flag: "wx", mode: 0o600 });
  }
}

export async function runDaemon(location: Paths): Promise<void> {
  acquire(location);
  let store: Store | undefined;
  let cleanup: ReturnType<typeof setInterval> | undefined;
  let sampling: ReturnType<typeof setTimeout> | undefined;
  let stopping = false;
  try {
    store = new Store(location.database);
    const database = store;
    const desktop = new DesktopCollector();
    const service = new Service(database, location, () => desktop.status);
    let lastPrune = 0;
    let lastError: string | undefined;
    const server = await listen(location.socket, (message) => {
      if (message.action === "stop") { setTimeout(shutdown, 20); return { stopping: true }; }
      if (message.action === "metrics") return { at: Date.now(), cpu: process.cpuUsage(), memory: process.memoryUsage(), uptime: process.uptime() };
      if (message.action === "status") return { ...(service.handle(message) as object), lastError };
      return service.handle(message);
    });
    const cycle = (): void => {
      try {
        drain(location, database);
        if (Date.now() - lastPrune > 3600000) { service.handle({ action: "prune" }); lastPrune = Date.now(); }
      } catch (error) { lastError = error instanceof Error ? error.message : "Queue error"; }
    };
    const sample = async (): Promise<void> => {
      if (stopping) return;
      let seconds = 15;
      try {
        const config = loadConfig(location);
        seconds = config.sampleSeconds;
        await desktop.sample(config, (event) => { if (!stopping) database.ingest(event); }, database.workspaces());
      } catch (error) { lastError = error instanceof Error ? error.message : "Desktop error"; }
      if (!stopping) sampling = setTimeout(() => void sample(), seconds * 1000);
    };
    function shutdown(): void {
      if (stopping) return;
      stopping = true;
      clearInterval(cleanup);
      clearTimeout(sampling);
      desktop.close();
      server.close(() => {
        database.close();
        store = undefined;
        if (existsSync(location.pid)) unlinkSync(location.pid);
        if (existsSync(location.socket)) unlinkSync(location.socket);
        process.exitCode = 0;
      });
      server.unref();
    }
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
    cycle();
    cleanup = setInterval(cycle, 3000);
    void sample();
    await new Promise<void>((resolve) => server.once("close", resolve));
  } catch (error) {
    store?.close();
    if (existsSync(location.pid)) unlinkSync(location.pid);
    throw error;
  }
}

export async function startDaemon(location: Paths, cli: string): Promise<void> {
  try { await request(location.socket, { action: "ping" }, 300); return; } catch { /* start local daemon */ }
  const fd = openSync(location.log, "a", 0o600);
  try {
    const [executable, ...args] = invocation(cli, "daemon", "run");
    const child = spawn(executable, args, { detached: true, env: { ...process.env, WAGLIU_HOME: location.home }, stdio: ["ignore", fd, fd] });
    child.unref();
  } finally { closeSync(fd); }
  for (let attempt = 0; attempt < 30; attempt++) {
    await delay(100);
    try { await request(location.socket, { action: "ping" }, 300); return; } catch { /* allow start-up */ }
  }
  throw new Error(`Daemon did not start. See ${location.log}`);
}

export async function stopDaemon(location: Paths): Promise<void> {
  try { await request(location.socket, { action: "stop" }, 1000); }
  catch (error) { if (!["ENOENT", "ECONNREFUSED"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error; return; }
  for (let attempt = 0; attempt < 50; attempt++) {
    await delay(100);
    if (!existsSync(location.pid)) return;
  }
  throw new Error("Daemon did not stop in time");
}

// A stopped daemon stays stopped. Occasional offline CLI operations take the same
// exclusive writer lock and use the domain service without starting collectors.
export function runOffline(location: Paths, message: Request): unknown {
  acquire(location);
  let store: Store | undefined;
  try {
    store = new Store(location.database);
    drain(location, store);
    return new Service(store, location).handle(message);
  } finally {
    store?.close();
    if (existsSync(location.pid)) unlinkSync(location.pid);
  }
}
