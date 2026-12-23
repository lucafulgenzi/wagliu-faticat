import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { closeSync, openSync, chmodSync, unlinkSync, existsSync, lstatSync, fsyncSync } from "node:fs";
import { dirname } from "node:path";
import { validateEvent } from "../core/events.js";
import type { BootInfo } from "../daemon/processes.js";
import type { ActivityEvent, Assignment, Correction, Interval, ProjectRule, Range, WorkspaceContext, SessionAssignment, TrackedSession, TranscriptHint } from "../core/types.js";

export const STORAGE_SCHEMA_VERSION = 7;

export class Store {
  private readonly db: DatabaseSync;

  constructor(file: string) {
    if (file !== ":memory:") {
      if (existsSync(file) && !lstatSync(file).isFile()) throw new Error("Unsafe SQLite file path");
      closeSync(openSync(file, "a", 0o600));
      chmodSync(file, 0o600);
    }
    this.db = new DatabaseSync(file);
    const version = Number(this.db.prepare("PRAGMA user_version").get()?.user_version ?? 0);
    if (version > STORAGE_SCHEMA_VERSION) { this.db.close(); throw new Error("Database requires a newer version of wagliu-faticat"); }
    try {
      this.db.exec(`PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000; PRAGMA secure_delete = ON;
      BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS events (id TEXT PRIMARY KEY, at INTEGER NOT NULL, session TEXT NOT NULL, body TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS events_at ON events(at);
      CREATE INDEX IF NOT EXISTS events_session ON events(session, at);
      CREATE TABLE IF NOT EXISTS corrections (interval_id TEXT PRIMARY KEY, body TEXT NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS correction_history (id INTEGER PRIMARY KEY, interval_id TEXT NOT NULL, body TEXT NOT NULL, updated_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS correction_history_interval ON correction_history(interval_id,id);
      CREATE TABLE IF NOT EXISTS project_rules (repository TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS manual_intervals (id TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS approvals (id INTEGER PRIMARY KEY, start INTEGER NOT NULL, end INTEGER NOT NULL, created_at INTEGER NOT NULL, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS event_streams (session TEXT PRIMARY KEY, first_at INTEGER NOT NULL, last_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS event_streams_last_at ON event_streams(last_at);
      CREATE TABLE IF NOT EXISTS worktrees (worktree TEXT PRIMARY KEY, repository TEXT NOT NULL, last_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS session_assignments (session TEXT PRIMARY KEY, body TEXT NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS session_assignment_history (id INTEGER PRIMARY KEY, session TEXT NOT NULL, body TEXT NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS runtime_metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS attribution_replay (interval_id TEXT PRIMARY KEY, applied_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS transcript_attribution (interval_id TEXT PRIMARY KEY, event_id TEXT NOT NULL, body TEXT NOT NULL, applied_at INTEGER NOT NULL);
      PRAGMA user_version = ${STORAGE_SCHEMA_VERSION};`);
      if (version < 2) this.db.exec("INSERT OR REPLACE INTO event_streams SELECT session, MIN(at), MAX(at) FROM events GROUP BY session");
      if (version < 3) this.db.exec(`ALTER TABLE project_rules RENAME TO project_rules_legacy;
        CREATE TABLE project_rules (repository TEXT NOT NULL, path_prefix TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(repository, path_prefix));
        INSERT INTO project_rules(repository,path_prefix,body) SELECT repository,'',body FROM project_rules_legacy;
        DROP TABLE project_rules_legacy;`);
      if (version < 6) {
        // Existing drafts retain their attribution until the user expressly replays them.
        const latest = this.db.prepare("SELECT MAX(at) AS last_at FROM events").get()?.last_at;
        if (typeof latest === "number") this.db.prepare("INSERT INTO runtime_metadata(key,value) VALUES('attribution_legacy_through',?) ON CONFLICT(key) DO NOTHING").run(String(latest));
      }
      this.db.exec("COMMIT");
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* initialization failed before transaction */ }
      this.db.close();
      throw error;
    }
  }

  private insertEvent(event: ActivityEvent): boolean {
    // A crash between committing a purge and deleting spool files must not resurrect old history.
    const purgedBefore = this.db.prepare("SELECT value FROM runtime_metadata WHERE key='purged_before'").get();
    if (purgedBefore && event.at <= Number(purgedBefore.value)) return false;
    const session = `${event.source}:${event.session}`;
    const result = this.db.prepare("INSERT INTO events(id, at, session, body) VALUES(?, ?, ?, ?) ON CONFLICT(id) DO NOTHING").run(event.id, event.at, session, JSON.stringify(event));
    if (result.changes === 0) {
      const existing = this.db.prepare("SELECT body FROM events WHERE id = ?").get(event.id);
      if (existing?.body !== JSON.stringify(event)) throw new Error("Event ID reused with different content");
    } else {
      this.db.prepare("INSERT INTO event_streams(session, first_at, last_at) VALUES (?, ?, ?) ON CONFLICT(session) DO UPDATE SET first_at=MIN(first_at,excluded.first_at), last_at=MAX(last_at,excluded.last_at)").run(session, event.at, event.at);
      if (event.source !== "desktop" && event.worktree) this.db.prepare("INSERT INTO worktrees(worktree,repository,last_at) VALUES (?,?,?) ON CONFLICT(worktree) DO UPDATE SET repository=excluded.repository,last_at=excluded.last_at WHERE excluded.last_at>=worktrees.last_at").run(event.worktree, event.repository ?? "", event.at);
    }
    return result.changes === 1;
  }

  ingest(input: unknown): boolean {
    const event = validateEvent(input);
    this.db.exec("BEGIN IMMEDIATE");
    try { const inserted = this.insertEvent(event); this.db.exec("COMMIT"); return inserted; }
    catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }

  /** Commit replay batches before deleting any corresponding spool files. */
  ingestBatch(inputs: ActivityEvent[]): ("inserted" | "duplicate" | "conflict")[] {
    const events = inputs.map(validateEvent);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const outcomes = events.map((event) => {
        try { return this.insertEvent(event) ? "inserted" as const : "duplicate" as const; }
        catch (error) {
          if (error instanceof Error && error.message === "Event ID reused with different content") return "conflict" as const;
          throw error;
        }
      });
      this.db.exec("COMMIT");
      return outcomes;
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }

  /** A verified machine reboot separates previous local execution from the new boot. */
  recordBoot(boot: BootInfo): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const previous = this.db.prepare("SELECT value FROM runtime_metadata WHERE key='boot'").get();
      if (previous?.value !== boot.id) {
        if (previous) this.insertEvent(validateEvent({
          id: `boot-${createHash("sha256").update(boot.id).digest("hex")}`, version: 1, at: boot.at,
          source: "desktop", type: "system.rebooted", session: "control", candidates: [],
        }));
        this.db.prepare("INSERT INTO runtime_metadata(key,value) VALUES('boot',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(boot.id);
      }
      this.db.exec("COMMIT");
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }

  events(range?: Range): ActivityEvent[] {
    const rows = range ? this.db.prepare("SELECT e.body FROM event_streams s JOIN events e ON e.session = s.session WHERE (s.first_at <= ? AND s.last_at >= ?) OR s.session = 'desktop:control' ORDER BY e.at, e.rowid").all(range.end, range.start)
      : this.db.prepare("SELECT body FROM events ORDER BY at, rowid").all();
    return rows.map((row) => JSON.parse(String(row.body)) as ActivityEvent);
  }

  sessionExists(source: SessionAssignment["source"], sessionId: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM event_streams WHERE session = ?").get(`${source}:${sessionId}`));
  }

  sessionAssignments(): Map<string, SessionAssignment> {
    return new Map(this.db.prepare("SELECT session, body FROM session_assignments").all().map((row) => [String(row.session), JSON.parse(String(row.body)) as SessionAssignment]));
  }

  setSessionAssignment(source: SessionAssignment["source"], sessionId: string, value: SessionAssignment | null): void {
    const session = `${source}:${sessionId}`;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const body = JSON.stringify(value);
      const time = Date.now();
      this.db.prepare("INSERT INTO session_assignment_history(session, body, updated_at) VALUES (?, ?, ?)").run(session, body, time);
      if (value) this.db.prepare("INSERT INTO session_assignments(session, body, updated_at) VALUES (?, ?, ?) ON CONFLICT(session) DO UPDATE SET body=excluded.body, updated_at=excluded.updated_at").run(session, body, time);
      else this.db.prepare("DELETE FROM session_assignments WHERE session = ?").run(session);
      this.db.exec("COMMIT");
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }

  sessions(range: Range, limit: number, offset: number): TrackedSession[] {
    return this.db.prepare(`SELECT s.session, s.first_at, s.last_at, a.body FROM event_streams s LEFT JOIN session_assignments a ON a.session = s.session
      WHERE (s.session LIKE 'claude:%' OR s.session LIKE 'codex:%') AND s.first_at < ? AND s.last_at >= ?
      ORDER BY s.last_at DESC, s.session LIMIT ? OFFSET ?`).all(range.end, range.start, limit, offset).map((row) => {
      const key = String(row.session);
      const separator = key.indexOf(":");
      return { source: key.slice(0, separator) as SessionAssignment["source"], sessionId: key.slice(separator + 1), firstAt: Number(row.first_at), lastAt: Number(row.last_at), assignment: row.body ? JSON.parse(String(row.body)) as SessionAssignment : undefined };
    });
  }

  eventTime(id: string): number | undefined {
    const row = this.db.prepare("SELECT at FROM events WHERE id = ?").get(id);
    return row ? Number(row.at) : undefined;
  }

  corrections(): Map<string, Correction[]> {
    return new Map(this.db.prepare("SELECT interval_id, body FROM corrections").all().map((row) => [String(row.interval_id), JSON.parse(String(row.body)) as Correction[]]));
  }

  correctionHistory(id: string): Correction[][] {
    return this.db.prepare("SELECT body FROM correction_history WHERE interval_id=? ORDER BY id DESC").all(id).map((row) => JSON.parse(String(row.body)) as Correction[]);
  }

  attributionState(): { legacyThrough?: number; replayed: Set<string> } {
    const boundary = this.db.prepare("SELECT value FROM runtime_metadata WHERE key='attribution_legacy_through'").get();
    return { legacyThrough: boundary ? Number(boundary.value) : undefined, replayed: new Set(this.db.prepare("SELECT interval_id FROM attribution_replay").all().map((row) => String(row.interval_id))) };
  }

  transcriptHints(): Map<string, TranscriptHint> {
    return new Map(this.db.prepare("SELECT interval_id, body FROM transcript_attribution").all().map((row) => [String(row.interval_id), JSON.parse(String(row.body)) as TranscriptHint]));
  }

  markAttributionReplayed(ids: string[], hints: ReadonlyMap<string, TranscriptHint> = new Map()): number {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const statement = this.db.prepare("INSERT INTO attribution_replay(interval_id,applied_at) VALUES (?,?) ON CONFLICT(interval_id) DO NOTHING");
      const now = Date.now();
      const applied = new Set(ids.filter((id) => statement.run(id, now).changes !== 0));
      const saveHint = this.db.prepare(`INSERT INTO transcript_attribution(interval_id,event_id,body,applied_at) VALUES (?,?,?,?)
        ON CONFLICT(interval_id) DO UPDATE SET body=excluded.body,applied_at=excluded.applied_at WHERE body<>excluded.body`);
      for (const [id, hint] of hints) {
        // An interval derives its identity from the first observed event. Never create an orphaned hint.
        const eventId = id.slice(0, id.lastIndexOf(":"));
        if (this.eventTime(eventId) !== undefined && saveHint.run(id, eventId, JSON.stringify(hint), now).changes !== 0) applied.add(id);
      }
      this.db.exec("COMMIT");
      return applied.size;
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }

  correct(id: string, corrections: Correction[]): void {
    const body = JSON.stringify(corrections);
    const time = Date.now();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("INSERT INTO correction_history(interval_id, body, updated_at) VALUES (?, ?, ?)").run(id, body, time);
      this.db.prepare("INSERT INTO corrections(interval_id, body, updated_at) VALUES (?, ?, ?) ON CONFLICT(interval_id) DO UPDATE SET body=excluded.body, updated_at=excluded.updated_at").run(id, body, time);
      this.db.exec("COMMIT");
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }

  rules(): ProjectRule[] {
    return this.db.prepare("SELECT body FROM project_rules ORDER BY repository,path_prefix").all().map((row) => JSON.parse(String(row.body)) as ProjectRule);
  }

  setRule(rule: ProjectRule): void {
    this.db.prepare("INSERT INTO project_rules(repository, path_prefix, body) VALUES (?, ?, ?) ON CONFLICT(repository,path_prefix) DO UPDATE SET body=excluded.body").run(rule.repository, rule.pathPrefix ?? "", JSON.stringify(rule));
  }

  removeRule(repository: string, prefix = ""): void { this.db.prepare("DELETE FROM project_rules WHERE repository = ? AND path_prefix = ?").run(repository, prefix); }

  workspaces(): WorkspaceContext[] {
    return this.db.prepare("SELECT repository, worktree FROM worktrees ORDER BY last_at DESC LIMIT 200").all().map((row) => ({ repository: String(row.repository) || undefined, worktree: String(row.worktree) }));
  }

  backup(destination: string): void {
    closeSync(openSync(destination, "wx", 0o600));
    try {
      this.db.prepare("VACUUM INTO ?").run(destination);
      // VACUUM INTO closes its output before returning. Flush the completed copy explicitly.
      const file = openSync(destination, "r");
      try { fsyncSync(file); } finally { closeSync(file); }
      const directory = openSync(dirname(destination), "r");
      try { fsyncSync(directory); } catch { /* directory fsync is unavailable on some filesystems */ }
      finally { closeSync(directory); }
    }
    catch (error) { unlinkSync(destination); throw error; }
  }

  manual(): Interval[] { return this.db.prepare("SELECT body FROM manual_intervals").all().map((row) => JSON.parse(String(row.body)) as Interval); }
  manualInterval(id: string): Interval | undefined {
    const row = this.db.prepare("SELECT body FROM manual_intervals WHERE id=?").get(id);
    return row ? JSON.parse(String(row.body)) as Interval : undefined;
  }
  addManual(interval: Interval, assignment: Assignment): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("INSERT INTO manual_intervals(id, body) VALUES (?, ?)").run(interval.id, JSON.stringify(interval));
      const body = JSON.stringify([assignment]);
      const time = Date.now();
      this.db.prepare("INSERT INTO corrections(interval_id, body, updated_at) VALUES (?, ?, ?)").run(interval.id, body, time);
      this.db.prepare("INSERT INTO correction_history(interval_id, body, updated_at) VALUES (?, ?, ?)").run(interval.id, body, time);
      this.db.exec("COMMIT");
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }

  approve(range: Range, snapshot: unknown): number {
    return Number(this.db.prepare("INSERT INTO approvals(start, end, created_at, body) VALUES (?, ?, ?, ?)").run(range.start, range.end, Date.now(), JSON.stringify(snapshot)).lastInsertRowid);
  }

  approval(range: Range): unknown | undefined {
    const row = this.db.prepare("SELECT id, created_at, body FROM approvals WHERE start = ? AND end = ? ORDER BY id DESC LIMIT 1").get(range.start, range.end);
    return row ? { id: row.id, approvedAt: row.created_at, report: JSON.parse(String(row.body)) } : undefined;
  }

  prune(cutoff: number): number {
    // Preserve all events of sessions crossing the cutoff, so their intervals remain reconstructible.
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const removed = Number(this.db.prepare("DELETE FROM events WHERE at < ? AND (session LIKE 'desktop:%' OR session IN (SELECT session FROM event_streams WHERE last_at < ?)) AND (session <> 'desktop:control' OR NOT EXISTS (SELECT 1 FROM event_streams s WHERE s.session NOT LIKE 'desktop:%' AND s.first_at <= events.at AND s.last_at >= ?))").run(cutoff, cutoff, cutoff).changes);
      if (removed) {
        this.db.exec("DELETE FROM transcript_attribution WHERE NOT EXISTS (SELECT 1 FROM events WHERE events.id = transcript_attribution.event_id)");
        this.db.exec("DELETE FROM event_streams WHERE NOT EXISTS (SELECT 1 FROM events WHERE events.session = event_streams.session)");
        this.db.prepare("UPDATE event_streams SET first_at = (SELECT MIN(at) FROM events WHERE events.session = event_streams.session) WHERE session LIKE 'desktop:%' AND first_at < ?").run(cutoff);
      }
      this.db.exec("COMMIT");
      return removed;
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }

  purge(): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.exec("DELETE FROM events; DELETE FROM event_streams; DELETE FROM corrections; DELETE FROM correction_history; DELETE FROM manual_intervals; DELETE FROM approvals; DELETE FROM project_rules; DELETE FROM worktrees; DELETE FROM session_assignments; DELETE FROM session_assignment_history; DELETE FROM runtime_metadata; DELETE FROM attribution_replay; DELETE FROM transcript_attribution;");
      this.db.prepare("INSERT INTO runtime_metadata(key,value) VALUES('purged_before',?)").run(String(Date.now()));
      this.db.exec("COMMIT");
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
    this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  }

  close(): void { this.db.close(); }
}
