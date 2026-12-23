/**
 * graph-memory
 *
 * By: adoresever
 * Email: Wywelljob@gmail.com
 */

import { createHash } from "node:crypto";
import { DatabaseSync, type DatabaseSyncInstance } from "./sqlite.ts";
import { mkdirSync } from "fs";
import { homedir } from "os";

let _db: DatabaseSyncInstance | null = null;

export interface DatabaseOptions {
  /** Maximum wait for another connection's write lock. Zero explicitly opts out. */
  busyTimeoutMs?: number;
}

/** Storage contention policy: wait up to five seconds, configurable by the host. */
export const DEFAULT_DB_BUSY_TIMEOUT_MS = 5_000;

export function resolvePath(p: string): string {
  return p.replace(/^~/, homedir());
}

/**
 * Open an independently owned database instance.
 *
 * Host adapters with explicit lifecycles (for example a DSH Cordis fiber)
 * should use this API and close the returned instance from their disposer.
 * The legacy OpenClaw adapter continues to use getDb() below.
 */
export function openDb(dbPath: string, options: DatabaseOptions = {}): DatabaseSyncInstance {
  const busyTimeoutMs = options.busyTimeoutMs ?? DEFAULT_DB_BUSY_TIMEOUT_MS;
  // SQLite's busy_timeout accepts a signed 32-bit millisecond duration.
  if (!Number.isInteger(busyTimeoutMs) || busyTimeoutMs < 0 || busyTimeoutMs > 2_147_483_647) {
    throw new TypeError("[graph-memory] dbBusyTimeoutMs must be an integer between 0 and 2147483647");
  }
  const resolved = resolvePath(dbPath);
  
  // 修复：同时处理 Windows 和 Unix 路径分隔符
  const lastSeparator = Math.max(
    resolved.lastIndexOf("/"),
    resolved.lastIndexOf("\\")
  );
  
  if (lastSeparator > 0) {
    const dirPath = resolved.substring(0, lastSeparator);
    mkdirSync(dirPath, { recursive: true });
  } else if (lastSeparator === 0) {
    // 路径像是 "/file.db" 或 "C:file.db"
    // 在根目录或驱动器根目录，不需要创建目录
  } else {
    // lastSeparator === -1，路径没有分隔符
    // 像是 "file.db"，使用当前目录，不需要创建目录
  }

  const db = new DatabaseSync(resolved);
  try {
    // Install the lock handler before journal setup and migrations, which can
    // contend too. Keep SQLite's FULL durability and automatic checkpoint.
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA foreign_keys = ON");
    migrate(db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

/**
 * Legacy process-wide database accessor retained for OpenClaw compatibility.
 * New host adapters must prefer openDb() so each plugin instance owns its
 * connection and can dispose it without affecting another profile/fiber.
 */
export function getDb(dbPath: string, options: DatabaseOptions = {}): DatabaseSyncInstance {
  if (_db) return _db;
  _db = openDb(dbPath, options);
  return _db;
}

/** 仅用于测试：关闭并重置单例 */
export function closeDb(): void {
  if (_db) { _db.close(); _db = null; }
}

function migrate(db: DatabaseSyncInstance): void {
  db.exec(`CREATE TABLE IF NOT EXISTS _migrations (v INTEGER PRIMARY KEY, at INTEGER NOT NULL)`);
  const cur = (db.prepare("SELECT MAX(v) as v FROM _migrations").get() as any)?.v ?? 0;
  const steps = [
    m1_core,
    m2_messages,
    m3_signals,
    m4_fts5,
    m5_vectors,
    m6_communities,
    m7_community_signature,
    m8_backfill_community_signatures,
    m9_node_sources,
    m10_message_retention_index,
    m11_extraction_queue_state,
    m12_extraction_turn_watermark,
    m13_generic_navigation_edges,
    m14_temporal_revisions,
    m15_turn_memories,
    m16_navigation_triples,
    m17_memory_scopes,
    m18_turn_scopes_and_extraction_jobs,
    m19_project_pins_and_job_quarantine,
  ];
  for (let i = cur; i < steps.length; i++) {
    steps[i](db);
    // These migrations own their transaction and migration receipt.
    if (i + 1 === 17 || i + 1 === 18 || i + 1 === 19) continue;
    db.prepare("INSERT INTO _migrations (v,at) VALUES (?,?)").run(i + 1, Date.now());
  }
}

// ─── 第四阶段准备：记忆作用域/纠错字段（单事务迁移） ──────
// 只扩展 schema；不改历史归属，不重建 gm_navigation_terms（避免破坏外键与全文数据）。
// 历史数据由随后的确定性回填补齐 workspace_id，其余保持默认值。
function m17_memory_scopes(db: DatabaseSyncInstance): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    const turnCols = new Set(
      (db.prepare("PRAGMA table_info(gm_turn_memories)").all() as Array<{ name: string }>).map(c => c.name),
    );
    const msgCols = new Set(
      (db.prepare("PRAGMA table_info(gm_messages)").all() as Array<{ name: string }>).map(c => c.name),
    );
    const termCols = new Set(
      (db.prepare("PRAGMA table_info(gm_navigation_terms)").all() as Array<{ name: string }>).map(c => c.name),
    );
    if (!turnCols.has("scope_level")) {
      db.exec(`ALTER TABLE gm_turn_memories ADD COLUMN scope_level TEXT NOT NULL DEFAULT 'unclassified'
        CHECK(scope_level IN ('global','workspace','project','task','unclassified'))`);
    }
    if (!turnCols.has("workspace_id")) db.exec("ALTER TABLE gm_turn_memories ADD COLUMN workspace_id TEXT");
    if (!turnCols.has("project_id")) db.exec("ALTER TABLE gm_turn_memories ADD COLUMN project_id TEXT");
    if (!turnCols.has("task_id")) db.exec("ALTER TABLE gm_turn_memories ADD COLUMN task_id TEXT");
    if (!turnCols.has("memory_status")) {
      db.exec(`ALTER TABLE gm_turn_memories ADD COLUMN memory_status TEXT NOT NULL DEFAULT 'active'
        CHECK(memory_status IN ('active','superseded','archived'))`);
    }
    if (!turnCols.has("supersedes_id")) db.exec("ALTER TABLE gm_turn_memories ADD COLUMN supersedes_id TEXT");
    if (!turnCols.has("superseded_by")) db.exec("ALTER TABLE gm_turn_memories ADD COLUMN superseded_by TEXT");
    if (!turnCols.has("confidence")) db.exec("ALTER TABLE gm_turn_memories ADD COLUMN confidence REAL NOT NULL DEFAULT 1.0");

    if (!msgCols.has("workspace_id")) db.exec("ALTER TABLE gm_messages ADD COLUMN workspace_id TEXT");

    if (!termCols.has("workspace_id")) db.exec("ALTER TABLE gm_navigation_terms ADD COLUMN workspace_id TEXT NOT NULL DEFAULT ''");
    if (!termCols.has("project_id")) db.exec("ALTER TABLE gm_navigation_terms ADD COLUMN project_id TEXT NOT NULL DEFAULT ''");

    db.exec(`
      CREATE INDEX IF NOT EXISTS ix_gm_turn_memories_scope
        ON gm_turn_memories(scope_level, workspace_id, project_id, task_id, memory_status);
      CREATE INDEX IF NOT EXISTS ix_gm_turn_memories_supersedes
        ON gm_turn_memories(supersedes_id);
      CREATE INDEX IF NOT EXISTS ix_gm_turn_memories_superseded_by
        ON gm_turn_memories(superseded_by);
      CREATE INDEX IF NOT EXISTS ix_gm_messages_workspace
        ON gm_messages(workspace_id, session_id);
      CREATE INDEX IF NOT EXISTS ix_gm_navigation_terms_scope
        ON gm_navigation_terms(workspace_id, project_id);
    `);

    db.prepare("INSERT OR IGNORE INTO _migrations (v,at) VALUES (17,?)").run(Date.now());
    db.exec("COMMIT");
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* no active transaction */ }
    throw error;
  }
}

// ─── 每轮作用域快照 + 抽取作业租约（单事务迁移） ───────────
// 旧轮次的作用域在异步抽取前固定下来；插件重载后仍按原快照归属。
// 只追加表、列和索引，不重写历史问答、旧记忆内容或历史作用域。
function m18_turn_scopes_and_extraction_jobs(db: DatabaseSyncInstance): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    const turnCols = new Set(
      (db.prepare("PRAGMA table_info(gm_turn_memories)").all() as Array<{ name: string }>).map(c => c.name),
    );
    if (!turnCols.has("valid_until")) {
      db.exec("ALTER TABLE gm_turn_memories ADD COLUMN valid_until INTEGER");
    }
    if (!turnCols.has("last_verified_at")) {
      db.exec("ALTER TABLE gm_turn_memories ADD COLUMN last_verified_at INTEGER");
    }
    if (!turnCols.has("correction_reason")) {
      db.exec("ALTER TABLE gm_turn_memories ADD COLUMN correction_reason TEXT");
    }

    db.exec(`
      CREATE TABLE IF NOT EXISTS gm_turn_scopes (
        session_id    TEXT NOT NULL,
        turn_index    INTEGER NOT NULL,
        scope_level   TEXT NOT NULL CHECK(scope_level IN ('global','workspace','project','task','unclassified')),
        workspace_id  TEXT,
        project_id    TEXT,
        task_id       TEXT,
        scope_source  TEXT NOT NULL DEFAULT 'ledger',
        captured_at   INTEGER NOT NULL,
        PRIMARY KEY (session_id, turn_index)
      );
      CREATE INDEX IF NOT EXISTS ix_gm_turn_scopes_scope
        ON gm_turn_scopes(scope_level, workspace_id, project_id, task_id);

      CREATE TABLE IF NOT EXISTS gm_extraction_jobs (
        session_id      TEXT NOT NULL,
        turn_index      INTEGER NOT NULL,
        state           TEXT NOT NULL CHECK(state IN ('pending','running','succeeded')),
        attempts        INTEGER NOT NULL DEFAULT 0,
        lease_owner     TEXT,
        lease_until     INTEGER,
        next_attempt_at INTEGER,
        last_error      TEXT,
        created_at      INTEGER NOT NULL,
        updated_at      INTEGER NOT NULL,
        PRIMARY KEY (session_id, turn_index)
      );
      CREATE INDEX IF NOT EXISTS ix_gm_extraction_jobs_queue
        ON gm_extraction_jobs(state, next_attempt_at, lease_until);
    `);

    db.prepare("INSERT OR IGNORE INTO _migrations (v,at) VALUES (18,?)").run(Date.now());
    db.exec("COMMIT");
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* no active transaction */ }
    throw error;
  }
}

// ─── 会话项目绑定独立持久化 + 抽取终态 ──────────────────────
// 项目绑定在 pre-step 即落库，避免“已选项目但未完成一轮就关窗”丢失。
// 抽取作业增加 quarantined 终态，失败达到上限后等待显式重试，不再无限重试。
// 旧 gm_turn_scopes 中最近一次显式项目选择会回填到新表；不改写任何历史轮次。
function m19_project_pins_and_job_quarantine(db: DatabaseSyncInstance): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    const jobSql = (db.prepare(`
      SELECT sql FROM sqlite_master WHERE type='table' AND name='gm_extraction_jobs'
    `).get() as any)?.sql as string | undefined;
    if (jobSql && !jobSql.includes("'quarantined'")) {
      db.exec(`
        CREATE TABLE gm_extraction_jobs_next (
          session_id      TEXT NOT NULL,
          turn_index      INTEGER NOT NULL,
          state           TEXT NOT NULL CHECK(state IN ('pending','running','succeeded','quarantined')),
          attempts        INTEGER NOT NULL DEFAULT 0,
          lease_owner     TEXT,
          lease_until     INTEGER,
          next_attempt_at INTEGER,
          last_error      TEXT,
          created_at      INTEGER NOT NULL,
          updated_at      INTEGER NOT NULL,
          PRIMARY KEY (session_id, turn_index)
        );
        INSERT INTO gm_extraction_jobs_next
          (session_id, turn_index, state, attempts, lease_owner, lease_until,
           next_attempt_at, last_error, created_at, updated_at)
        SELECT session_id, turn_index, state, attempts, lease_owner, lease_until,
               next_attempt_at, last_error, created_at, updated_at
        FROM gm_extraction_jobs;
        DROP TABLE gm_extraction_jobs;
        ALTER TABLE gm_extraction_jobs_next RENAME TO gm_extraction_jobs;
        CREATE INDEX IF NOT EXISTS ix_gm_extraction_jobs_queue
          ON gm_extraction_jobs(state, next_attempt_at, lease_until);
      `);
    }

    db.exec(`
      CREATE TABLE IF NOT EXISTS gm_session_project_pins (
        session_id   TEXT PRIMARY KEY,
        state        TEXT NOT NULL CHECK(state IN ('pinned','cleared')),
        project_id   TEXT,
        scope_source TEXT NOT NULL,
        turn_index   INTEGER,
        captured_at  INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS ix_gm_session_project_pins_state
        ON gm_session_project_pins(state, project_id);
    `);

    const pinSources = [
      "explicit_user_project",
      "explicit_user_project_unique_active",
      "explicit_user_project_task",
      "explicit_user_project_cleared",
    ];
    const placeholders = pinSources.map(() => "?").join(",");
    const legacyPins = db.prepare(`
      SELECT session_id, project_id, scope_source, turn_index, captured_at
      FROM (
        SELECT session_id, project_id, scope_source, turn_index, captured_at,
               ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY turn_index DESC) AS rank
        FROM gm_turn_scopes
        WHERE scope_source IN (${placeholders})
      )
      WHERE rank = 1
    `).all(...pinSources) as Array<{
      session_id: string;
      project_id: string | null;
      scope_source: string;
      turn_index: number;
      captured_at: number;
    }>;
    const insertPin = db.prepare(`
      INSERT OR IGNORE INTO gm_session_project_pins
        (session_id, state, project_id, scope_source, turn_index, captured_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    for (const pin of legacyPins) {
      const cleared = pin.scope_source === "explicit_user_project_cleared";
      insertPin.run(
        pin.session_id,
        cleared ? "cleared" : "pinned",
        cleared ? null : pin.project_id,
        pin.scope_source,
        pin.turn_index,
        pin.captured_at,
      );
    }

    db.prepare("INSERT OR IGNORE INTO _migrations (v,at) VALUES (19,?)").run(Date.now());
    db.exec("COMMIT");
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* no active transaction */ }
    throw error;
  }
}

// ─── 摘要派生的 SPO 导航：与旧概念图分表，避免语义混用 ──────

function m16_navigation_triples(db: DatabaseSyncInstance): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS gm_navigation_terms (
      id            TEXT PRIMARY KEY,
      normalized    TEXT NOT NULL UNIQUE,
      display_text  TEXT NOT NULL,
      community_id  TEXT,
      created_at    INTEGER NOT NULL,
      updated_at    INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS ix_gm_navigation_terms_community
      ON gm_navigation_terms(community_id);

    CREATE TABLE IF NOT EXISTS gm_navigation_triples (
      id          TEXT PRIMARY KEY,
      memory_id   TEXT NOT NULL REFERENCES gm_turn_memories(id) ON DELETE CASCADE,
      session_id  TEXT NOT NULL,
      subject_id  TEXT NOT NULL REFERENCES gm_navigation_terms(id),
      predicate   TEXT NOT NULL,
      object_id   TEXT NOT NULL REFERENCES gm_navigation_terms(id),
      created_at  INTEGER NOT NULL,
      UNIQUE(memory_id, subject_id, predicate, object_id)
    );
    CREATE INDEX IF NOT EXISTS ix_gm_navigation_triples_memory
      ON gm_navigation_triples(memory_id, created_at);
    CREATE INDEX IF NOT EXISTS ix_gm_navigation_triples_subject
      ON gm_navigation_triples(subject_id);
    CREATE INDEX IF NOT EXISTS ix_gm_navigation_triples_object
      ON gm_navigation_triples(object_id);
  `);
}

// ─── 分层轮次记忆：摘要索引 → 图谱导航 → 原始消息证据 ──────

function m15_turn_memories(db: DatabaseSyncInstance): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS gm_turn_memories (
      id          TEXT PRIMARY KEY,
      session_id  TEXT NOT NULL,
      summary     TEXT NOT NULL,
      outcome     TEXT NOT NULL CHECK(outcome IN ('completed','partial','failed','informational','unknown')),
      created_at  INTEGER NOT NULL,
      updated_at  INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS ix_gm_turn_memories_session
      ON gm_turn_memories(session_id, updated_at);

    CREATE TABLE IF NOT EXISTS gm_turn_memory_sources (
      memory_id   TEXT NOT NULL REFERENCES gm_turn_memories(id) ON DELETE CASCADE,
      message_id  TEXT NOT NULL REFERENCES gm_messages(id) ON DELETE CASCADE,
      turn_index  INTEGER NOT NULL,
      source_order INTEGER NOT NULL,
      PRIMARY KEY (memory_id, message_id)
    );
    CREATE INDEX IF NOT EXISTS ix_gm_turn_memory_sources_message
      ON gm_turn_memory_sources(message_id, memory_id);

    CREATE TABLE IF NOT EXISTS gm_turn_vectors (
      memory_id    TEXT PRIMARY KEY REFERENCES gm_turn_memories(id) ON DELETE CASCADE,
      content_hash TEXT NOT NULL,
      embedding    BLOB NOT NULL
    );
  `);
}

// ─── 时间语义与通用修订关系 ──────────────────────────────────

function m14_temporal_revisions(db: DatabaseSyncInstance): void {
  const nodeColumns = new Set(
    (db.prepare("PRAGMA table_info(gm_nodes)").all() as Array<{ name: string }>).map(column => column.name),
  );
  if (!nodeColumns.has("temporal_json")) {
    db.exec("ALTER TABLE gm_nodes ADD COLUMN temporal_json TEXT NOT NULL DEFAULT '{}'");
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS gm_node_revisions (
      id                       INTEGER PRIMARY KEY AUTOINCREMENT,
      node_id                  TEXT NOT NULL REFERENCES gm_nodes(id) ON DELETE CASCADE,
      previous_description     TEXT NOT NULL,
      previous_content         TEXT NOT NULL,
      previous_temporal_json   TEXT NOT NULL DEFAULT '{}',
      previous_validated_count INTEGER NOT NULL,
      previous_source_refs     TEXT NOT NULL DEFAULT '[]',
      replacement_session_id   TEXT NOT NULL,
      replaced_at              INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS ix_gm_node_revisions_node
      ON gm_node_revisions(node_id, replaced_at);
  `);

  const schema = String((db.prepare(
    "SELECT sql FROM sqlite_master WHERE type='table' AND name='gm_edges'",
  ).get() as { sql?: string } | undefined)?.sql ?? "");
  if (schema.includes("'SUPERSEDES'")) return;
  db.exec("PRAGMA foreign_keys = OFF");
  try {
    db.exec(`
      BEGIN;
      CREATE TABLE gm_edges_next (
        id TEXT PRIMARY KEY,
        from_id TEXT NOT NULL REFERENCES gm_nodes(id),
        to_id TEXT NOT NULL REFERENCES gm_nodes(id),
        type TEXT NOT NULL CHECK(type IN ('RELATES','SUPERSEDES','USED_SKILL','SOLVED_BY','REQUIRES','PATCHES','CONFLICTS_WITH')),
        instruction TEXT NOT NULL,
        condition TEXT,
        session_id TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      INSERT INTO gm_edges_next
        (id, from_id, to_id, type, instruction, condition, session_id, created_at)
      SELECT id, from_id, to_id, type, instruction, condition, session_id, created_at FROM gm_edges;
      DROP TABLE gm_edges;
      ALTER TABLE gm_edges_next RENAME TO gm_edges;
      CREATE INDEX ix_gm_edges_from ON gm_edges(from_id);
      CREATE INDEX ix_gm_edges_to ON gm_edges(to_id);
      COMMIT;
    `);
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* no active transaction */ }
    throw error;
  } finally {
    db.exec("PRAGMA foreign_keys = ON");
  }
}

// ─── 通用导航关系：谓词存于 instruction，不绑定业务领域 ───────

function m13_generic_navigation_edges(db: DatabaseSyncInstance): void {
  const schema = String((db.prepare(
    "SELECT sql FROM sqlite_master WHERE type='table' AND name='gm_edges'",
  ).get() as { sql?: string } | undefined)?.sql ?? "");
  if (!schema) {
    db.exec(`
      CREATE TABLE gm_edges (
        id TEXT PRIMARY KEY,
        from_id TEXT NOT NULL REFERENCES gm_nodes(id),
        to_id TEXT NOT NULL REFERENCES gm_nodes(id),
        type TEXT NOT NULL CHECK(type IN ('RELATES','USED_SKILL','SOLVED_BY','REQUIRES','PATCHES','CONFLICTS_WITH')),
        instruction TEXT NOT NULL,
        condition TEXT,
        session_id TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX ix_gm_edges_from ON gm_edges(from_id);
      CREATE INDEX ix_gm_edges_to ON gm_edges(to_id);
    `);
    return;
  }
  if (schema.includes("'RELATES'")) return;

  db.exec("PRAGMA foreign_keys = OFF");
  try {
    db.exec(`
      BEGIN;
      CREATE TABLE gm_edges_next (
        id          TEXT PRIMARY KEY,
        from_id     TEXT NOT NULL REFERENCES gm_nodes(id),
        to_id       TEXT NOT NULL REFERENCES gm_nodes(id),
        type        TEXT NOT NULL CHECK(type IN ('RELATES','USED_SKILL','SOLVED_BY','REQUIRES','PATCHES','CONFLICTS_WITH')),
        instruction TEXT NOT NULL,
        condition   TEXT,
        session_id  TEXT NOT NULL,
        created_at  INTEGER NOT NULL
      );
      INSERT INTO gm_edges_next
        (id, from_id, to_id, type, instruction, condition, session_id, created_at)
      SELECT id, from_id, to_id, type, instruction, condition, session_id, created_at
      FROM gm_edges;
      DROP TABLE gm_edges;
      ALTER TABLE gm_edges_next RENAME TO gm_edges;
      CREATE INDEX ix_gm_edges_from ON gm_edges(from_id);
      CREATE INDEX ix_gm_edges_to ON gm_edges(to_id);
      COMMIT;
    `);
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* no active transaction */ }
    throw error;
  } finally {
    db.exec("PRAGMA foreign_keys = ON");
  }
}

// ─── 完整轮次水位：后台抽取不得读取仍在生成的当前轮 ─────────────

function m12_extraction_turn_watermark(db: DatabaseSyncInstance): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS gm_extraction_sessions (
      session_id      TEXT PRIMARY KEY,
      completed_turn  INTEGER NOT NULL,
      updated_at      INTEGER NOT NULL
    );
  `);
}

// ─── 可审计抽取队列：待处理 / 成功 / 隔离 ──────────────────────

function m11_extraction_queue_state(db: DatabaseSyncInstance): void {
  const columns = new Set(
    (db.prepare("PRAGMA table_info(gm_messages)").all() as Array<{ name: string }>)
      .map(column => column.name),
  );
  if (!columns.has("extraction_state")) {
    db.exec(`ALTER TABLE gm_messages ADD COLUMN extraction_state TEXT NOT NULL DEFAULT 'pending'
      CHECK(extraction_state IN ('pending', 'succeeded', 'quarantined'))`);
  }
  if (!columns.has("extraction_attempts")) {
    db.exec("ALTER TABLE gm_messages ADD COLUMN extraction_attempts INTEGER NOT NULL DEFAULT 0");
  }
  if (!columns.has("extraction_error")) {
    db.exec("ALTER TABLE gm_messages ADD COLUMN extraction_error TEXT");
  }
  if (!columns.has("extraction_next_retry_at")) {
    db.exec("ALTER TABLE gm_messages ADD COLUMN extraction_next_retry_at INTEGER");
  }
  if (!columns.has("extraction_updated_at")) {
    db.exec("ALTER TABLE gm_messages ADD COLUMN extraction_updated_at INTEGER");
  }
  db.exec(`
    UPDATE gm_messages
      SET extraction_state=CASE WHEN extracted=1 THEN 'succeeded' ELSE 'pending' END,
          extraction_updated_at=COALESCE(extraction_updated_at, created_at);
    CREATE INDEX IF NOT EXISTS ix_gm_msg_extraction_queue
      ON gm_messages(extraction_state, extraction_next_retry_at, session_id, turn_index);
  `);
}

// ─── 有界原始消息保留策略查询 ────────────────────────────────

function m10_message_retention_index(db: DatabaseSyncInstance): void {
  db.exec(`
    CREATE INDEX IF NOT EXISTS ix_gm_msg_retention
    ON gm_messages(extracted, created_at, session_id, turn_index);
  `);
}

// ─── 精确溯源：图节点 → 原始消息 ──────────────────────────────

function m9_node_sources(db: DatabaseSyncInstance): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS gm_node_sources (
      node_id     TEXT NOT NULL REFERENCES gm_nodes(id) ON DELETE CASCADE,
      session_id  TEXT NOT NULL,
      message_id  TEXT NOT NULL REFERENCES gm_messages(id) ON DELETE CASCADE,
      turn_index  INTEGER NOT NULL,
      PRIMARY KEY (node_id, message_id)
    );
    CREATE INDEX IF NOT EXISTS ix_gm_node_sources_node ON gm_node_sources(node_id, turn_index);
    CREATE INDEX IF NOT EXISTS ix_gm_node_sources_session ON gm_node_sources(session_id, turn_index);
  `);
}

// ─── 核心表：节点 + 边 ──────────────────────────────────────

function m1_core(db: DatabaseSyncInstance): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS gm_nodes (
      id              TEXT PRIMARY KEY,
      type            TEXT NOT NULL CHECK(type IN ('TASK','SKILL','EVENT')),
      name            TEXT NOT NULL,
      description     TEXT NOT NULL DEFAULT '',
      content         TEXT NOT NULL,
      temporal_json   TEXT NOT NULL DEFAULT '{}',
      status          TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','deprecated')),
      validated_count INTEGER NOT NULL DEFAULT 1,
      source_sessions TEXT NOT NULL DEFAULT '[]',
      community_id    TEXT,
      pagerank        REAL NOT NULL DEFAULT 0,
      created_at      INTEGER NOT NULL,
      updated_at      INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS ux_gm_nodes_name ON gm_nodes(name);
    CREATE INDEX IF NOT EXISTS ix_gm_nodes_type_status ON gm_nodes(type, status);
    CREATE INDEX IF NOT EXISTS ix_gm_nodes_community ON gm_nodes(community_id);

    CREATE TABLE IF NOT EXISTS gm_edges (
      id          TEXT PRIMARY KEY,
      from_id     TEXT NOT NULL REFERENCES gm_nodes(id),
      to_id       TEXT NOT NULL REFERENCES gm_nodes(id),
      type        TEXT NOT NULL CHECK(type IN ('RELATES','SUPERSEDES','USED_SKILL','SOLVED_BY','REQUIRES','PATCHES','CONFLICTS_WITH')),
      instruction TEXT NOT NULL,
      condition   TEXT,
      session_id  TEXT NOT NULL,
      created_at  INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS ix_gm_edges_from ON gm_edges(from_id);
    CREATE INDEX IF NOT EXISTS ix_gm_edges_to   ON gm_edges(to_id);

    CREATE TABLE IF NOT EXISTS gm_node_revisions (
      id                       INTEGER PRIMARY KEY AUTOINCREMENT,
      node_id                  TEXT NOT NULL REFERENCES gm_nodes(id) ON DELETE CASCADE,
      previous_description     TEXT NOT NULL,
      previous_content         TEXT NOT NULL,
      previous_temporal_json   TEXT NOT NULL DEFAULT '{}',
      previous_validated_count INTEGER NOT NULL,
      previous_source_refs     TEXT NOT NULL DEFAULT '[]',
      replacement_session_id   TEXT NOT NULL,
      replaced_at              INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS ix_gm_node_revisions_node
      ON gm_node_revisions(node_id, replaced_at);
  `);
}

// ─── 消息存储 ────────────────────────────────────────────────

function m2_messages(db: DatabaseSyncInstance): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS gm_messages (
      id          TEXT PRIMARY KEY,
      session_id  TEXT NOT NULL,
      turn_index  INTEGER NOT NULL,
      role        TEXT NOT NULL,
      content     TEXT NOT NULL,
      extracted   INTEGER NOT NULL DEFAULT 0,
      created_at  INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS ix_gm_msg_session ON gm_messages(session_id, turn_index);
  `);
}

// ─── 信号存储 ────────────────────────────────────────────────

function m3_signals(db: DatabaseSyncInstance): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS gm_signals (
      id          TEXT PRIMARY KEY,
      session_id  TEXT NOT NULL,
      turn_index  INTEGER NOT NULL,
      type        TEXT NOT NULL,
      data        TEXT NOT NULL DEFAULT '{}',
      processed   INTEGER NOT NULL DEFAULT 0,
      created_at  INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS ix_gm_sig_session ON gm_signals(session_id, processed);
  `);
}

// ─── FTS5 全文索引 ───────────────────────────────────────────

function m4_fts5(db: DatabaseSyncInstance): void {
  try {
    db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS gm_nodes_fts USING fts5(
        name,
        description,
        content,
        content=gm_nodes,
        content_rowid=rowid
      );
    `);
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS gm_nodes_ai AFTER INSERT ON gm_nodes BEGIN
        INSERT INTO gm_nodes_fts(rowid, name, description, content)
        VALUES (NEW.rowid, NEW.name, NEW.description, NEW.content);
      END;
      CREATE TRIGGER IF NOT EXISTS gm_nodes_ad AFTER DELETE ON gm_nodes BEGIN
        INSERT INTO gm_nodes_fts(gm_nodes_fts, rowid, name, description, content)
        VALUES ('delete', OLD.rowid, OLD.name, OLD.description, OLD.content);
      END;
      CREATE TRIGGER IF NOT EXISTS gm_nodes_au AFTER UPDATE ON gm_nodes BEGIN
        INSERT INTO gm_nodes_fts(gm_nodes_fts, rowid, name, description, content)
        VALUES ('delete', OLD.rowid, OLD.name, OLD.description, OLD.content);
        INSERT INTO gm_nodes_fts(rowid, name, description, content)
        VALUES (NEW.rowid, NEW.name, NEW.description, NEW.content);
      END;
    `);
  } catch {
    // FTS5 不可用时静默降级到 LIKE 搜索
  }
}

// ─── 向量存储 ────────────────────────────────────────────────

function m5_vectors(db: DatabaseSyncInstance): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS gm_vectors (
      node_id      TEXT PRIMARY KEY REFERENCES gm_nodes(id),
      content_hash TEXT NOT NULL,
      embedding    BLOB NOT NULL
    );
  `);
}

// ─── 社区描述存储 ────────────────────────────────────────────

function m6_communities(db: DatabaseSyncInstance): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS gm_communities (
      id               TEXT PRIMARY KEY,
      summary          TEXT NOT NULL,
      node_count       INTEGER NOT NULL DEFAULT 0,
      embedding        BLOB,
      member_signature TEXT,
      created_at       INTEGER NOT NULL,
      updated_at       INTEGER NOT NULL
    );
  `);
}

function m7_community_signature(db: DatabaseSyncInstance): void {
  const cols = db.prepare("PRAGMA table_info(gm_communities)").all() as Array<{ name?: string }>;
  const hasMemberSignature = cols.some((col) => col.name === "member_signature");
  if (!hasMemberSignature) {
    db.exec("ALTER TABLE gm_communities ADD COLUMN member_signature TEXT");
  }
  db.exec("CREATE INDEX IF NOT EXISTS ix_gm_communities_member_signature ON gm_communities(member_signature)");
}

function m8_backfill_community_signatures(db: DatabaseSyncInstance): void {
  const missing = db.prepare(`
    SELECT id FROM gm_communities
    WHERE member_signature IS NULL OR member_signature=''
  `).all() as Array<{ id: string }>;

  for (const row of missing) {
    const members = db.prepare(`
      SELECT id FROM gm_nodes
      WHERE community_id=? AND status='active'
      ORDER BY id
    `).all(row.id) as Array<{ id: string }>;

    if (!members.length) continue;

    const memberSignature = createHash("sha1")
      .update(members.map((member) => member.id).join(","))
      .digest("hex");

    db.prepare(`
      UPDATE gm_communities
      SET member_signature=?, updated_at=updated_at
      WHERE id=?
    `).run(memberSignature, row.id);
  }
}
