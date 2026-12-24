/**
 * Migration integrity and rollback helpers.
 *
 * The migration command snapshots the database first, then verifies that the
 * existing memory/message/job tables keep exactly the same rows and content.
 * Restoring a snapshot is an explicit destructive operation; this module only
 * performs it after the caller has received confirmation.
 */
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  closeSync,
  renameSync,
  rmSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "../store/sqlite.ts";
import { inspectDatabase } from "./database.ts";

export interface TableFingerprint {
  rows: number;
  sha256: string;
}

export interface DatabaseDataFingerprint {
  tables: Record<string, TableFingerprint>;
  digest: string;
}

const PRESERVED_TABLES = [
  { name: "gm_nodes", order: "id" },
  { name: "gm_edges", order: "id" },
  { name: "gm_messages", order: "id" },
  { name: "gm_turn_memories", order: "id" },
  { name: "gm_turn_memory_sources", order: "memory_id, message_id" },
  { name: "gm_turn_scopes", order: "session_id, turn_index" },
  { name: "gm_extraction_jobs", order: "session_id, turn_index" },
] as const;

function tableExists(db: any, table: string): boolean {
  return Boolean(db.prepare(
    "SELECT COUNT(*) AS count FROM sqlite_master WHERE type='table' AND name=?",
  ).get(table)?.count);
}

function tableDigest(rows: unknown[]): string {
  return createHash("sha256").update(JSON.stringify(rows)).digest("hex");
}

/**
 * Capture deterministic hashes for the data tables that migrations must not
 * rewrite. New tables such as the v19 project-pin table are intentionally
 * excluded because they did not exist in older schemas.
 */
export function captureDatabaseDataFingerprint(dbPath: string): DatabaseDataFingerprint {
  const path = resolve(dbPath);
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const tables: Record<string, TableFingerprint> = {};
    for (const spec of PRESERVED_TABLES) {
      if (!tableExists(db, spec.name)) continue;
      const rows = db.prepare(
        `SELECT * FROM "${spec.name}" ORDER BY ${spec.order}`,
      ).all() as unknown[];
      tables[spec.name] = { rows: rows.length, sha256: tableDigest(rows) };
    }
    const digest = createHash("sha256")
      .update(JSON.stringify(Object.entries(tables).sort(([a], [b]) => a.localeCompare(b))))
      .digest("hex");
    return { tables, digest };
  } finally {
    db.close();
  }
}

export function compareDatabaseDataFingerprints(
  before: DatabaseDataFingerprint,
  after: DatabaseDataFingerprint,
  options: { compareContent?: boolean } = {},
): string[] {
  const differences: string[] = [];
  const compareContent = options.compareContent !== false;
  for (const name of Object.keys(before.tables).sort()) {
    const a = before.tables[name];
    const b = after.tables[name];
    if (!b) {
      differences.push(`迁移后缺少原数据表 ${name}`);
      continue;
    }
    if (a.rows !== b.rows) {
      differences.push(`${name} 行数变化：${a.rows} -> ${b.rows}`);
    } else if (compareContent && a.sha256 !== b.sha256) {
      differences.push(`${name} 内容哈希变化`);
    }
  }
  return differences;
}

/**
 * Restore a database from a verified snapshot. The caller must stop DSH and
 * obtain explicit confirmation before invoking this function.
 */
export function restoreDatabaseSnapshot(dbPath: string, snapshotPath: string): string {
  const target = resolve(dbPath);
  const source = resolve(snapshotPath);
  if (target === source) {
    throw new Error("回滚快照与目标数据库不能是同一个文件。");
  }
  if (!existsSync(source)) {
    throw new Error(`回滚快照不存在：${source}`);
  }
  const snapshotFacts = inspectDatabase(source);
  if (!snapshotFacts.exists || snapshotFacts.error || snapshotFacts.integrity !== "ok" || snapshotFacts.schemaVersion === null) {
    throw new Error(
      `回滚快照不可用：${snapshotFacts.error ?? `integrity=${String(snapshotFacts.integrity)} schema=${String(snapshotFacts.schemaVersion)}`}`,
    );
  }

  mkdirSync(dirname(target), { recursive: true });
  const temporary = `${target}.restore-${process.pid}-${Date.now()}.tmp`;
  copyFileSync(source, temporary);
  let fd: number | undefined;
  try {
    fd = openSync(temporary, "r+");
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(temporary, target);
  } catch (error) {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
    try { rmSync(temporary, { force: true }); } catch { /* ignore */ }
    throw error;
  }

  for (const suffix of ["-wal", "-shm"]) {
    try { rmSync(`${target}${suffix}`, { force: true }); } catch { /* ignore */ }
  }
  const restored = inspectDatabase(target);
  if (!restored.exists || restored.error || restored.integrity !== "ok") {
    throw new Error(`快照已复制，但恢复后的数据库验证失败：${restored.error ?? String(restored.integrity)}`);
  }
  return target;
}
