import type { Paths } from "../core/config.js";
import { request } from "./ipc.js";
import { runOffline } from "./main.js";

export function daemonUnavailable(error: unknown): boolean {
  return ["ENOENT", "ECONNREFUSED"].includes((error as NodeJS.ErrnoException).code ?? "");
}

/** Use the existing writer, or take the offline writer lock without starting collectors. */
export async function callService(location: Paths, action: string, data?: unknown): Promise<unknown> {
  try { return await request(location.socket, { action, data }, 15000); }
  catch (error) {
    if (!daemonUnavailable(error)) throw error;
    return runOffline(location, { action, data });
  }
}

export async function daemonStatus(location: Paths): Promise<unknown> {
  try { return await request(location.socket, { action: "status" }); }
  catch (error) {
    if (!daemonUnavailable(error)) throw error;
    return { running: false, home: location.home };
  }
}
