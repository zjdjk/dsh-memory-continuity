/**
 * graph-memory — 测试辅助
 *
 * By: adoresever
 * Email: Wywelljob@gmail.com
 *
 * 提供内存 SQLite 数据库，每个测试用例独立，互不干扰
 */

import type { DatabaseSyncInstance } from "../src/store/sqlite.ts";
import { openDb } from "../src/store/db.ts";

/**
 * 创建内存数据库 + 完整 migration
 * 等价于 getDb() 但用 :memory: 不写磁盘
 */
export function createTestDb(): DatabaseSyncInstance {
  // Use the real migration chain so tests exercise the same schema as production.
  return openDb(":memory:");
}

/**
 * 快速插入测试节点
 */
export function insertNode(
  db: DatabaseSyncInstance,
  opts: {
    id?: string;
    type?: string;
    name: string;
    description?: string;
    content?: string;
    status?: string;
    validatedCount?: number;
    sessions?: string[];
  },
): string {
  const id = opts.id ?? `n-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  db.prepare(`
    INSERT INTO gm_nodes (id, type, name, description, content, status, validated_count, source_sessions, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    opts.type ?? "SKILL",
    opts.name,
    opts.description ?? `desc of ${opts.name}`,
    opts.content ?? `content of ${opts.name}`,
    opts.status ?? "active",
    opts.validatedCount ?? 1,
    JSON.stringify(opts.sessions ?? ["test-session"]),
    Date.now(),
    Date.now(),
  );
  return id;
}

/**
 * 快速插入测试边
 */
export function insertEdge(
  db: DatabaseSyncInstance,
  opts: {
    fromId: string;
    toId: string;
    type?: string;
    instruction?: string;
  },
): void {
  const id = `e-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  db.prepare(`
    INSERT INTO gm_edges (id, from_id, to_id, type, instruction, session_id, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    opts.fromId,
    opts.toId,
    opts.type ?? "USED_SKILL",
    opts.instruction ?? "test instruction",
    "test-session",
    Date.now(),
  );
}
