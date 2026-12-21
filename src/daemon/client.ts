import type { Paths } from "../core/config.js";
import { request } from "./ipc.js";
import { runOffline } from "./main.js";
import { OwnerBusyError, recoveryStatus } from "./coordination.js";
import { setTimeout as delay } from "node:timers/promises";
import { queueStatus } from "./queue.js";

export function daemonUnavailable(error: unknown): boolean {
  return ["ENOENT", "ECONNREFUSED"].includes((error as NodeJS.ErrnoException).code ?? "");
}

const readActions = new Set(["report", "replay.preview", "approved", "sessions.list", "projects", "config.get", "status", "metrics"]);
export function interruptedTransport(error: unknown): boolean {
  return ["ECONNRESET", "EPIPE", "ETIMEDOUT"].includes((error as NodeJS.ErrnoException).code ?? "") || (error instanceof Error && /^(Daemon closed connection|Local daemon request timed out)$/.test(error.message));
}

/** Use the existing writer, or take the offline writer lock without starting collectors. */
export async function callService(location: Paths, action: string, data?: unknown): Promise<unknown> {
  const deadline = Date.now() + 15000;
  for (let attempt = 0; attempt < 30 && Date.now() < deadline; attempt++) {
    try { return await request(location.socket, { action, data }, Math.max(100, deadline - Date.now())); }
    catch (error) {
      if (!daemonUnavailable(error)) {
        if (!interruptedTransport(error)) throw error;
        if (!readActions.has(action)) throw new Error("Connection interrupted while applying a change; inspect the recovered history before retrying", { cause: error });
        await delay(100);
        continue;
      }
      try { return runOffline(location, { action, data }); }
      catch (failure) { if (!(failure instanceof OwnerBusyError)) throw failure; }
      await delay(100);
    }
  }
  throw new Error("Local writer is busy; retry after daemon recovery");
}

export async function daemonStatus(location: Paths): Promise<unknown> {
  try { return { ...(await request(location.socket, { action: "status" }) as object), reachable: true }; }
  catch (error) {
    if (!daemonUnavailable(error) && !interruptedTransport(error)) throw error;
    return { running: false, reachable: false, home: location.home, recovery: recoveryStatus(location), queue: queueStatus(location) };
  }
}
