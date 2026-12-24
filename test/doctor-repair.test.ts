import { mkdtempSync, mkdirSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openDb } from "../src/store/db.ts";
import { DatabaseSync } from "../src/store/sqlite.ts";
import { runDoctor } from "../src/diagnostics/doctor.ts";
import { applySafeRepairs, planRepairs, snapshotDatabase } from "../src/diagnostics/repair.ts";
import { LATEST_SCHEMA_VERSION } from "../src/diagnostics/database.ts";

const cleanup: string[] = [];
afterEach(() => {
  for (const directory of cleanup.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function fixture(): { home: string; env: NodeJS.ProcessEnv; dbPath: string } {
  const home = mkdtempSync(join(tmpdir(), "dsh-cm-doctor-"));
  cleanup.push(home);
  const profile = join(home, "profiles", "desktop");
  const plugin = join(profile, "node_modules", "dsh-memory-continuity");
  mkdirSync(plugin, { recursive: true });
  writeFileSync(join(profile, "package.json"), JSON.stringify({
    name: "dsh-profile-desktop",
    private: true,
    dependencies: { "dsh-memory-continuity": "1.0.0-beta.1" },
    dsh: { profile: { bundles: ["dsh-memory-continuity"] } },
  }));
  writeFileSync(join(plugin, "package.json"), JSON.stringify({
    name: "dsh-memory-continuity",
    version: "1.0.0-beta.1",
  }));
  const env = {
    DSH_HOME: home,
    PATH: "",
    LOCALAPPDATA: home,
    XDG_DATA_HOME: home,
    DSH_DESKTOP_RESOURCES: join(home, "missing"),
  } as NodeJS.ProcessEnv;
  return { home, env, dbPath: join(home, "data", "context.db") };
}

describe("doctor and safe repair", () => {
  it("initializes a missing database only after an explicit repair apply", () => {
    const { env, dbPath } = fixture();
    const before = runDoctor({ profile: "desktop", dbPath, env });
    expect(before.facts.database.exists).toBe(false);
    const actions = planRepairs(before);
    expect(actions.map(action => action.id)).toEqual(["create-data-dir", "initialize-database"]);
    expect(existsSync(dbPath)).toBe(false);

    const result = applySafeRepairs(before);
    expect(result.applied.map(action => action.id)).toEqual(["create-data-dir", "initialize-database"]);
    expect(existsSync(dbPath)).toBe(true);
    const after = runDoctor({ profile: "desktop", dbPath, env });
    expect(after.facts.database.schemaVersion).toBe(LATEST_SCHEMA_VERSION);
    expect(after.facts.database.integrity).toBe("ok");
  });

  it("reclaims stale leases and can snapshot the database first", () => {
    const { home, env, dbPath } = fixture();
    mkdirSync(join(home, "data"), { recursive: true });
    const db = openDb(dbPath);
    db.prepare(`
      INSERT INTO gm_extraction_jobs
        (session_id, turn_index, state, attempts, lease_owner, lease_until,
         next_attempt_at, last_error, created_at, updated_at)
      VALUES ('s1', 1, 'running', 1, 'old-worker', 1, NULL, NULL, 1, 1)
    `).run();
    db.close();

    const report = runDoctor({ profile: "desktop", dbPath, env, now: 1000 });
    expect(report.facts.database.extractionJobs.staleLeases).toBe(1);
    expect(planRepairs(report).map(action => action.id)).toEqual(["reclaim-stale-extraction-leases"]);
    const backup = join(home, "snapshot.db");
    const result = applySafeRepairs(report, { backupPath: backup });
    expect(result.backupPath).toBe(backup);
    expect(existsSync(backup)).toBe(true);
    const check = openDb(dbPath);
    try {
      expect((check.prepare("SELECT state, lease_owner FROM gm_extraction_jobs").get() as any))
        .toMatchObject({ state: "pending", lease_owner: null });
    } finally {
      check.close();
    }
  });

  it("creates a consistent SQLite snapshot", () => {
    const { home, dbPath } = fixture();
    mkdirSync(join(home, "data"), { recursive: true });
    const db = openDb(dbPath);
    db.close();
    const snapshot = snapshotDatabase(dbPath, join(home, "copy.db"));
    const copy = openDb(snapshot);
    try {
      expect((copy.prepare("PRAGMA quick_check").get() as any).quick_check).toBe("ok");
      expect((copy.prepare("SELECT MAX(v) AS version FROM _migrations").get() as any).version).toBe(LATEST_SCHEMA_VERSION);
    } finally {
      copy.close();
    }
  });

  it("reports a database newer than the plugin as an error", () => {
    const { home, env, dbPath } = fixture();
    mkdirSync(join(home, "data"), { recursive: true });
    const db = new DatabaseSync(dbPath);
    db.exec("CREATE TABLE _migrations (v INTEGER PRIMARY KEY, at INTEGER NOT NULL)");
    db.prepare("INSERT INTO _migrations (v, at) VALUES (?, ?)").run(LATEST_SCHEMA_VERSION + 1, 1);
    db.close();
    const report = runDoctor({ profile: "desktop", dbPath, env });
    const schema = report.checks.find(item => item.id === "database-schema");
    expect(schema?.status).toBe("error");
    expect(schema?.detail).toContain("高于本插件支持");
    expect(report.summary.error).toBeGreaterThan(0);
  });

  it("reports a current-schema database that is missing project pin storage", () => {
    const { home, env, dbPath } = fixture();
    mkdirSync(join(home, "data"), { recursive: true });
    const db = new DatabaseSync(dbPath);
    db.exec("CREATE TABLE _migrations (v INTEGER PRIMARY KEY, at INTEGER NOT NULL)");
    db.prepare("INSERT INTO _migrations (v, at) VALUES (?, ?)").run(LATEST_SCHEMA_VERSION, 1);
    db.close();
    const report = runDoctor({ profile: "desktop", dbPath, env });
    const pins = report.checks.find(item => item.id === "database-project-pins");
    expect(pins?.status).toBe("error");
    expect(pins?.detail).toContain("gm_session_project_pins");
  });
});
