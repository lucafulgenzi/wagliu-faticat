import { DatabaseSync } from "node:sqlite";
import { chmodSync, closeSync, existsSync, lstatSync, openSync, readFileSync, unlinkSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { atomicJson } from "../core/config.js";
import type { Paths } from "../core/config.js";
import { legacyWriterAlive, processState, sameProcess } from "./processes.js";

export type Role = "supervisor" | "writer";
export type Owner = { role: Role; pid: number; identity: string | null; generation: number; token: string };
export type RecoveryState = { desired: boolean; generation: number; restartCount: number; lastWorkerStart: number | null; lastFailureAt: number | null; lastFailure: string | null };
export type RecoveryStatus = RecoveryState & { supervisorPid: number | null; workerPid: number | null };
export class OwnerBusyError extends Error {}

const initial: RecoveryState = { desired: false, generation: 0, restartCount: 0, lastWorkerStart: null, lastFailureAt: null, lastFailure: null };

export class Coordination {
  private readonly db: DatabaseSync;

  constructor(private readonly location: Paths) {
    if (existsSync(location.control) && !lstatSync(location.control).isFile()) throw new Error("Unsafe coordination file path");
    closeSync(openSync(location.control, "a", 0o600));
    chmodSync(location.control, 0o600);
    this.db = new DatabaseSync(location.control);
    try {
      this.db.exec("PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL");
      const version = Number(this.db.prepare("PRAGMA user_version").get()?.user_version ?? 0);
      if (version > 1) throw new Error("Coordination database requires a newer release");
      if (version === 0) this.transaction(() => this.db.exec(`
        CREATE TABLE IF NOT EXISTS control (id INTEGER PRIMARY KEY CHECK(id=1), desired INTEGER NOT NULL, generation INTEGER NOT NULL, restarts INTEGER NOT NULL, last_start INTEGER, last_failure_at INTEGER, last_failure TEXT);
        INSERT OR IGNORE INTO control(id,desired,generation,restarts) VALUES(1,0,0,0);
        CREATE TABLE IF NOT EXISTS owners (role TEXT PRIMARY KEY, pid INTEGER NOT NULL, identity TEXT, generation INTEGER NOT NULL, token TEXT NOT NULL);
        PRAGMA user_version=1;`));
    } catch (error) { this.db.close(); throw error; }
  }

  private transaction<T>(operation: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try { const result = operation(); this.db.exec("COMMIT"); return result; }
    catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }

  state(): RecoveryState {
    const row = this.db.prepare("SELECT * FROM control WHERE id=1").get()!;
    return { desired: Boolean(row.desired), generation: Number(row.generation), restartCount: Number(row.restarts), lastWorkerStart: row.last_start === null ? null : Number(row.last_start), lastFailureAt: row.last_failure_at === null ? null : Number(row.last_failure_at), lastFailure: row.last_failure === null ? null : String(row.last_failure) };
  }

  setDesired(desired: boolean, expectedGeneration?: number): RecoveryState {
    return this.transaction(() => {
      const before = this.state();
      if ((expectedGeneration !== undefined && before.generation !== expectedGeneration) || before.desired === desired) return before;
      this.db.prepare("UPDATE control SET desired=?,generation=generation+1 WHERE id=1").run(Number(desired));
      return this.state();
    });
  }

  private recordedOwner(role: Role): Owner | undefined {
    const row = this.db.prepare("SELECT * FROM owners WHERE role=?").get(role);
    return row ? { role, pid: Number(row.pid), identity: row.identity === null ? null : String(row.identity), generation: Number(row.generation), token: String(row.token) } : undefined;
  }

  owner(role: Role): Owner | undefined {
    const owner = this.recordedOwner(role);
    return owner && sameProcess(owner.pid, owner.identity) ? owner : undefined;
  }

  acquire(role: Role, generation: number): Owner {
    return this.transaction(() => {
      const recorded = this.recordedOwner(role);
      if (recorded && sameProcess(recorded.pid, recorded.identity)) throw new OwnerBusyError(`${role} already active`);
      if (role === "writer" && !recorded && existsSync(this.location.pid)) {
        // An older version may still hold its original PID lock. Never steal it from a live process.
        const pid = Number(readFileSync(this.location.pid, "utf8"));
        if (pid !== process.pid && legacyWriterAlive(pid)) throw new OwnerBusyError("Legacy writer already active");
      }
      if (generation > 0) {
        const state = this.state();
        if (!state.desired || state.generation !== generation) throw new Error("Previous daemon generation has stopped");
      }
      const owner: Owner = { role, generation, pid: process.pid, identity: processState(process.pid).identity ?? null, token: randomUUID() };
      this.db.prepare("INSERT INTO owners(role,pid,identity,generation,token) VALUES(?,?,?,?,?) ON CONFLICT(role) DO UPDATE SET pid=excluded.pid,identity=excluded.identity,generation=excluded.generation,token=excluded.token").run(role, owner.pid, owner.identity, generation, owner.token);
      if (role === "writer") atomicJson(this.location.pid, process.pid);
      return owner;
    });
  }

  release(owner: Owner): void {
    this.transaction(() => {
      if (this.recordedOwner(owner.role)?.token !== owner.token) return;
      if (owner.role === "writer" && existsSync(this.location.pid) && Number(readFileSync(this.location.pid, "utf8")) === owner.pid) unlinkSync(this.location.pid);
      this.db.prepare("DELETE FROM owners WHERE role=? AND token=?").run(owner.role, owner.token);
    });
  }

  workerStarted(generation: number): void {
    this.db.prepare("UPDATE control SET last_start=? WHERE generation=? AND desired=1").run(Date.now(), generation);
  }

  workerFailed(generation: number, reason: string): void {
    this.db.prepare("UPDATE control SET restarts=restarts+1,last_failure_at=?,last_failure=? WHERE generation=? AND desired=1").run(Date.now(), reason.slice(0, 100), generation);
  }

  snapshot(): RecoveryStatus {
    const worker = this.owner("writer");
    return { ...this.state(), supervisorPid: this.owner("supervisor")?.pid ?? null, workerPid: worker && worker.generation > 0 ? worker.pid : null };
  }

  close(): void { this.db.close(); }
}

export function recoveryStatus(location: Paths): RecoveryStatus {
  if (!existsSync(location.control)) return { ...initial, supervisorPid: null, workerPid: null };
  const control = new Coordination(location);
  try { return control.snapshot(); } finally { control.close(); }
}
