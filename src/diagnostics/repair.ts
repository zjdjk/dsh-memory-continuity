/**
 * Low-risk repair planning and explicit application.
 *
 * Repair never runs automatically unless the caller asks for it. Destructive
 * operations, schema migrations and retries of quarantined extraction are not
 * part of this module. A user-supplied snapshot path can be created before any
 * database write so the operation can be rolled back after stopping DSH.
 */
import { existsSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "../store/sqlite.ts";
import { openDb } from "../store/db.ts";
import { inspectDatabase, type DatabaseFacts } from "./database.ts";
import { restoreDatabaseSnapshot } from "./migration.ts";
import type { DoctorReport } from "./doctor.ts";

export type RepairRisk = "low";

export interface RepairAction {
  id: "create-data-dir" | "initialize-database" | "reclaim-stale-extraction-leases";
  title: string;
  description: string;
  risk: RepairRisk;
}

export interface RepairResult {
  applied: Array<{ id: RepairAction["id"]; detail: string }>;
  skipped: Array<{ id: RepairAction["id"]; reason: string }>;
  backupPath: string | null;
  rolledBack: boolean;
}

function uniqueActions(actions: RepairAction[]): RepairAction[] {
  const seen = new Set<string>();
  return actions.filter(action => {
    if (seen.has(action.id)) return false;
    seen.add(action.id);
    return true;
  });
}

export function planRepairsFromFacts(db: DatabaseFacts): RepairAction[] {
  const actions: RepairAction[] = [];
  if (db.error || (db.exists && db.integrity !== "ok")) return actions;
  if (!db.parentExists) {
    actions.push({
      id: "create-data-dir",
      title: "创建数据目录",
      description: `创建缺失的目录：${dirname(db.path)}`,
      risk: "low",
    });
  }
  if (!db.exists) {
    actions.push({
      id: "initialize-database",
      title: "初始化空数据库",
      description: `在 ${db.path} 创建新的 SQLite 数据库并应用当前 schema；不会写入示例记忆。`,
      risk: "low",
    });
  }
  if (db.exists && db.extractionJobs.staleLeases > 0 && db.schemaVersion !== null && db.schemaVersion >= 18) {
    actions.push({
      id: "reclaim-stale-extraction-leases",
      title: "回收过期抽取租约",
      description: `将 ${db.extractionJobs.staleLeases} 个已过期的 running 作业恢复为 pending；原始问答不变。`,
      risk: "low",
    });
  }
  return uniqueActions(actions);
}

export function planRepairs(report: DoctorReport): RepairAction[] {
  return planRepairsFromFacts(report.facts.database);
}

export function snapshotDatabase(dbPath: string, outputPath: string): string {
  const source = resolve(dbPath);
  const target = resolve(outputPath);
  if (!existsSync(source)) throw new Error(`数据库不存在：${source}`);
  if (existsSync(target)) throw new Error(`快照目标已存在：${target}`);
  mkdirSync(dirname(target), { recursive: true });
  const db = new DatabaseSync(source);
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    const escaped = target.replace(/'/g, "''");
    db.exec(`VACUUM INTO '${escaped}'`);
  } finally {
    db.close();
  }
  return target;
}

function reclaimStaleLeases(dbPath: string, now = Date.now()): number {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    const result = db.prepare(`
      UPDATE gm_extraction_jobs
      SET state='pending', lease_owner=NULL, lease_until=NULL, next_attempt_at=NULL, updated_at=?
      WHERE state='running' AND lease_until IS NOT NULL AND lease_until <= ?
    `).run(now, now);
    return Number(result.changes);
  } finally {
    db.close();
  }
}

export interface ApplyRepairsOptions {
  backupPath?: string | null;
  now?: number;
}

export function applySafeRepairs(report: DoctorReport, options: ApplyRepairsOptions = {}): RepairResult {
  return applySafeRepairsFromFacts(report.facts.database, options);
}

export function applySafeRepairsFromFacts(
  database: DatabaseFacts,
  options: ApplyRepairsOptions = {},
): RepairResult {
  const actions = planRepairsFromFacts(database);
  const result: RepairResult = { applied: [], skipped: [], backupPath: null, rolledBack: false };
  if (!actions.length) return result;

  const choosesDbWrite = actions.some(action =>
    action.id === "initialize-database" || action.id === "reclaim-stale-extraction-leases");
  if (choosesDbWrite && options.backupPath && database.exists) {
    result.backupPath = snapshotDatabase(database.path, options.backupPath);
  }

  for (const action of actions) {
    try {
      if (action.id === "create-data-dir") {
        mkdirSync(dirname(database.path), { recursive: true });
        result.applied.push({ id: action.id, detail: `已创建 ${dirname(database.path)}` });
      } else if (action.id === "initialize-database") {
        if (existsSync(database.path)) {
          result.skipped.push({ id: action.id, reason: "数据库已存在，拒绝覆盖" });
          continue;
        }
        const db = openDb(database.path);
        db.close();
        result.applied.push({ id: action.id, detail: `已初始化 ${database.path}` });
      } else if (action.id === "reclaim-stale-extraction-leases") {
        const changes = reclaimStaleLeases(database.path, options.now ?? Date.now());
        result.applied.push({ id: action.id, detail: `已回收 ${changes} 个过期租约` });
      }
    } catch (error: any) {
      const reason = String(error?.message ?? error);
      if (result.backupPath) {
        try {
          restoreDatabaseSnapshot(database.path, result.backupPath);
          result.rolledBack = true;
          result.skipped.push({ id: action.id, reason: `${reason}；已从修复前快照恢复数据库` });
        } catch (rollbackError: any) {
          result.skipped.push({
            id: action.id,
            reason: `${reason}；自动回滚失败，请运行 rollback --backup ${result.backupPath} --yes：${String(rollbackError?.message ?? rollbackError)}`,
          });
        }
      } else {
        result.skipped.push({ id: action.id, reason });
      }
      break;
    }
  }
  return result;
}

export function applySafeStartupRepairs(
  dbPath: string,
  options: ApplyRepairsOptions = {},
): RepairResult {
  return applySafeRepairsFromFacts(inspectDatabase(dbPath, options.now ?? Date.now()), options);
}
