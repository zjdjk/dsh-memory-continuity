/**
 * Read-only database inspection for `doctor` and `repair --dry-run`.
 * Nothing in this module migrates or writes the database.
 */
import { accessSync, existsSync, statSync } from "node:fs";
import { constants } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "../store/sqlite.js";
export const LATEST_SCHEMA_VERSION = 19;
function expandHome(input) {
    return input.startsWith("~") ? homedir() + input.slice(1) : input;
}
function count(db, table, where = "1=1", ...params) {
    try {
        const row = db.prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE ${where}`).get(...params);
        return Number(row?.count ?? 0);
    }
    catch {
        return 0;
    }
}
export function inspectDatabase(pathInput, now = Date.now()) {
    const path = resolve(expandHome(pathInput));
    const parent = dirname(path);
    const parentExists = existsSync(parent);
    let parentWritable = false;
    try {
        accessSync(parentExists ? parent : dirname(parent), constants.W_OK);
        parentWritable = true;
    }
    catch {
        parentWritable = false;
    }
    const facts = {
        path,
        exists: existsSync(path),
        parentExists,
        parentWritable,
        sizeBytes: 0,
        integrity: null,
        schemaVersion: null,
        journalMode: null,
        hasFts5: false,
        hasProjectPinTable: false,
        messages: { pending: 0, succeeded: 0, quarantined: 0, total: 0 },
        turnMemories: { total: 0, active: 0, expired: 0, duplicateCandidates: 0 },
        extractionJobs: { pending: 0, running: 0, succeeded: 0, quarantined: 0, staleLeases: 0 },
        error: null,
    };
    if (!facts.exists)
        return facts;
    try {
        facts.sizeBytes = statSync(path).size;
    }
    catch {
        // Size is informational only.
    }
    let db;
    try {
        db = new DatabaseSync(path, { readOnly: true });
        try {
            const check = db.prepare("PRAGMA quick_check").get();
            facts.integrity = String(check?.quick_check ?? check?.integrity_check ?? "ok");
        }
        catch (error) {
            facts.integrity = `error: ${String(error?.message ?? error)}`;
        }
        try {
            const row = db.prepare("PRAGMA journal_mode").get();
            facts.journalMode = row?.journal_mode ? String(row.journal_mode) : null;
        }
        catch {
            facts.journalMode = null;
        }
        try {
            const row = db.prepare("SELECT MAX(v) AS version FROM _migrations").get();
            facts.schemaVersion = row?.version === null || row?.version === undefined ? 0 : Number(row.version);
        }
        catch {
            facts.schemaVersion = 0;
        }
        try {
            facts.hasFts5 = Boolean(db.prepare(`
        SELECT COUNT(*) AS count FROM sqlite_master WHERE type IN ('table','view') AND name='gm_nodes_fts'
      `).get()?.count);
        }
        catch {
            facts.hasFts5 = false;
        }
        try {
            facts.hasProjectPinTable = Boolean(db.prepare(`
        SELECT COUNT(*) AS count FROM sqlite_master WHERE type='table' AND name='gm_session_project_pins'
      `).get()?.count);
        }
        catch {
            facts.hasProjectPinTable = false;
        }
        facts.messages = {
            pending: count(db, "gm_messages", "extraction_state='pending'"),
            succeeded: count(db, "gm_messages", "extraction_state='succeeded'"),
            quarantined: count(db, "gm_messages", "extraction_state='quarantined'"),
            total: count(db, "gm_messages"),
        };
        facts.turnMemories = {
            total: count(db, "gm_turn_memories"),
            active: count(db, "gm_turn_memories", "memory_status='active'"),
            expired: count(db, "gm_turn_memories", "memory_status='active' AND valid_until IS NOT NULL AND valid_until <= ?", now),
            duplicateCandidates: 0,
        };
        try {
            const duplicates = db.prepare(`
        SELECT COUNT(*) AS count FROM (
          SELECT 1
          FROM gm_turn_memories
          WHERE memory_status='active'
          GROUP BY scope_level, COALESCE(workspace_id, ''), COALESCE(project_id, ''),
                   COALESCE(task_id, ''), summary
          HAVING COUNT(*) > 1
        )
      `).get();
            facts.turnMemories.duplicateCandidates = Number(duplicates?.count ?? 0);
        }
        catch {
            // Pre-v17 databases may not have the scope/status columns yet.
            facts.turnMemories.duplicateCandidates = 0;
        }
        facts.extractionJobs = {
            pending: count(db, "gm_extraction_jobs", "state='pending'"),
            running: count(db, "gm_extraction_jobs", "state='running'"),
            succeeded: count(db, "gm_extraction_jobs", "state='succeeded'"),
            quarantined: count(db, "gm_extraction_jobs", "state='quarantined'"),
            staleLeases: count(db, "gm_extraction_jobs", "state='running' AND lease_until IS NOT NULL AND lease_until <= ?", now),
        };
    }
    catch (error) {
        facts.error = String(error?.message ?? error);
    }
    finally {
        try {
            db?.close();
        }
        catch { /* ignore */ }
    }
    return facts;
}
