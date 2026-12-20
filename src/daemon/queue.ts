import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync, renameSync, lstatSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { atomicJson } from "../core/config.js";
import type { Paths } from "../core/config.js";
import type { ActivityEvent } from "../core/types.js";
import { validateEvent } from "../core/events.js";
import type { Store } from "../storage/store.js";
import { MAX_REQUEST, request } from "./ipc.js";
import { processState } from "./processes.js";

function remove(path: string): void { try { unlinkSync(path); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; } }
function quarantine(path: string): void { try { renameSync(path, `${path}.invalid`); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; } }
const isTemporary = (name: string): boolean => name.includes(".json.") && name.endsWith(".tmp");

export function queueStatus(location: Paths): { pending: number; temporary: number; quarantined: number } {
  const names = readdirSync(location.queue);
  return { pending: names.filter((file) => file.endsWith(".json")).length, temporary: names.filter(isTemporary).length, quarantined: names.filter((file) => file.endsWith(".invalid")).length };
}

export function purgeQueue(location: Paths): void {
  for (const name of readdirSync(location.queue)) if (name.endsWith(".json") || name.endsWith(".invalid") || isTemporary(name)) remove(join(location.queue, name));
}

export async function deliver(location: Paths, input: ActivityEvent): Promise<boolean> {
  const event = validateEvent(input);
  const file = join(location.queue, `${randomUUID()}.json`);
  atomicJson(file, event);
  try { await request(location.socket, { action: "ingest", data: event }, 500); remove(file); return true; }
  catch { return false; /* durable queue will be drained when the daemon is available */ }
}

/** A crash between fsync and rename can leave a complete event in a temporary file. */
function recoverableTemporary(name: string, modified: number): { recover: boolean; abandoned: boolean } {
  const pid = Number(name.match(/\.json\.(\d+)\./)?.[1]);
  const abandoned = Number.isSafeInteger(pid) && pid > 0 && !processState(pid).alive;
  const age = Date.now() - modified;
  // Old-format temporary files lack a writer PID. Read complete valid JSON only once it has aged.
  return { recover: abandoned || age >= 60000, abandoned: abandoned || age >= 86400000 };
}

export function drain(location: Paths, store: Store): number {
  let count = 0;
  let batch: { file: string; event: ActivityEvent }[] = [];
  function flush(): void {
    if (!batch.length) return;
    const outcomes = store.ingestBatch(batch.map((item) => item.event));
    for (const [index, item] of batch.entries()) {
      if (outcomes[index] === "conflict") quarantine(item.file);
      else { remove(item.file); count++; }
    }
    batch = [];
  }
  for (const name of readdirSync(location.queue)) {
    const temporary = isTemporary(name);
    if (!name.endsWith(".json") && !temporary) continue;
    const file = join(location.queue, name);
    let input: ActivityEvent;
    let abandoned = false;
    try {
      const stats = lstatSync(file);
      if (temporary) {
        const state = recoverableTemporary(name, stats.mtimeMs);
        if (!state.recover) continue;
        abandoned = state.abandoned;
      }
      if (!stats.isFile() || stats.size > MAX_REQUEST) throw new Error("Invalid queued event size");
      input = validateEvent(JSON.parse(readFileSync(file, "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      if (!temporary || abandoned) quarantine(file);
      continue;
    }
    batch.push({ file, event: input });
    if (batch.length >= 256) flush();
  }
  flush();
  return count;
}
