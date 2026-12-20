import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { closeSync, existsSync, openSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import type { Paths } from "../core/config.js";
import { invocation } from "../core/runtime.js";
import { Coordination, OwnerBusyError } from "./coordination.js";
import type { Owner, RecoveryState } from "./coordination.js";
import { request } from "./ipc.js";

function current(state: RecoveryState, generation: number): boolean {
  return state.desired && state.generation === generation;
}

export function setRecoveryIntent(location: Paths, desired: boolean): RecoveryState {
  const control = new Coordination(location);
  try { return control.setDesired(desired); } finally { control.close(); }
}

/** Start a detached supervisor only when tracking was explicitly requested. */
export function ensureSupervisor(location: Paths, cli: string): void {
  if (!existsSync(location.control)) return;
  const control = new Coordination(location);
  try {
    const state = control.state();
    if (!state.desired || control.owner("supervisor")) return;
    const fd = openSync(location.log, "a", 0o600);
    try {
      const [executable, ...args] = invocation(cli, "daemon", "supervise", String(state.generation));
      const child = spawn(executable, args, { detached: true, env: { ...process.env, WAGLIU_HOME: location.home }, stdio: ["ignore", fd, fd] });
      child.once("error", () => { /* The next hook or explicit start can retry. */ });
      child.unref();
    } finally { closeSync(fd); }
  } finally { control.close(); }
}

export async function supervise(location: Paths, cli: string, generation: number): Promise<void> {
  const control = new Coordination(location);
  if (!current(control.state(), generation)) { control.close(); return; }
  let owner: Owner;
  try { owner = control.acquire("supervisor", generation); }
  catch (error) { control.close(); if (error instanceof OwnerBusyError) return; throw error; }
  let child: ChildProcess | undefined;
  let childResult: { reason: string; lifetime: number } | undefined;
  let observedWorker: string | undefined;
  let stopping = false;
  let failures = 0;
  let retryAt = 0;
  const terminate = (): void => { stopping = true; };
  const interrupt = (): void => { control.setDesired(false, generation); stopping = true; };
  process.once("SIGTERM", terminate);
  process.once("SIGINT", interrupt);
  const recordFailure = (reason: string, lifetime = 0): void => {
    if (!current(control.state(), generation)) return;
    failures = lifetime >= 30000 ? 1 : failures + 1;
    retryAt = Date.now() + Math.min(30000, 250 * 2 ** Math.min(failures - 1, 7));
    control.workerFailed(generation, reason);
  };
  try {
    while (!stopping && current(control.state(), generation)) {
      const worker = control.owner("writer");
      if (childResult) {
        recordFailure(childResult.reason, childResult.lifetime);
        childResult = undefined;
        observedWorker = undefined;
      }
      if (worker?.generation === generation) observedWorker = worker.token;
      else if (observedWorker && !child) {
        recordFailure("worker process disappeared");
        observedWorker = undefined;
      }
      if (!worker && !child && Date.now() >= retryAt) {
        const [executable, ...args] = invocation(cli, "daemon", "worker", String(generation));
        const startedAt = Date.now();
        const spawned = spawn(executable, args, { env: { ...process.env, WAGLIU_HOME: location.home }, stdio: ["ignore", "inherit", "inherit"] });
        child = spawned;
        const ended = (reason: string): void => {
          if (child !== spawned) return;
          child = undefined;
          childResult = { reason, lifetime: Date.now() - startedAt };
        };
        spawned.once("error", (error) => ended(`worker spawn failed: ${(error as NodeJS.ErrnoException).code ?? "unknown"}`));
        spawned.once("exit", (code, signal) => ended(`worker exited: ${signal ?? code ?? "unknown"}`));
      }
      await delay(worker || child ? 500 : 200);
    }
  } finally {
    process.off("SIGTERM", terminate);
    process.off("SIGINT", interrupt);
    // Keep ownership until the worker has been asked to close. A new generation is never targeted.
    if (child) child.kill("SIGTERM");
    else if (control.owner("writer")?.generation === generation) {
      try { await request(location.socket, { action: "stop", data: { generation } }, 500); } catch { /* worker also checks generation and supervisor state */ }
    }
    for (let attempt = 0; attempt < 30 && (child || control.owner("writer")?.generation === generation); attempt++) await delay(100);
    if (child) { child.kill("SIGKILL"); await delay(100); }
    control.release(owner);
    control.close();
  }
}

export async function startDaemon(location: Paths, cli: string): Promise<void> {
  const enabled = setRecoveryIntent(location, true);
  for (let attempt = 0; attempt < 100; attempt++) {
    const control = new Coordination(location);
    try {
      if (!current(control.state(), enabled.generation)) throw new Error("Daemon start was cancelled");
      try {
        const ping = await request(location.socket, { action: "ping" }, 300) as { generation?: number };
        if (ping.generation === undefined) return; // Version 0.2 worker, preserve the existing running process.
        if (ping.generation === enabled.generation && control.owner("supervisor")) return;
      } catch { /* worker not ready yet */ }
    } finally { control.close(); }
    if (attempt % 5 === 0) ensureSupervisor(location, cli);
    await delay(100);
  }
  throw new Error(`Daemon did not start. Recovery remains enabled. See ${location.log}`);
}

export async function stopDaemon(location: Paths): Promise<void> {
  const stopped = setRecoveryIntent(location, false);
  // The generation check protects a concurrently requested fresh start.
  const control = new Coordination(location);
  try {
    if (control.state().desired) return;
    try { await request(location.socket, { action: "stop", data: { beforeGeneration: stopped.generation } }, 1000); }
    catch (error) {
      if (!["ENOENT", "ECONNREFUSED"].includes((error as NodeJS.ErrnoException).code ?? "") && !(error instanceof Error && /closed connection|timed out/.test(error.message))) throw error;
    }
    for (let attempt = 0; attempt < 60; attempt++) {
      if (control.state().desired) return;
      const supervisor = control.owner("supervisor");
      const worker = control.owner("writer");
      if (!supervisor && (!worker || worker.generation === 0) && !existsSync(location.socket)) return;
      if (!supervisor && (!worker || worker.generation === 0)) {
        try { await request(location.socket, { action: "ping" }, 100); } catch { return; }
      }
      await delay(100);
    }
    throw new Error("Daemon did not stop in time");
  } finally { control.close(); }
}
