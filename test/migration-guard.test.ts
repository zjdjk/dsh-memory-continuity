import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { apply } from "../dsh.ts";
import { DatabaseSync } from "../src/store/sqlite.ts";
import { LATEST_SCHEMA_VERSION } from "../src/diagnostics/database.ts";

const cleanup: string[] = [];
afterEach(() => {
  for (const directory of cleanup.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("database migration confirmation guard", () => {
  it("does not open or silently migrate an older database", () => {
    const directory = mkdtempSync(join(tmpdir(), "dsh-cm-migration-guard-"));
    cleanup.push(directory);
    const dbPath = join(directory, "context.db");
    const seed = new DatabaseSync(dbPath);
    seed.exec("CREATE TABLE _migrations (v INTEGER PRIMARY KEY, at INTEGER NOT NULL)");
    seed.prepare("INSERT INTO _migrations (v, at) VALUES (?, ?)").run(18, 1);
    seed.close();

    const logs: string[] = [];
    apply({
      logger: { info(message) { logs.push(String(message)); }, warn(message) { logs.push(String(message)); }, error(message) { logs.push(String(message)); } },
      llm: { async *stream() {} },
      tools: { register() { return () => {}; } },
      on() { return () => {}; },
      effect() { return () => {}; },
    } as any, {
      dbPath,
      extractionEnabled: false,
      recallEnabled: false,
    });

    expect(logs.join("\n")).toContain("需要迁移");
    expect(logs.join("\n")).toContain("allowAutomaticMigration");
    const check = new DatabaseSync(dbPath, { readOnly: true });
    try {
      expect((check.prepare("SELECT MAX(v) AS version FROM _migrations").get() as any).version).toBe(18);
      expect((check.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE name='gm_session_project_pins'").get() as any).count).toBe(0);
    } finally {
      check.close();
    }
  });

  it("imports the current schema version constant", () => {
    expect(LATEST_SCHEMA_VERSION).toBe(19);
  });
});
