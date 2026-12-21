import { existsSync, unlinkSync } from "node:fs";
import type { Paths } from "../core/config.js";
import { loadConfig } from "../core/config.js";
import { Store } from "../storage/store.js";
import { DesktopCollector } from "../collectors/desktop.js";
import { listen } from "./ipc.js";
import type { Request } from "./ipc.js";
import { drain } from "./queue.js";
import { Service } from "./service.js";
import { Coordination } from "./coordination.js";
import type { Owner } from "./coordination.js";
import { bootInfo } from "./processes.js";
import { ensureSupervisor } from "./supervisor.js";
export { startDaemon, stopDaemon, supervise, setRecoveryIntent } from "./supervisor.js";

export async function runDaemon(location: Paths, cli: string, generation: number): Promise<void> {
  const control = new Coordination(location);
  let owner: Owner;
  try { owner = control.acquire("writer", generation); } catch (error) { control.close(); throw error; }
  let store: Store | undefined;
  let cleanup: ReturnType<typeof setInterval> | undefined;
  let sampling: ReturnType<typeof setTimeout> | undefined;
  let stopping = false;
  try {
    store = new Store(location.database);
    const database = store;
    const boot = bootInfo();
    if (boot) database.recordBoot(boot);
    // Replay the durable queue before advertising readiness, including events written while offline.
    drain(location, database);
    const desktop = new DesktopCollector();
    const service = new Service(database, location, () => desktop.status);
    let lastPrune = 0;
    let lastError: string | undefined;
    const server = await listen(location.socket, (message) => {
      if (message.action === "ping") return { running: true, generation, pid: process.pid };
      if (message.action === "stop") {
        const data = message.data as { generation?: number; beforeGeneration?: number } | undefined;
        if (data?.generation !== undefined && data.generation !== generation) return { stopping: false };
        if (data?.beforeGeneration !== undefined && (generation >= data.beforeGeneration || control.state().desired)) return { stopping: false };
        setTimeout(shutdown, 20);
        return { stopping: true };
      }
      if (message.action === "metrics") return { at: Date.now(), cpu: process.cpuUsage(), memory: process.memoryUsage(), uptime: process.uptime() };
      if (message.action === "status") return { ...(service.handle(message) as object), lastError, recovery: control.snapshot() };
      return service.handle(message);
    });
    control.workerStarted(generation);
    const cycle = (): void => {
      try {
        const state = control.state();
        if (!state.desired || state.generation !== generation) { shutdown(); return; }
        if (!control.owner("supervisor")) ensureSupervisor(location, cli);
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
        if (existsSync(location.socket)) unlinkSync(location.socket);
        control.release(owner);
        control.close();
        process.exitCode = 0;
      });
      server.unref();
    }
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
    cycle();
    if (!stopping) { cleanup = setInterval(cycle, 3000); void sample(); }
    await new Promise<void>((resolve) => server.once("close", resolve));
  } catch (error) {
    store?.close();
    control.release(owner);
    control.close();
    throw error;
  }
}

// Offline CLI operations take the same transactional writer lock without starting collectors.
export function runOffline(location: Paths, message: Request): unknown {
  const control = new Coordination(location);
  let owner: Owner;
  try { owner = control.acquire("writer", 0); } catch (error) { control.close(); throw error; }
  let store: Store | undefined;
  try {
    store = new Store(location.database);
    if (message.action !== "replay.preview") {
      const boot = bootInfo();
      if (boot) store.recordBoot(boot);
      drain(location, store);
    }
    return new Service(store, location).handle(message);
  } finally {
    store?.close();
    control.release(owner);
    control.close();
  }
}
