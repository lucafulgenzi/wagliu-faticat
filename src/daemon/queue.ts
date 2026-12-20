import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync, renameSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { atomicJson } from "../core/config.js";
import type { Paths } from "../core/config.js";
import type { ActivityEvent } from "../core/types.js";
import { validateEvent } from "../core/events.js";
import type { Store } from "../storage/store.js";
import { request } from "./ipc.js";

function remove(path: string): void { try { unlinkSync(path); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; } }
export async function deliver(location: Paths, input: ActivityEvent): Promise<void> {
  const event = validateEvent(input);
  const file = join(location.queue, `${randomUUID()}.json`);
  atomicJson(file, event);
  try { await request(location.socket, { action: "ingest", data: event }, 500); remove(file); }
  catch { /* durable queue will be drained when the daemon is available */ }
}

export function drain(location: Paths, store: Store): number {
  let count = 0;
  for (const name of readdirSync(location.queue).filter((file) => file.endsWith(".json")).slice(0, 1000)) {
    const file = join(location.queue, name);
    let input: unknown;
    try { input = validateEvent(JSON.parse(readFileSync(file, "utf8"))); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      try { renameSync(file, `${file}.invalid`); } catch (renameError) { if ((renameError as NodeJS.ErrnoException).code !== "ENOENT") throw renameError; }
      continue;
    }
    try { store.ingest(input); }
    catch (error) {
      if (!(error instanceof Error) || error.message !== "Event ID reused with different content") throw error;
      try { renameSync(file, `${file}.invalid`); } catch (failure) { if ((failure as NodeJS.ErrnoException).code !== "ENOENT") throw failure; }
      continue;
    }
    remove(file);
    count++;
  }
  return count;
}
