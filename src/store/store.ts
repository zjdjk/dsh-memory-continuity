/**
 * graph-memory
 *
 * By: adoresever
 * Email: Wywelljob@gmail.com
 */

import { DatabaseSync, type DatabaseSyncInstance } from "./sqlite.ts";
import { createHash } from "crypto";
import type {
  GmNode,
  GmEdge,
  GmNavigationTriple,
  GmTurnMemory,
  EdgeType,
  NodeTemporal,
  NodeType,
  TurnOutcome,
  GmRecallScope,
  GmTurnScopeSnapshot,
  MemoryScopeLevel,
  MemoryStatus,
} from "../types.ts";

// ─── 工具 ─────────────────────────────────────────────────────

function uid(p: string): string {
  return `${p}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
}

function embeddingBlob(vector: number[]): Uint8Array {
  const values = new Float32Array(vector);
  return new Uint8Array(values.buffer, values.byteOffset, values.byteLength);
}

function vectorNorm(vector: Float32Array): number {
  return Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
}

function cosineSimilarity(query: Float32Array, queryNorm: number, raw: Uint8Array): number {
  const vector = new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength / 4);
  if (vector.length !== query.length) return Number.NEGATIVE_INFINITY;
  let dot = 0;
  let candidateSquaredNorm = 0;
  for (let index = 0; index < query.length; index += 1) {
    dot += vector[index] * query[index];
    candidateSquaredNorm += vector[index] * vector[index];
  }
  return dot / (Math.sqrt(candidateSquaredNorm) * queryNorm + 1e-9);
}

function toNode(r: any): GmNode {
  return {
    id: r.id, type: r.type, name: r.name,
    description: r.description ?? "", content: r.content,
    temporal: JSON.parse(r.temporal_json ?? "{}"),
    status: r.status, validatedCount: r.validated_count,
    sourceSessions: JSON.parse(r.source_sessions ?? "[]"),
    communityId: r.community_id ?? null,
    pagerank: r.pagerank ?? 0,
    createdAt: r.created_at, updatedAt: r.updated_at,
  };
}

function toEdge(r: any): GmEdge {
  return {
    id: r.id, fromId: r.from_id, toId: r.to_id, type: r.type,
    instruction: r.instruction, condition: r.condition ?? undefined,
    sessionId: r.session_id, createdAt: r.created_at,
  };
}

/** 标准化 name：全小写，空格转连字符，保留中文 */
function normalizeName(name: string): string {
  return name.trim().toLowerCase()
    .replace(/[\s_]+/g, "-")
    .replace(/[^a-z0-9\u4e00-\u9fff\-]/g, "")
    .replace(/-{2,}/g, "-")
    .replace(/^-|-$/g, "");
}

// ─── 节点 CRUD ───────────────────────────────────────────────

export function findByName(db: DatabaseSyncInstance, name: string): GmNode | null {
  const r = db.prepare("SELECT * FROM gm_nodes WHERE name = ?").get(normalizeName(name)) as any;
  return r ? toNode(r) : null;
}

export function findById(db: DatabaseSyncInstance, id: string): GmNode | null {
  const r = db.prepare("SELECT * FROM gm_nodes WHERE id = ?").get(id) as any;
  return r ? toNode(r) : null;
}

export function allActiveNodes(db: DatabaseSyncInstance): GmNode[] {
  return (db.prepare("SELECT * FROM gm_nodes WHERE status='active'").all() as any[]).map(toNode);
}

export function allEdges(db: DatabaseSyncInstance): GmEdge[] {
  return (db.prepare("SELECT * FROM gm_edges").all() as any[]).map(toEdge);
}

export function upsertNode(
  db: DatabaseSyncInstance,
  c: {
    type: NodeType;
    name: string;
    description: string;
    content: string;
    operation?: "create" | "confirm" | "revise";
    temporal?: NodeTemporal;
  },
  sessionId: string,
  sources: Array<{ messageId: string; turnIndex: number }> = [],
): { node: GmNode; isNew: boolean } {
  const name = normalizeName(c.name);
  const ex = findByName(db, name);

  if (ex) {
    const sessions = JSON.stringify(Array.from(new Set([...ex.sourceSessions, sessionId])));
    // The extractor owns the claim operation.  Content length is not evidence
    // of correctness, so the store must never use it to choose a version.
    // Only an explicit confirmation preserves the current claim; create and
    // revise both publish the model's current structured claim as a revision.
    const replace = c.operation !== "confirm";
    const content = replace ? c.content : ex.content;
    const desc = replace ? c.description : ex.description;
    const temporal = replace
      ? (c.temporal ?? {})
      : c.temporal && Object.keys(c.temporal).length
        ? c.temporal
        : ex.temporal;
    // A correction is a new claim version, not another validation of the old
    // claim. Confirmation alone increases confidence.
    const count = replace ? 1 : ex.validatedCount + 1;
    if (replace) {
      const previousSourceRefs = db.prepare(`
        SELECT session_id, message_id, turn_index
        FROM gm_node_sources WHERE node_id=?
        ORDER BY turn_index, message_id
      `).all(ex.id);
      db.prepare(`INSERT INTO gm_node_revisions
        (node_id, previous_description, previous_content, previous_temporal_json,
         previous_validated_count, previous_source_refs, replacement_session_id, replaced_at)
        VALUES (?,?,?,?,?,?,?,?)`)
        .run(
          ex.id,
          ex.description,
          ex.content,
          JSON.stringify(ex.temporal),
          ex.validatedCount,
          JSON.stringify(previousSourceRefs),
          sessionId,
          Date.now(),
        );
      // The active node must cite only evidence for its current claim. Older
      // provenance remains auditable in gm_node_revisions.
      db.prepare("DELETE FROM gm_node_sources WHERE node_id=?").run(ex.id);
    }
    db.prepare(`UPDATE gm_nodes SET content=?, description=?, temporal_json=?, status='active', validated_count=?,
      source_sessions=?, updated_at=? WHERE id=?`)
      .run(content, desc, JSON.stringify(temporal), count, sessions, Date.now(), ex.id);
    saveNodeSources(db, ex.id, sessionId, sources);
    return { node: { ...ex, content, description: desc, temporal, status: "active", validatedCount: count }, isNew: false };
  }

  const id = uid("n");
  db.prepare(`INSERT INTO gm_nodes
    (id, type, name, description, content, temporal_json, status, validated_count, source_sessions, created_at, updated_at)
    VALUES (?,?,?,?,?,?,'active',1,?,?,?)`)
    .run(id, c.type, name, c.description, c.content, JSON.stringify(c.temporal ?? {}), JSON.stringify([sessionId]), Date.now(), Date.now());
  const node = findByName(db, name)!;
  saveNodeSources(db, node.id, sessionId, sources);
  return { node, isNew: true };
}

/** Link one graph node to durable message rows that actually exist. */
export function saveNodeSources(
  db: DatabaseSyncInstance,
  nodeId: string,
  sessionId: string,
  sources: Array<{ messageId: string; turnIndex: number }>,
): void {
  const insert = db.prepare(`
    INSERT OR IGNORE INTO gm_node_sources (node_id, session_id, message_id, turn_index)
    SELECT ?, ?, id, turn_index FROM gm_messages WHERE id=?
  `);
  for (const source of sources) {
    insert.run(nodeId, sessionId, source.messageId);
  }
}

export interface GmNodeSource {
  nodeId: string;
  sessionId: string;
  messageId: string;
  turnIndex: number;
}

/** Read exact provenance refs without loading or truncating message content. */
export function getNodeSources(
  db: DatabaseSyncInstance,
  nodeIds: string[],
): GmNodeSource[] {
  if (!nodeIds.length) return [];
  const placeholders = nodeIds.map(() => "?").join(",");
  return (db.prepare(`
    SELECT node_id, session_id, message_id, turn_index
    FROM gm_node_sources
    WHERE node_id IN (${placeholders})
    ORDER BY node_id, turn_index, message_id
  `).all(...nodeIds) as any[]).map(row => ({
    nodeId: String(row.node_id),
    sessionId: String(row.session_id),
    messageId: String(row.message_id),
    turnIndex: Number(row.turn_index),
  }));
}

/** 按 name 精确更新 description / content；找不到返回 null（调用方决定报错语义） */
export function updateNode(
  db: DatabaseSyncInstance,
  name: string,
  patch: { description?: string; content?: string },
): GmNode | null {
  const ex = findByName(db, name);
  if (!ex) return null;
  const now = Date.now();
  const description = patch.description ?? ex.description;
  const content = patch.content ?? ex.content;
  db.prepare("UPDATE gm_nodes SET description=?, content=?, updated_at=? WHERE id=?")
    .run(description, content, now, ex.id);
  return { ...ex, description, content, updatedAt: now };
}

export function deprecate(
  db: DatabaseSyncInstance,
  nodeId: string,
  temporalState: "historical" | "superseded" = "historical",
): void {
  const node = findById(db, nodeId);
  if (!node) return;
  const temporal = { ...node.temporal, state: temporalState };
  db.prepare("UPDATE gm_nodes SET status='deprecated', temporal_json=?, updated_at=? WHERE id=?")
    .run(JSON.stringify(temporal), Date.now(), nodeId);
}

/** 批量更新 PageRank 分数 */
export function updatePageranks(db: DatabaseSyncInstance, scores: Map<string, number>): void {
  const stmt = db.prepare("UPDATE gm_nodes SET pagerank=? WHERE id=?");
  db.exec("BEGIN");
  try {
    for (const [id, score] of scores) {
      stmt.run(score, id);
    }
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

/** 批量更新社区 ID */
export function updateCommunities(db: DatabaseSyncInstance, labels: Map<string, string>): void {
  const stmt = db.prepare("UPDATE gm_nodes SET community_id=? WHERE id=?");
  db.exec("BEGIN");
  try {
    for (const [id, cid] of labels) {
      stmt.run(cid, id);
    }
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

// ─── 边 CRUD ─────────────────────────────────────────────────

export function upsertEdge(
  db: DatabaseSyncInstance,
  e: { fromId: string; toId: string; type: EdgeType; instruction: string; condition?: string; sessionId: string },
): void {
  const ex = db.prepare("SELECT id FROM gm_edges WHERE from_id=? AND to_id=? AND type=?")
    .get(e.fromId, e.toId, e.type) as any;
  if (ex) {
    db.prepare("UPDATE gm_edges SET instruction=?, condition=?, session_id=? WHERE id=?")
      .run(e.instruction, e.condition ?? null, e.sessionId, ex.id);
    return;
  }
  db.prepare(`INSERT INTO gm_edges (id, from_id, to_id, type, instruction, condition, session_id, created_at)
    VALUES (?,?,?,?,?,?,?,?)`)
    .run(uid("e"), e.fromId, e.toId, e.type, e.instruction, e.condition ?? null, e.sessionId, Date.now());
}

export function edgesFrom(db: DatabaseSyncInstance, id: string): GmEdge[] {
  return (db.prepare("SELECT * FROM gm_edges WHERE from_id=?").all(id) as any[]).map(toEdge);
}

export function edgesTo(db: DatabaseSyncInstance, id: string): GmEdge[] {
  return (db.prepare("SELECT * FROM gm_edges WHERE to_id=?").all(id) as any[]).map(toEdge);
}

// ─── FTS5 搜索 ───────────────────────────────────────────────

// FTS support belongs to a concrete connection. A process-global boolean is
// incorrect when multiple host profiles use different SQLite builds or when
// tests/DSH fibers own independent databases.
const fts5Availability = new WeakMap<object, boolean>();

function fts5Available(db: DatabaseSyncInstance): boolean {
  const cached = fts5Availability.get(db as object);
  if (cached !== undefined) return cached;
  try {
    db.prepare("SELECT * FROM gm_nodes_fts LIMIT 0").all();
    fts5Availability.set(db as object, true);
    return true;
  } catch {
    fts5Availability.set(db as object, false);
    return false;
  }
}

export function searchNodes(
  db: DatabaseSyncInstance,
  query: string,
  limit = 6,
  withoutTurnMemory = false,
): GmNode[] {
  const terms = Array.from(new Set(query.trim().split(/\s+/).filter(Boolean)));
  if (!terms.length) return topNodes(db, limit);

  if (fts5Available(db)) {
    try {
      const ftsQuery = terms.map(t => `"${t.replace(/"/g, "")}"`).join(" OR ");
      const rows = db.prepare(`
        SELECT n.*, rank FROM gm_nodes_fts fts
        JOIN gm_nodes n ON n.rowid = fts.rowid
        WHERE gm_nodes_fts MATCH ? AND n.status = 'active'
          ${withoutTurnMemory ? `AND NOT EXISTS (
            SELECT 1 FROM gm_node_sources node_source
            JOIN gm_turn_memory_sources memory_source
              ON memory_source.message_id=node_source.message_id
            WHERE node_source.node_id=n.id
          )` : ""}
        ORDER BY rank LIMIT ?
      `).all(ftsQuery, limit) as any[];
      if (rows.length > 0) return rows.map(toNode);
    } catch { /* FTS 查询失败，降级 */ }
  }

  const where = terms.map(() => "(name LIKE ? OR description LIKE ? OR content LIKE ?)").join(" OR ");
  const likes = terms.flatMap(t => [`%${t}%`, `%${t}%`, `%${t}%`]);
  return (db.prepare(`
    SELECT * FROM gm_nodes n WHERE status='active' AND (${where})
      ${withoutTurnMemory ? `AND NOT EXISTS (
        SELECT 1 FROM gm_node_sources node_source
        JOIN gm_turn_memory_sources memory_source
          ON memory_source.message_id=node_source.message_id
        WHERE node_source.node_id=n.id
      )` : ""}
    ORDER BY pagerank DESC, validated_count DESC, updated_at DESC LIMIT ?
  `).all(...likes, limit) as any[]).map(toNode);
}

/** 热门节点：综合 pagerank + validatedCount 排序 */
export function topNodes(db: DatabaseSyncInstance, limit = 6): GmNode[] {
  return (db.prepare(`
    SELECT * FROM gm_nodes WHERE status='active'
    ORDER BY pagerank DESC, validated_count DESC, updated_at DESC LIMIT ?
  `).all(limit) as any[]).map(toNode);
}

// ─── 递归 CTE 图遍历 ────────────────────────────────────────

export function graphWalk(
  db: DatabaseSyncInstance,
  seedIds: string[],
  maxDepth: number,
): { nodes: GmNode[]; edges: GmEdge[] } {
  if (!seedIds.length) return { nodes: [], edges: [] };

  const placeholders = seedIds.map(() => "?").join(",");

  const walkRows = db.prepare(`
    WITH RECURSIVE walk(node_id, depth) AS (
      SELECT id, 0 FROM gm_nodes WHERE id IN (${placeholders}) AND status='active'
      UNION
      SELECT
        CASE WHEN e.from_id = w.node_id THEN e.to_id ELSE e.from_id END,
        w.depth + 1
      FROM walk w
      JOIN gm_edges e ON (e.from_id = w.node_id OR e.to_id = w.node_id)
      WHERE w.depth < ?
    )
    SELECT DISTINCT node_id FROM walk
  `).all(...seedIds, maxDepth) as any[];

  const nodeIds = walkRows.map((r: any) => r.node_id);
  if (!nodeIds.length) return { nodes: [], edges: [] };

  const np = nodeIds.map(() => "?").join(",");
  const nodes = (db.prepare(`
    SELECT * FROM gm_nodes WHERE id IN (${np}) AND status='active'
  `).all(...nodeIds) as any[]).map(toNode);

  const edges = (db.prepare(`
    SELECT * FROM gm_edges WHERE from_id IN (${np}) AND to_id IN (${np})
  `).all(...nodeIds, ...nodeIds) as any[]).map(toEdge);

  return { nodes, edges };
}

// ─── 按 session 查询 ────────────────────────────────────────

export function getBySession(db: DatabaseSyncInstance, sessionId: string): GmNode[] {
  return (db.prepare(`
    SELECT DISTINCT n.* FROM gm_nodes n, json_each(n.source_sessions) j
    WHERE j.value = ? AND n.status = 'active'
  `).all(sessionId) as any[]).map(toNode);
}

/**
 * Nodes supported by the current session's recent completed turns.
 * The turn window follows the host's visible-history policy; it is not a
 * second node-count cap and therefore keeps every concept extracted per turn.
 */
export function getRecentBySession(
  db: DatabaseSyncInstance,
  sessionId: string,
  currentTurn: number,
  turnCount: number,
): GmNode[] {
  const firstTurn = Math.max(0, currentTurn - turnCount);
  return (db.prepare(`
    SELECT DISTINCT n.*
    FROM gm_nodes n
    JOIN gm_node_sources s ON s.node_id=n.id
    WHERE n.status='active' AND s.session_id=?
      AND s.turn_index>=? AND s.turn_index<?
    ORDER BY n.updated_at DESC
  `).all(sessionId, firstTurn, currentTurn) as any[]).map(toNode);
}

// ─── 消息 CRUD ───────────────────────────────────────────────

export function saveMessage(
  db: DatabaseSyncInstance, sid: string, turn: number, role: string, content: unknown
): string {
  const id = uid("m");
  db.prepare(`INSERT OR IGNORE INTO gm_messages (id, session_id, turn_index, role, content, created_at)
    VALUES (?,?,?,?,?,?)`)
    .run(id, sid, turn, role, JSON.stringify(content), Date.now());
  return id;
}

/**
 * Persist one host event exactly once.
 *
 * DSH session events already carry a stable, monotonically increasing seq.
 * Host adapters use that identity instead of the legacy random id so replay,
 * resume and HMR backfill cannot duplicate a message.
 */
export function saveMessageOnce(
  db: DatabaseSyncInstance,
  eventId: string,
  sid: string,
  turn: number,
  role: string,
  content: unknown,
  workspaceId?: string | null,
): boolean {
  const result = db.prepare(`INSERT OR IGNORE INTO gm_messages
    (id, session_id, turn_index, role, content, created_at, workspace_id)
    VALUES (?,?,?,?,?,?,?)`)
    .run(eventId, sid, turn, role, JSON.stringify(content), Date.now(), normalizeWorkspaceId(workspaceId));
  return result.changes > 0;
}

/**
 * Read the oldest pending completed turn as one semantic extraction job.
 * No character/message batching is involved: the DSH adapter persists exactly
 * one user question and one final assistant answer for each completed turn.
 */
export function getNextUnextractedTurn(
  db: DatabaseSyncInstance,
  sid: string,
  completedTurn: number,
): any[] {
  const now = Date.now();
  const next = db.prepare(`
    SELECT MIN(turn_index) AS turn_index
    FROM gm_messages
    WHERE session_id=? AND extracted=0 AND extraction_state='pending'
      AND turn_index<=?
      AND (extraction_next_retry_at IS NULL OR extraction_next_retry_at<=?)
  `).get(sid, completedTurn, now) as { turn_index?: number | null } | undefined;
  if (next?.turn_index === null || next?.turn_index === undefined) return [];
  return db.prepare(`
    SELECT * FROM gm_messages
    WHERE session_id=? AND turn_index=? AND extracted=0 AND extraction_state='pending'
      AND (extraction_next_retry_at IS NULL OR extraction_next_retry_at<=?)
    ORDER BY rowid
  `).all(sid, Number(next.turn_index), now) as any[];
}

/**
 * Read one exact completed turn. Live DSH extraction uses this path so an
 * unrelated legacy backlog can never be pulled into a foreground session.
 * Historical retries deliberately use getNextUnextractedTurn instead.
 */
export function getUnextractedTurn(
  db: DatabaseSyncInstance,
  sid: string,
  turn: number,
): any[] {
  if (!Number.isInteger(turn) || turn < 1) return [];
  const now = Date.now();
  return db.prepare(`
    SELECT * FROM gm_messages
    WHERE session_id=? AND turn_index=? AND extracted=0 AND extraction_state='pending'
      AND (extraction_next_retry_at IS NULL OR extraction_next_retry_at<=?)
    ORDER BY rowid
  `).all(sid, turn, now) as any[];
}

/** Persist the highest DSH/OpenClaw turn known to be complete. */
export function markExtractionTurnCompleted(
  db: DatabaseSyncInstance,
  sid: string,
  completedTurn: number,
): void {
  if (!Number.isFinite(completedTurn)) return;
  db.prepare(`
    INSERT INTO gm_extraction_sessions (session_id, completed_turn, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(session_id) DO UPDATE SET
      completed_turn=MAX(completed_turn, excluded.completed_turn),
      updated_at=excluded.updated_at
  `).run(sid, completedTurn, Date.now());
}

export function getExtractionCompletedTurn(
  db: DatabaseSyncInstance,
  sid: string,
): number | null {
  const row = db.prepare(`
    SELECT completed_turn FROM gm_extraction_sessions WHERE session_id=?
  `).get(sid) as { completed_turn?: number } | undefined;
  return row?.completed_turn === undefined ? null : Number(row.completed_turn);
}

function messageIdPlaceholders(ids: string[]): string {
  return ids.map(() => "?").join(",");
}

/** Mark only the source rows actually accepted by the extractor. */
export function markMessagesExtracted(db: DatabaseSyncInstance, ids: string[]): number {
  if (!ids.length) return 0;
  const result = db.prepare(`
    UPDATE gm_messages
    SET extracted=1, extraction_state='succeeded', extraction_error=NULL,
        extraction_next_retry_at=NULL, extraction_updated_at=?
    WHERE id IN (${messageIdPlaceholders(ids)}) AND extraction_state='pending'
  `).run(Date.now(), ...ids);
  return Number(result.changes);
}

export function recordExtractionFailure(
  db: DatabaseSyncInstance,
  ids: string[],
  error: string,
  nextRetryAt: number | null,
): number {
  if (!ids.length) return 0;
  const result = db.prepare(`
    UPDATE gm_messages
    SET extraction_attempts=extraction_attempts+1, extraction_error=?,
        extraction_next_retry_at=?, extraction_updated_at=?
    WHERE id IN (${messageIdPlaceholders(ids)}) AND extraction_state='pending'
  `).run(error.slice(0, 2_000), nextRetryAt, Date.now(), ...ids);
  return Number(result.changes);
}

/** A poison message remains durable and explicitly unlearned until retried. */
export function quarantineMessages(db: DatabaseSyncInstance, ids: string[], error: string): number {
  if (!ids.length) return 0;
  const result = db.prepare(`
    UPDATE gm_messages
    SET extracted=0, extraction_state='quarantined', extraction_error=?,
        extraction_next_retry_at=NULL, extraction_updated_at=?
    WHERE id IN (${messageIdPlaceholders(ids)}) AND extraction_state='pending'
  `).run(error.slice(0, 2_000), Date.now(), ...ids);
  return Number(result.changes);
}

export function requeueQuarantined(db: DatabaseSyncInstance, sid?: string): number {
  const now = Date.now();
  const turns = (sid
    ? db.prepare(`
        SELECT DISTINCT session_id, turn_index FROM gm_messages
        WHERE extraction_state='quarantined' AND session_id=?
      `).all(sid)
    : db.prepare(`
        SELECT DISTINCT session_id, turn_index FROM gm_messages
        WHERE extraction_state='quarantined'
      `).all()) as Array<{ session_id: string; turn_index: number }>;
  const result = sid
    ? db.prepare(`
        UPDATE gm_messages
        SET extraction_state='pending', extraction_attempts=0, extraction_error=NULL,
            extraction_next_retry_at=NULL, extraction_updated_at=?
        WHERE extraction_state='quarantined' AND session_id=?
      `).run(now, sid)
    : db.prepare(`
        UPDATE gm_messages
        SET extraction_state='pending', extraction_attempts=0, extraction_error=NULL,
            extraction_next_retry_at=NULL, extraction_updated_at=?
        WHERE extraction_state='quarantined'
      `).run(now);
  const resetJob = db.prepare(`
    UPDATE gm_extraction_jobs SET state='pending', attempts=0, lease_owner=NULL,
      lease_until=NULL, next_attempt_at=NULL, last_error=NULL, updated_at=?
    WHERE session_id=? AND turn_index=?
  `);
  for (const turn of turns) resetJob.run(now, turn.session_id, turn.turn_index);
  return Number(result.changes);
}

/** Manual retry: allow pending messages and jobs to be claimed immediately, without touching attempts. */
export function resumePendingExtractionJobs(db: DatabaseSyncInstance, sid?: string): number {
  const now = Date.now();
  const jobResult = sid
    ? db.prepare(`
        UPDATE gm_extraction_jobs
        SET next_attempt_at=NULL, updated_at=?
        WHERE state='pending' AND session_id=?
      `).run(now, sid)
    : db.prepare(`
        UPDATE gm_extraction_jobs
        SET next_attempt_at=NULL, updated_at=?
        WHERE state='pending'
      `).run(now);
  if (sid) {
    db.prepare(`
      UPDATE gm_messages
      SET extraction_next_retry_at=NULL, extraction_updated_at=?
      WHERE extraction_state='pending' AND extracted=0 AND session_id=?
    `).run(now, sid);
  } else {
    db.prepare(`
      UPDATE gm_messages
      SET extraction_next_retry_at=NULL, extraction_updated_at=?
      WHERE extraction_state='pending' AND extracted=0
    `).run(now);
  }
  return Number(jobResult.changes);
}

export function getExtractionStats(db: DatabaseSyncInstance): {
  pending: number;
  succeeded: number;
  quarantined: number;
} {
  const rows = db.prepare(`
    SELECT extraction_state AS state, COUNT(*) AS count
    FROM gm_messages GROUP BY extraction_state
  `).all() as Array<{ state: string; count: number }>;
  const result = { pending: 0, succeeded: 0, quarantined: 0 };
  for (const row of rows) {
    if (row.state in result) (result as any)[row.state] = Number(row.count);
  }
  return result;
}

export function getPendingSessionIds(db: DatabaseSyncInstance, limit: number = 100): string[] {
  return (db.prepare(`
    SELECT session_id, MIN(turn_index) AS first_turn
    FROM gm_messages
    WHERE extracted=0 AND extraction_state='pending'
      AND (extraction_next_retry_at IS NULL OR extraction_next_retry_at<=?)
    GROUP BY session_id ORDER BY first_turn, session_id LIMIT ?
  `).all(Date.now(), limit) as Array<{ session_id: string }>).map(row => row.session_id);
}

// ─── 每轮作用域快照 ──────────────────────────────────────────

/** Persist the first resolved attribution for a turn; later switch/reload never rewrites it. */
export function saveTurnScope(
  db: DatabaseSyncInstance,
  input: {
    sessionId: string;
    turnIndex: number;
    scopeLevel: MemoryScopeLevel;
    workspaceId?: string | null;
    projectId?: string | null;
    taskId?: string | null;
    scopeSource?: string;
    capturedAt?: number;
  },
): void {
  const workspaceId = normalizeWorkspaceId(input.workspaceId);
  const scopeLevel = input.scopeLevel;
  const projectId = ["project", "task"].includes(scopeLevel) && typeof input.projectId === "string" && input.projectId.trim()
    ? input.projectId.trim()
    : null;
  const taskId = scopeLevel === "task" && typeof input.taskId === "string" && input.taskId.trim()
    ? input.taskId.trim()
    : null;
  db.prepare(`
    INSERT OR IGNORE INTO gm_turn_scopes
      (session_id, turn_index, scope_level, workspace_id, project_id, task_id, scope_source, captured_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    input.sessionId,
    input.turnIndex,
    scopeLevel,
    workspaceId,
    projectId,
    taskId,
    String(input.scopeSource || "ledger").slice(0, 80),
    input.capturedAt ?? Date.now(),
  );
}

export function getTurnScope(
  db: DatabaseSyncInstance,
  sessionId: string,
  turnIndex: number,
): GmTurnScopeSnapshot | null {
  const row = db.prepare(`
    SELECT session_id, turn_index, scope_level, workspace_id, project_id, task_id, scope_source, captured_at
    FROM gm_turn_scopes WHERE session_id=? AND turn_index=?
  `).get(sessionId, turnIndex) as any;
  if (!row) return null;
  return {
    sessionId: String(row.session_id),
    turnIndex: Number(row.turn_index),
    scopeLevel: row.scope_level as MemoryScopeLevel,
    workspaceId: row.workspace_id ?? null,
    projectId: row.project_id ?? null,
    taskId: row.task_id ?? null,
    scopeSource: String(row.scope_source ?? "ledger"),
    capturedAt: Number(row.captured_at),
  };
}

export function getLatestTurnScope(
  db: DatabaseSyncInstance,
  sessionId: string,
): GmTurnScopeSnapshot | null {
  const row = db.prepare(`
    SELECT session_id, turn_index, scope_level, workspace_id, project_id, task_id, scope_source, captured_at
    FROM gm_turn_scopes WHERE session_id=? ORDER BY turn_index DESC LIMIT 1
  `).get(sessionId) as any;
  if (!row) return null;
  return {
    sessionId: String(row.session_id),
    turnIndex: Number(row.turn_index),
    scopeLevel: row.scope_level as MemoryScopeLevel,
    workspaceId: row.workspace_id ?? null,
    projectId: row.project_id ?? null,
    taskId: row.task_id ?? null,
    scopeSource: String(row.scope_source ?? "ledger"),
    capturedAt: Number(row.captured_at),
  };
}

/** 显式项目绑定在会话内的持久状态；读取最近一次用户项目选择或清除记录。 */
export type GmProjectPinState =
  | { state: "pinned"; projectId: string; turnIndex: number; scopeSource: string }
  | { state: "cleared"; turnIndex: number; scopeSource: string };

/**
 * Persist a user's explicit project pin immediately at pre-step. Clearing is a
 * durable row too, so a later turn or window reload never revives an old pin.
 */
export function saveProjectPin(
  db: DatabaseSyncInstance,
  input: {
    sessionId: string;
    state: "pinned" | "cleared";
    projectId?: string | null;
    scopeSource: string;
    turnIndex?: number | null;
    capturedAt?: number;
  },
): void {
  const projectId = input.state === "pinned" && typeof input.projectId === "string" && input.projectId.trim()
    ? input.projectId.trim()
    : null;
  if (input.state === "pinned" && !projectId) return;
  db.prepare(`
    INSERT INTO gm_session_project_pins
      (session_id, state, project_id, scope_source, turn_index, captured_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(session_id) DO UPDATE SET
      state=excluded.state,
      project_id=excluded.project_id,
      scope_source=excluded.scope_source,
      turn_index=excluded.turn_index,
      captured_at=excluded.captured_at
    WHERE excluded.captured_at >= gm_session_project_pins.captured_at
  `).run(
    input.sessionId,
    input.state,
    projectId,
    input.scopeSource,
    input.turnIndex ?? null,
    input.capturedAt ?? Date.now(),
  );
}

/**
 * 项目绑定只由用户在消息开头显式给出的 `[[project:...]]` 决定。
 * 任务标记、cwd 推断和普通轮次不会改写或恢复已清除的绑定。
 */
export function getLatestProjectPin(
  db: DatabaseSyncInstance,
  sessionId: string,
): GmProjectPinState | null {
  const row = db.prepare(`
    SELECT state, project_id, scope_source, turn_index
    FROM gm_session_project_pins
    WHERE session_id=?
    LIMIT 1
  `).get(sessionId) as any;
  if (!row) return null;
  if (row.state === "cleared") {
    return {
      state: "cleared",
      turnIndex: Number(row.turn_index ?? 0),
      scopeSource: String(row.scope_source),
    };
  }
  const projectId = typeof row.project_id === "string" ? row.project_id.trim() : "";
  if (!projectId) return null;
  return {
    state: "pinned",
    projectId,
    turnIndex: Number(row.turn_index ?? 0),
    scopeSource: String(row.scope_source),
  };
}

// ─── 持久化抽取作业 ──────────────────────────────────────────

export function ensureExtractionJob(
  db: DatabaseSyncInstance,
  sessionId: string,
  turnIndex: number,
  now = Date.now(),
): void {
  db.prepare(`
    INSERT OR IGNORE INTO gm_extraction_jobs
      (session_id, turn_index, state, attempts, lease_owner, lease_until, next_attempt_at,
       last_error, created_at, updated_at)
    VALUES (?, ?, 'pending', 0, NULL, NULL, NULL, NULL, ?, ?)
  `).run(sessionId, turnIndex, now, now);
}

/**
 * Claim exactly one completed turn. A live lease blocks duplicate workers;
 * an expired lease is reclaimed after a plugin reload or process restart.
 */
export function claimExtractionJob(
  db: DatabaseSyncInstance,
  sessionId: string,
  turnIndex: number,
  owner: string,
  leaseMs = 300_000,
  now = Date.now(),
): boolean {
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare(`
      INSERT OR IGNORE INTO gm_extraction_jobs
        (session_id, turn_index, state, attempts, lease_owner, lease_until, next_attempt_at,
         last_error, created_at, updated_at)
      VALUES (?, ?, 'pending', 0, NULL, NULL, NULL, NULL, ?, ?)
    `).run(sessionId, turnIndex, now, now);
    const row = db.prepare(`
      SELECT state, lease_until, next_attempt_at FROM gm_extraction_jobs
      WHERE session_id=? AND turn_index=?
    `).get(sessionId, turnIndex) as any;
    const blocked = !row
      || row.state === "succeeded"
      || row.state === "quarantined"
      || (row.state === "running" && Number(row.lease_until ?? 0) > now)
      || (row.state === "pending" && row.next_attempt_at !== null && Number(row.next_attempt_at) > now);
    if (blocked) {
      db.exec("COMMIT");
      return false;
    }
    db.prepare(`
      UPDATE gm_extraction_jobs
      SET state='running', attempts=attempts+1, lease_owner=?, lease_until=?,
          next_attempt_at=NULL, updated_at=?
      WHERE session_id=? AND turn_index=?
    `).run(owner, now + leaseMs, now, sessionId, turnIndex);
    db.exec("COMMIT");
    return true;
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* no active transaction */ }
    throw error;
  }
}

export function completeExtractionJob(
  db: DatabaseSyncInstance,
  sessionId: string,
  turnIndex: number,
  now = Date.now(),
  owner?: string,
): boolean {
  const ownerClause = owner === undefined ? "" : " AND state='running' AND lease_owner=?";
  const statement = db.prepare(`
    UPDATE gm_extraction_jobs
    SET state='succeeded', lease_owner=NULL, lease_until=NULL, next_attempt_at=NULL,
        last_error=NULL, updated_at=?
    WHERE session_id=? AND turn_index=?${ownerClause}
  `);
  const params: Array<string | number> = [now, sessionId, turnIndex];
  if (owner !== undefined) params.push(owner);
  return Number(statement.run(...params).changes) > 0;
}

export function failExtractionJob(
  db: DatabaseSyncInstance,
  sessionId: string,
  turnIndex: number,
  error: string,
  nextAttemptAt: number | null,
  now = Date.now(),
  owner?: string,
): boolean {
  const ownerClause = owner === undefined ? "" : " AND state='running' AND lease_owner=?";
  const statement = db.prepare(`
    UPDATE gm_extraction_jobs
    SET state='pending', lease_owner=NULL, lease_until=NULL, next_attempt_at=?,
        last_error=?, updated_at=?
    WHERE session_id=? AND turn_index=?${ownerClause}
  `);
  const params: Array<string | number | null> = [nextAttemptAt, error.slice(0, 2_000), now, sessionId, turnIndex];
  if (owner !== undefined) params.push(owner);
  return Number(statement.run(...params).changes) > 0;
}

/** Terminal state after retry exhaustion or an operator-confirmed stop. */
export function quarantineExtractionJob(
  db: DatabaseSyncInstance,
  sessionId: string,
  turnIndex: number,
  error: string,
  owner?: string,
  now = Date.now(),
): boolean {
  const ownerClause = owner === undefined ? "" : " AND state='running' AND lease_owner=?";
  const statement = db.prepare(`
    UPDATE gm_extraction_jobs
    SET state='quarantined', lease_owner=NULL, lease_until=NULL, next_attempt_at=NULL,
        last_error=?, updated_at=?
    WHERE session_id=? AND turn_index=?${ownerClause}
  `);
  const params: Array<string | number> = [error.slice(0, 2_000), now, sessionId, turnIndex];
  if (owner !== undefined) params.push(owner);
  return Number(statement.run(...params).changes) > 0;
}

export function releaseExtractionJob(
  db: DatabaseSyncInstance,
  sessionId: string,
  turnIndex: number,
  owner: string,
  nextAttemptAt: number | null = null,
  now = Date.now(),
): void {
  db.prepare(`
    UPDATE gm_extraction_jobs
    SET state='pending', lease_owner=NULL, lease_until=NULL, next_attempt_at=?, updated_at=?
    WHERE session_id=? AND turn_index=? AND state='running' AND lease_owner=?
  `).run(nextAttemptAt, now, sessionId, turnIndex, owner);
}

export function getExtractionJob(
  db: DatabaseSyncInstance,
  sessionId: string,
  turnIndex: number,
): any | null {
  return db.prepare(`
    SELECT * FROM gm_extraction_jobs WHERE session_id=? AND turn_index=?
  `).get(sessionId, turnIndex) ?? null;
}

export function getPendingScopedExtractionTurns(
  db: DatabaseSyncInstance,
  limit = 100,
  now = Date.now(),
): Array<{ sessionId: string; turnIndex: number }> {
  return (db.prepare(`
    SELECT j.session_id, j.turn_index
    FROM gm_extraction_jobs j
    JOIN gm_turn_scopes s
      ON s.session_id=j.session_id AND s.turn_index=j.turn_index
    WHERE j.state='pending'
      AND (j.next_attempt_at IS NULL OR j.next_attempt_at <= ?)
    ORDER BY j.updated_at, j.session_id, j.turn_index
    LIMIT ?
  `).all(now, limit) as any[]).map(row => ({
    sessionId: String(row.session_id),
    turnIndex: Number(row.turn_index),
  }));
}

// ─── 记忆纠错、过期和验证 ────────────────────────────────────

export function getTurnMemoryById(db: DatabaseSyncInstance, id: string): GmTurnMemory | null {
  const row = db.prepare("SELECT * FROM gm_turn_memories WHERE id=?").get(id);
  return row ? toTurnMemory(db, row) : null;
}

export function archiveTurnMemory(db: DatabaseSyncInstance, id: string, reason?: string): boolean {
  const result = db.prepare(`
    UPDATE gm_turn_memories
    SET memory_status='archived', correction_reason=COALESCE(?, correction_reason), updated_at=?
    WHERE id=?
  `).run(reason?.slice(0, 500) ?? null, Date.now(), id);
  return Number(result.changes) > 0;
}

export function supersedeTurnMemory(
  db: DatabaseSyncInstance,
  oldId: string,
  newId: string,
  reason?: string,
): boolean {
  if (!oldId || !newId || oldId === newId) return false;
  db.exec("BEGIN IMMEDIATE");
  try {
    const oldRow = db.prepare("SELECT id FROM gm_turn_memories WHERE id=?").get(oldId);
    const newRow = db.prepare("SELECT id FROM gm_turn_memories WHERE id=?").get(newId);
    if (!oldRow || !newRow) {
      db.exec("ROLLBACK");
      return false;
    }
    db.prepare(`
      UPDATE gm_turn_memories
      SET memory_status='superseded', superseded_by=?, correction_reason=COALESCE(?, correction_reason),
          updated_at=?
      WHERE id=?
    `).run(newId, reason?.slice(0, 500) ?? null, Date.now(), oldId);
    db.prepare(`
      UPDATE gm_turn_memories
      SET supersedes_id=COALESCE(supersedes_id, ?), updated_at=?
      WHERE id=?
    `).run(oldId, Date.now(), newId);
    db.exec("COMMIT");
    return true;
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* no active transaction */ }
    throw error;
  }
}

export function setTurnMemoryValidity(
  db: DatabaseSyncInstance,
  id: string,
  validUntil: number | null,
  reason?: string,
): boolean {
  const result = db.prepare(`
    UPDATE gm_turn_memories
    SET valid_until=?, correction_reason=COALESCE(?, correction_reason), updated_at=?
    WHERE id=?
  `).run(validUntil, reason?.slice(0, 500) ?? null, Date.now(), id);
  return Number(result.changes) > 0;
}

export function verifyTurnMemory(db: DatabaseSyncInstance, id: string, confidence?: number): boolean {
  const result = db.prepare(`
    UPDATE gm_turn_memories
    SET last_verified_at=?, confidence=COALESCE(?, confidence), updated_at=?
    WHERE id=?
  `).run(Date.now(), confidence ?? null, Date.now(), id);
  return Number(result.changes) > 0;
}

/** Read exact durable message evidence for one node, in source order. */
export function getNodeSourceMessages(
  db: DatabaseSyncInstance,
  nodeId: string,
  excludedMessageIds: ReadonlySet<string> = new Set(),
): Array<{ messageId: string; sessionId: string; turnIndex: number; role: string; text: string; createdAt: number }> {
  const rows = db.prepare(`
    SELECT s.message_id, s.session_id, s.turn_index, m.role, m.content, m.created_at
    FROM gm_node_sources s
    JOIN gm_messages m ON m.id=s.message_id
    WHERE s.node_id=?
    ORDER BY s.turn_index, m.created_at
  `).all(nodeId) as any[];
  const results: Array<{ messageId: string; sessionId: string; turnIndex: number; role: string; text: string; createdAt: number }> = [];
  for (const row of rows) {
    if (excludedMessageIds.has(String(row.message_id))) continue;
    let text = "";
    try {
      text = extractStoredText(JSON.parse(row.content));
    } catch {
      text = String(row.content);
    }
    if (!text.trim()) continue;
    results.push({
      messageId: String(row.message_id),
      sessionId: row.session_id,
      turnIndex: row.turn_index,
      role: row.role,
      text,
      createdAt: row.created_at,
    });
  }
  return results;
}

/** Read text from legacy OpenClaw payloads and DSH block-based messages. */
export function extractStoredText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(extractStoredText).filter(Boolean).join("\n");
  if (!value || typeof value !== "object") return "";
  const record = value as Record<string, unknown>;
  if (record.type === "text" && typeof record.text === "string") {
    return record.text;
  }
  // Typed non-text blocks are reasoning/tool protocol data, not user-visible
  // evidence. Do not recurse into their payloads.
  if (typeof record.type === "string") return "";
  if (record.content !== undefined) return extractStoredText(record.content);
  if (record.message !== undefined) return extractStoredText(record.message);
  return "";
}

// ─── 分层轮次记忆 ──────────────────────────────────────────

function toTurnMemory(db: DatabaseSyncInstance, row: any): GmTurnMemory {
  const sources = (db.prepare(`
    SELECT message_id, turn_index
    FROM gm_turn_memory_sources
    WHERE memory_id=?
    ORDER BY source_order
  `).all(row.id) as any[]).map(source => ({
    messageId: String(source.message_id),
    turnIndex: Number(source.turn_index),
  }));
  return {
    id: String(row.id),
    sessionId: String(row.session_id),
    summary: String(row.summary),
    outcome: row.outcome as TurnOutcome,
    sources,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    scopeLevel: (row.scope_level ?? "unclassified") as MemoryScopeLevel,
    workspaceId: row.workspace_id ?? null,
    projectId: row.project_id ?? null,
    taskId: row.task_id ?? null,
    memoryStatus: (row.memory_status ?? "active") as MemoryStatus,
    supersedesId: row.supersedes_id ?? null,
    supersededBy: row.superseded_by ?? null,
    confidence: row.confidence === null || row.confidence === undefined ? 1 : Number(row.confidence),
    validUntil: row.valid_until === null || row.valid_until === undefined ? null : Number(row.valid_until),
    lastVerifiedAt: row.last_verified_at === null || row.last_verified_at === undefined ? null : Number(row.last_verified_at),
    correctionReason: row.correction_reason ?? null,
  };
}

/** 工作区路径归一化：反斜杠转正斜杠、去掉末尾斜杠、盘符大写。 */
export function normalizeWorkspaceId(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().replace(/\\/g, "/").replace(/\/+$/g, "");
  if (!normalized) return null;
  return normalized.replace(/^([a-z]):/, (_match, drive: string) => `${drive.toUpperCase()}:`);
}

/** 路径比较键：仅比较时做大小写折叠，不改变数据库保存的规范路径。 */
export function workspacePathKey(value: string | null | undefined): string | null {
  const normalized = normalizeWorkspaceId(value);
  return normalized ? normalized.toLowerCase() : null;
}

/** 目录边界安全的包含判断：GTA5 不会错误匹配 GTA50。 */
export function isSameOrChildWorkspacePath(
  child: string | null | undefined,
  parent: string | null | undefined,
): boolean {
  const childKey = workspacePathKey(child);
  const parentKey = workspacePathKey(parent);
  if (!childKey || !parentKey) return false;
  return childKey === parentKey || childKey.startsWith(`${parentKey}/`);
}

/** SQL 中按 Windows 路径规则比较 workspace_id：统一斜杠、去尾斜杠、忽略大小写。 */
function workspaceSqlPath(alias: string): string {
  return `RTRIM(REPLACE(COALESCE(${alias}.workspace_id, ''), char(92), '/'), '/') COLLATE NOCASE`;
}

/** SQL 中比较稳定的项目标识（路径型 project_id 同样忽略大小写）。 */
function projectSqlId(alias: string): string {
  return `COALESCE(${alias}.project_id, '') COLLATE NOCASE`;
}

/**
 * 作用域前置过滤 SQL：先判断 workspace/project/task 和记忆状态，再允许后续相关性评分。
 * global 必须显式标记；unclassified 仅在 includeHistory 且工作区匹配时放开。
 */
function recallScopeSql(scope: GmRecallScope | undefined, alias: string, params: unknown[]): string {
  const ws = normalizeWorkspaceId(scope?.workspaceId);
  const projectId = typeof scope?.projectId === "string" && scope.projectId.trim()
    ? scope.projectId.trim()
    : null;
  const taskId = typeof scope?.taskId === "string" && scope.taskId.trim()
    ? scope.taskId.trim()
    : null;
  const branches: string[] = [`${alias}.scope_level='global'`];
  if (ws) {
    // workspace_id 比较使用 Windows 规则：统一分隔符、去尾斜杠、忽略大小写，
    // 但不改写数据库中的原始规范路径。
    const wsExpr = workspaceSqlPath(alias);
    params.push(ws);
    branches.push(`(${alias}.scope_level='workspace' AND ${wsExpr} = ? COLLATE NOCASE)`);
    if (projectId) {
      params.push(ws, projectId);
      branches.push(`(${alias}.scope_level='project' AND ${wsExpr} = ? COLLATE NOCASE AND ${projectSqlId(alias)} = ? COLLATE NOCASE)`);
      // 项目级查询包含同一项目下的任务记忆，但不跨越到其他项目；
      // 每条记忆仍保留 task_id，供模型区分不同任务。
      if (!taskId) {
        params.push(ws, projectId);
        branches.push(`(${alias}.scope_level='task' AND ${wsExpr} = ? COLLATE NOCASE AND ${projectSqlId(alias)} = ? COLLATE NOCASE)`);
      }
    }
    if (taskId) {
      if (projectId) {
        params.push(ws, projectId, taskId);
        branches.push(`(${alias}.scope_level='task' AND ${wsExpr} = ? COLLATE NOCASE AND ${projectSqlId(alias)} = ? COLLATE NOCASE AND ${alias}.task_id = ?)`);
      } else {
        params.push(ws, taskId);
        branches.push(`(${alias}.scope_level='task' AND ${wsExpr} = ? COLLATE NOCASE AND ${alias}.project_id IS NULL AND ${alias}.task_id = ?)`);
      }
    }
    if (scope?.includeHistory) {
      // Legacy unclassified rows lack project/task ids. A project/task-scoped
      // query may open them only for an explicit workspace-wide history
      // request; ordinary "历史/上次" wording stays inside the current scope.
      const projectScoped = Boolean(projectId || taskId);
      if (!projectScoped || scope.historyScope === "workspace") {
        params.push(ws);
        branches.push(`(${alias}.scope_level='unclassified' AND ${wsExpr} = ? COLLATE NOCASE)`);
      }
    }
  }
  return `(${alias}.memory_status='active' AND ${alias}.superseded_by IS NULL
    AND (${alias}.valid_until IS NULL OR ${alias}.valid_until > CAST(strftime('%s','now') AS INTEGER) * 1000)
    AND (${branches.join(" OR ")}))`;
}

function turnMemoryId(sessionId: string, sources: Array<{ messageId: string }>): string {
  const sourceKey = sources.map(source => source.messageId).sort().join("\0");
  const digest = createHash("sha256").update(`${sessionId}\0${sourceKey}`).digest("hex");
  return `tm-${digest.slice(0, 32)}`;
}

function normalizedNavigationTerm(text: string): string {
  return text.trim().replace(/\s+/g, " ").toLocaleLowerCase();
}

function navigationTermId(normalized: string): string {
  return `nt-${createHash("sha256").update(normalized).digest("hex").slice(0, 32)}`;
}

function navigationTripleId(memoryId: string, subjectId: string, predicate: string, objectId: string): string {
  const key = `${memoryId}\0${subjectId}\0${predicate.trim()}\0${objectId}`;
  return `tr-${createHash("sha256").update(key).digest("hex").slice(0, 32)}`;
}

/** Store one compact index while retaining exact message provenance. */
export function upsertTurnMemory(
  db: DatabaseSyncInstance,
  input: {
    sessionId: string;
    summary: string;
    outcome: TurnOutcome;
    sources: Array<{ messageId: string; turnIndex: number }>;
    scopeLevel?: MemoryScopeLevel;
    workspaceId?: string | null;
    projectId?: string | null;
    taskId?: string | null;
  },
): GmTurnMemory {
  if (!input.sources.length) throw new Error("turn memory requires at least one durable source message");
  const id = turnMemoryId(input.sessionId, input.sources);
  const now = Date.now();
  const workspaceId = normalizeWorkspaceId(input.workspaceId);
  const projectId = typeof input.projectId === "string" && input.projectId.trim()
    ? input.projectId.trim()
    : null;
  const taskId = typeof input.taskId === "string" && input.taskId.trim()
    ? input.taskId.trim()
    : null;
  // 默认作用域只由明确的项目/任务归属推导；存在 workspaceId 绝不自动升级为 workspace。
  let scopeLevel: MemoryScopeLevel;
  if (input.scopeLevel === undefined || input.scopeLevel === null) {
    if (taskId && !workspaceId) throw new TypeError("task scope requires a valid workspaceId");
    if (projectId && !workspaceId) throw new TypeError("project scope requires a valid workspaceId");
    scopeLevel = taskId && workspaceId ? "task" : projectId && workspaceId ? "project" : "unclassified";
  } else {
    scopeLevel = input.scopeLevel;
    if (!["global", "workspace", "project", "task", "unclassified"].includes(scopeLevel)) {
      throw new TypeError(`invalid memory scope: ${String(scopeLevel)}`);
    }
    if (scopeLevel === "global" && (workspaceId || projectId || taskId)) {
      throw new TypeError("global scope cannot carry workspace/project/task ids");
    }
    if (scopeLevel === "workspace" && (!workspaceId || projectId || taskId)) {
      throw new TypeError("workspace scope requires a workspaceId and no project/task ids");
    }
    if (scopeLevel === "project" && (!workspaceId || !projectId || taskId)) {
      throw new TypeError("project scope requires workspaceId and projectId, and no taskId");
    }
    if (scopeLevel === "task" && (!workspaceId || !taskId)) {
      throw new TypeError("task scope requires workspaceId and taskId");
    }
    if (scopeLevel === "unclassified" && (projectId || taskId)) {
      throw new TypeError("unclassified scope cannot carry project/task ids");
    }
  }
  db.prepare(`
    INSERT INTO gm_turn_memories
      (id, session_id, summary, outcome, created_at, updated_at,
       scope_level, workspace_id, project_id, task_id, memory_status, confidence,
       last_verified_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', 1.0, ?)
    ON CONFLICT(id) DO UPDATE SET
      summary=excluded.summary,
      outcome=excluded.outcome,
      updated_at=excluded.updated_at,
      scope_level=excluded.scope_level,
      workspace_id=excluded.workspace_id,
      project_id=excluded.project_id,
      task_id=excluded.task_id,
      last_verified_at=excluded.last_verified_at
  `).run(
    id, input.sessionId, input.summary, input.outcome, now, now,
    scopeLevel, workspaceId, projectId, taskId, now,
  );
  const link = db.prepare(`
    INSERT OR IGNORE INTO gm_turn_memory_sources (memory_id, message_id, turn_index, source_order)
    SELECT ?, id, turn_index, ? FROM gm_messages WHERE id=?
  `);
  input.sources.forEach((source, index) => link.run(id, index, source.messageId));
  const row = db.prepare("SELECT * FROM gm_turn_memories WHERE id=?").get(id);
  return toTurnMemory(db, row);
}

export function getTurnMemoriesByIds(
  db: DatabaseSyncInstance,
  ids: string[],
  scope?: GmRecallScope,
): GmTurnMemory[] {
  const memories: GmTurnMemory[] = [];
  const params: unknown[] = [];
  const scopeCondition = recallScopeSql(scope, "tm", params);
  const statement = db.prepare(`
    SELECT tm.* FROM gm_turn_memories tm
    WHERE tm.id=? AND ${scopeCondition}
  `);
  for (const id of ids) {
    const row = statement.get(id, ...(params as any[]));
    if (row) memories.push(toTurnMemory(db, row));
  }
  return memories;
}

/**
 * 显式项目/任务作用域下，经核实的项目摘要（session_id 以 project-summary: 标识）
 * 不依赖查询关键词匹配，始终作为同一项目的背景恢复；不会访问其他项目或 unclassified。
 */
export function getVerifiedProjectSummaryMemories(
  db: DatabaseSyncInstance,
  scope: GmRecallScope | undefined,
  limit = 1,
): GmTurnMemory[] {
  const workspaceId = normalizeWorkspaceId(scope?.workspaceId);
  const projectId = typeof scope?.projectId === "string" ? scope.projectId.trim() : "";
  if (!workspaceId || !projectId) return [];
  const params: unknown[] = [];
  const scopeCondition = recallScopeSql({
    workspaceId,
    projectId,
    includeHistory: false,
  }, "tm", params);
  const rows = db.prepare(`
    SELECT tm.* FROM gm_turn_memories tm
    WHERE ${scopeCondition}
      AND tm.scope_level='project'
      AND tm.session_id LIKE 'project-summary:%'
    ORDER BY tm.updated_at DESC, tm.id
    LIMIT ?
  `).all(...(params as any[]), Math.max(1, Math.floor(limit))) as any[];
  return rows.map(row => toTurnMemory(db, row));
}

/**
 * Recent summaries are reference-resolution context, not extraction evidence.
 * `beforeTurn` prevents the current Q/A pair from feeding itself on retries.
 */
export function getRecentTurnMemoriesBySession(
  db: DatabaseSyncInstance,
  sessionId: string,
  beforeTurn: number,
  limit: number,
): GmTurnMemory[] {
  if (!Number.isFinite(beforeTurn) || limit <= 0) return [];
  const rows = db.prepare(`
    SELECT tm.*
    FROM gm_turn_memories tm
    WHERE tm.session_id=?
      AND tm.memory_status='active' AND tm.superseded_by IS NULL
      AND (tm.valid_until IS NULL OR tm.valid_until > CAST(strftime('%s','now') AS INTEGER) * 1000)
      AND NOT EXISTS (
        SELECT 1 FROM gm_turn_memory_sources source
        WHERE source.memory_id=tm.id AND source.turn_index>=?
      )
    ORDER BY (
      SELECT MAX(source.turn_index)
      FROM gm_turn_memory_sources source
      WHERE source.memory_id=tm.id
    ) DESC, tm.updated_at DESC, tm.id
    LIMIT ?
  `).all(sessionId, beforeTurn, limit) as any[];
  return rows.map(row => toTurnMemory(db, row)).reverse();
}

function upsertNavigationTerm(db: DatabaseSyncInstance, text: string): string {
  const display = text.trim().replace(/\s+/g, " ");
  const normalized = normalizedNavigationTerm(display);
  if (!normalized) throw new TypeError("navigation term must not be empty");
  const id = navigationTermId(normalized);
  const now = Date.now();
  db.prepare(`
    INSERT INTO gm_navigation_terms
      (id, normalized, display_text, community_id, created_at, updated_at)
    VALUES (?, ?, ?, NULL, ?, ?)
    ON CONFLICT(normalized) DO UPDATE SET
      display_text=excluded.display_text,
      updated_at=excluded.updated_at
  `).run(id, normalized, display, now, now);
  return id;
}

/**
 * Atomically replace the navigation generated for one compact turn. The
 * model's subject/predicate/object values are stored verbatim after whitespace
 * normalization; the host applies no semantic gate or inferred relation.
 */
export function replaceNavigationTriples(
  db: DatabaseSyncInstance,
  memory: GmTurnMemory,
  triples: Array<{ subject: string; predicate: string; object: string }>,
): void {
  db.exec("BEGIN");
  try {
    db.prepare("DELETE FROM gm_navigation_triples WHERE memory_id=?").run(memory.id);
    const insert = db.prepare(`
      INSERT OR IGNORE INTO gm_navigation_triples
        (id, memory_id, session_id, subject_id, predicate, object_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    for (const triple of triples) {
      const subjectId = upsertNavigationTerm(db, triple.subject);
      const objectId = upsertNavigationTerm(db, triple.object);
      const predicate = triple.predicate.trim().replace(/\s+/g, " ");
      if (!predicate) throw new TypeError("navigation predicate must not be empty");
      insert.run(
        navigationTripleId(memory.id, subjectId, predicate, objectId),
        memory.id,
        memory.sessionId,
        subjectId,
        predicate,
        objectId,
        Date.now(),
      );
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/** Return navigation in the same memory-relevance order supplied by recall. */
export function getNavigationTriplesForMemories(
  db: DatabaseSyncInstance,
  memoryIds: string[],
  termScores?: ReadonlyMap<string, number>,
): GmNavigationTriple[] {
  if (!memoryIds.length) return [];
  const query = db.prepare(`
    SELECT triple.*, subject.display_text AS subject,
           subject.community_id AS subject_community_id,
           object.display_text AS object,
           object.community_id AS object_community_id
    FROM gm_navigation_triples triple
    JOIN gm_navigation_terms subject ON subject.id=triple.subject_id
    JOIN gm_navigation_terms object ON object.id=triple.object_id
    WHERE triple.memory_id=?
    ORDER BY triple.created_at, triple.id
  `);
  return memoryIds.flatMap(memoryId => {
    const triples = (query.all(memoryId) as any[]).map(row => ({
      id: String(row.id),
      memoryId: String(row.memory_id),
      sessionId: String(row.session_id),
      subjectId: String(row.subject_id),
      subject: String(row.subject),
      predicate: String(row.predicate),
      objectId: String(row.object_id),
      object: String(row.object),
      subjectCommunityId: row.subject_community_id ? String(row.subject_community_id) : null,
      objectCommunityId: row.object_community_id ? String(row.object_community_id) : null,
      createdAt: Number(row.created_at),
    } satisfies GmNavigationTriple));
    if (!termScores?.size || triples.length < 2) return triples;

    // A selected source memory may contain many facts. Send only the edge(s)
    // that best explain this query-time graph route; the complete original Q/A
    // remains the factual evidence and is never shortened here.
    const relevance = triples.map(triple => {
      const subject = termScores.get(triple.subjectId) ?? 0;
      const object = termScores.get(triple.objectId) ?? 0;
      return {
        triple,
        connected: subject > 0 && object > 0,
        score: subject > 0 && object > 0
          ? Math.sqrt(subject * object)
          : Math.max(subject, object),
      };
    });
    const connected = relevance.some(candidate => candidate.connected);
    const eligible = connected
      ? relevance.filter(candidate => candidate.connected)
      : relevance;
    const best = Math.max(...eligible.map(candidate => candidate.score));
    return eligible
      .filter(candidate => candidate.score === best)
      .map(candidate => candidate.triple);
  });
}

/**
 * Resolve query seeds from the compact SPO index without another model call.
 * Summary vectors handle paraphrases; this path deliberately handles literal
 * entity/attribute mentions and preserves the graph's exact vocabulary.
 */
export function findNavigationSeedTermIds(
  db: DatabaseSyncInstance,
  query: string,
  memoryIds: string[] = [],
  scope?: GmRecallScope,
): string[] {
  const normalizedQuery = normalizedNavigationTerm(query);
  const seeds: string[] = [];
  const seen = new Set<string>();
  const append = (id: string) => {
    if (!id || seen.has(id)) return;
    seen.add(id);
    seeds.push(id);
  };
  // 导航词表的历史 workspace_id 为空不代表全局可访问；候选词必须来自
  // 当前作用域可访问记忆的 triple，后续召回还要再次关联 gm_turn_memories。
  const allowedIds = scopedMemoryIds(db, scope);
  if (!allowedIds.size) return [];
  const scopedTermIds = new Set<string>();
  const tripleStatement = db.prepare(`
    SELECT subject_id, object_id FROM gm_navigation_triples WHERE memory_id=?
  `);
  for (const memoryId of allowedIds) {
    for (const row of tripleStatement.all(memoryId) as any[]) {
      scopedTermIds.add(String(row.subject_id));
      scopedTermIds.add(String(row.object_id));
    }
  }
  if (!scopedTermIds.size) return [];

  if (normalizedQuery && normalizedQuery.length >= 2 && isDistinctiveTerm(normalizedQuery)) {
    const rows = db.prepare(
      "SELECT id, normalized FROM gm_navigation_terms ORDER BY updated_at DESC, id",
    ).all() as Array<{ id: string; normalized: string }>;
    const literalMatches = rows.filter(row => {
      if (!scopedTermIds.has(String(row.id))) return false;
      if (!isDistinctiveNavigationTerm(row.normalized)) return false;
      if (normalizedQuery === row.normalized) return true;
      // 英文/技术词按词边界匹配，避免 "com" 在 "computer" 中误命中；
      // 中文按包含匹配，但也必须通过泛词表与长度过滤。
      if (/^[a-z0-9._-]+$/.test(row.normalized)) {
        const escaped = row.normalized.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        return new RegExp(`(^|[^a-z0-9_])${escaped}([^a-z0-9_]|$)`, "i").test(normalizedQuery);
      }
      return normalizedQuery.includes(row.normalized);
    }).filter(row => {
      // 防止单字符和纯数字词通过（即使遗留 DB 中存在）。
      if (row.normalized.length < 2) return false;
      if (!/[a-zA-Z\u4e00-\u9fff]/.test(row.normalized)) return false;
      return true;
    });
    // Prefer the most specific stored phrase. If both "ReleaseOrchestrator"
    // and "ReleaseOrchestrator addService" match, the shorter hub must not
    // expand unrelated memories. Independent terms remain separate seeds.
    for (const row of literalMatches) {
      const isContainedByMoreSpecificMatch = literalMatches.some(other =>
        other.id !== row.id
        && other.normalized.length > row.normalized.length
        && other.normalized.includes(row.normalized)
      );
      if (!isContainedByMoreSpecificMatch) append(String(row.id));
    }
  }

  // Literal entity/attribute evidence is the strongest routing signal. Only
  // fall back to endpoints from semantically matched summaries when the user
  // phrased the question differently from every stored navigation term.
  if (!seeds.length && memoryIds.length) {
    const statement = db.prepare(`
      SELECT subject_id, object_id
      FROM gm_navigation_triples
      WHERE memory_id=?
      ORDER BY created_at, id
    `);
    for (const memoryId of memoryIds) {
      if (!allowedIds.has(memoryId)) continue;
      for (const row of statement.all(memoryId) as any[]) {
        append(String(row.subject_id));
        append(String(row.object_id));
      }
    }
  }
  return seeds;
}

/**
 * A community is a local candidate scope, never prompt content by itself.
 * When fresh terms have not been assigned yet, the complete compact graph is
 * still cheap enough for query-time PPR and avoids a false negative.
 */
export function navigationCandidateTermIds(
  db: DatabaseSyncInstance,
  seedIds: string[],
  scope?: GmRecallScope,
): string[] {
  if (!seedIds.length) return [];
  // 只允许当前作用域记忆引用过的词进入候选；空 workspace 词条不能绕过隔离。
  const allowedIds = scopedMemoryIds(db, scope);
  if (!allowedIds.size) return [];
  const scopedTermIds = new Set<string>();
  const tripleStatement = db.prepare(`
    SELECT subject_id, object_id FROM gm_navigation_triples WHERE memory_id=?
  `);
  for (const memoryId of allowedIds) {
    for (const row of tripleStatement.all(memoryId) as any[]) {
      scopedTermIds.add(String(row.subject_id));
      scopedTermIds.add(String(row.object_id));
    }
  }
  const allowedSeeds = seedIds.filter(id => scopedTermIds.has(String(id)));
  if (!allowedSeeds.length) return [];
  const communityStatement = db.prepare(
    "SELECT community_id FROM gm_navigation_terms WHERE id=?",
  );
  const communities = new Set<string>();
  for (const seedId of allowedSeeds) {
    const row = communityStatement.get(seedId) as { community_id?: string | null } | undefined;
    if (row?.community_id) communities.add(String(row.community_id));
  }

  if (!communities.size) {
    // 旧实现返回全库所有词条；现在只返回作用域内的种子与作用域词条。
    return allowedSeeds;
  }

  const candidates = new Set(allowedSeeds);
  const statement = db.prepare(
    "SELECT id FROM gm_navigation_terms WHERE community_id=? ORDER BY id",
  );
  for (const community of communities) {
    for (const row of statement.all(community) as any[]) {
      const id = String(row.id);
      if (scopedTermIds.has(id)) candidates.add(id);
    }
  }
  return Array.from(candidates);
}

/** Map query-local graph relevance back to the exact dialogue evidence. */
export function navigationMemoryScores(
  db: DatabaseSyncInstance,
  termScores: ReadonlyMap<string, number>,
  scope?: GmRecallScope,
): Map<string, number> {
  const scores = new Map<string, number>();
  if (!termScores.size) return scores;
  const allowedIds = scopedMemoryIds(db, scope);
  if (!allowedIds.size) return scores;
  const rows = db.prepare(`
    SELECT memory_id, subject_id, object_id
    FROM gm_navigation_triples
    ORDER BY created_at, id
  `).all() as Array<{ memory_id: string; subject_id: string; object_id: string }>;
  for (const row of rows) {
    const memoryId = String(row.memory_id);
    if (!allowedIds.has(memoryId)) continue;
    // Max endpoint relevance prevents a verbose turn with many triples from
    // outranking a concise turn solely because it emitted more graph edges.
    const score = Math.max(
      termScores.get(String(row.subject_id)) ?? 0,
      termScores.get(String(row.object_id)) ?? 0,
    );
    if (score > (scores.get(memoryId) ?? 0)) scores.set(memoryId, score);
  }
  return scores;
}

export function rankTurnMemoryIdsByNavigation(
  db: DatabaseSyncInstance,
  termScores: ReadonlyMap<string, number>,
  scope?: GmRecallScope,
): string[] {
  const scores = navigationMemoryScores(db, termScores, scope);
  return Array.from(scores)
    .filter(([, score]) => score > 0)
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
    .map(([memoryId]) => memoryId);
}

export function updateNavigationCommunities(
  db: DatabaseSyncInstance,
  labels: Map<string, string>,
): void {
  const statement = db.prepare("UPDATE gm_navigation_terms SET community_id=? WHERE id=?");
  db.exec("BEGIN");
  try {
    for (const [id, communityId] of labels) statement.run(communityId, id);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function hasTurnMemories(db: DatabaseSyncInstance): boolean {
  return Number((db.prepare("SELECT COUNT(*) AS count FROM gm_turn_memories").get() as any)?.count ?? 0) > 0;
}

/** 供 recaller 使用：判断给定作用域内是否存在未分类历史记忆（仅显式历史查询）。 */
export function hasScopedHistoryMemories(db: DatabaseSyncInstance, scope?: GmRecallScope): boolean {
  if (!scope?.includeHistory) return false;
  const ws = normalizeWorkspaceId(scope.workspaceId);
  if (!ws) return false;
  const row = db.prepare(`
    SELECT COUNT(*) AS count FROM gm_turn_memories tm
    WHERE tm.scope_level='unclassified'
      AND ${workspaceSqlPath("tm")} = ? COLLATE NOCASE
      AND tm.memory_status='active' AND tm.superseded_by IS NULL
      AND (tm.valid_until IS NULL OR tm.valid_until > CAST(strftime('%s','now') AS INTEGER) * 1000)
  `).get(ws) as { count?: number } | undefined;
  return Number(row?.count ?? 0) > 0;
}

/**
 * 泛词与低区分度词过滤表（小写）：单字、无意义数字、中文常见泛词、英文停用词。
 * 只作为召回过滤，不删除数据库中任何词条。
 */
const GENERIC_CJK_TERMS = new Set([
  "文件","问题","安装","日志","配置","处理","修改","项目","任务","记忆","数据","系统",
  "测试","结果","方法","方案","检查","需要","可以","使用","一下","这个","那个","我们",
  "你们","他们","现在","已经","然后","因为","所以","如何","怎么","什么","为什么",
  "是否","没有","不是","进行","出现","失败","成功","查看","确认","报告","记录","操作",
  "内容","信息","方式","部分","时间","用户","助手","工具","插件","源码","情况","原因",
  "东西","地方","时候","继续","开始","目前","当前","之后","之前","以后","以前","这些",
  "那些","这样","那样","里面","外面","上面","下面","方式","可能","应该","必须","不要",
  "不能","无法","工作","工作区","资源","版本","更新","删除","创建","保存","读取",
  "写入","返回","设置","显示","打开","关闭","运行","执行","分析","整理","核对","校验",
  "验证","通过","没有","如果","那么","但是","而且","还是","或者","以及","对于","关于",
]);
const GENERIC_ASCII_TERMS = new Set([
  "the","and","for","with","that","this","from","are","was","were","will","would",
  "can","could","should","have","has","had","not","but","all","any","you","your",
  "our","out","about","after","before","into","over","under","more","most","some",
  "than","then","there","they","them","what","when","where","which","while","who",
  "why","how","use","used","using","file","files","install","problem","log","config",
  "fix","change","project","task","memory","data","system","test","result","method",
  "report","check","need","error","failed","success","update","delete","create",
  "read","write","run","add","remove","get","set","now","new","old","true","false",
  "none","null","undefined","console","error","info","warn","debug","yes","no",
]);

/** 归一化中文/英文文本用于关键词匹配。 */
function semanticLower(text: string): string {
  return text.toLowerCase().replace(/\s+/g, " ").trim();
}

/** 判断单个归一化词是否有足够区分度。 */
export function isDistinctiveTerm(normalized: string): boolean {
  const term = normalized.trim();
  if (!term) return false;
  // 单字符、纯数字、纯标点、长度 1 的英文/中文全部过滤。
  if (term.length < 2) return false;
  if (/^[\d\s.,%+\-_/\\:：]+$/.test(term)) return false;
  if (/^[a-z0-9]$/i.test(term)) return false;
  const lower = term.toLowerCase();
  if (GENERIC_CJK_TERMS.has(lower) || GENERIC_ASCII_TERMS.has(lower)) return false;
  // 纯中文常见单字（如 无、零）已经由长度过滤；两个以上标点无语义。
  if (!/[\p{L}\p{N}]/u.test(term)) return false;
  return true;
}

/**
 * 从查询中抽取用于词法匹配的关键词。
 * 英文/数字技术词保留（如 KernelSU、TASKS.json、v17、F9）；中文按常用词与二元片段打分。
 */
export function extractRecallKeywords(query: string): Array<{ term: string; weight: number }> {
  const lower = semanticLower(query);
  const map = new Map<string, number>();
  // 英文、技术名、带数字的型号；过滤停用词和纯数字。
  for (const match of lower.matchAll(/[a-z][a-z0-9._-]{1,}|[a-z]+\d+[a-z0-9._-]*|\b\d+[a-z][a-z0-9._-]*/g)) {
    const raw = match[0].replace(/^[._-]+|[._-]+$/g, "");
    if (raw.length < 2 || !isDistinctiveTerm(raw)) continue;
    if (/^\d+$/.test(raw)) continue;
    map.set(raw, Math.max(map.get(raw) ?? 0, raw.length >= 4 ? 2.2 : 1.5));
  }
  // 中文连续片段：先按标点和停用泛词切分，再取 2–6 字子串和整体片段片段打分。
  const cjkRuns = lower.match(/[\u4e00-\u9fff]{2,}/g) ?? [];
  const FUNCTION_CHARS = /[的了呢吗吧啊呀嘛哦哈是在和与及或而但把被给对向从于之其]/g;
  for (const run of cjkRuns) {
    const cleanedRun = run.replace(FUNCTION_CHARS, " ");
    const pieces = cleanedRun.split(/[\s，。！？、；：,.!?;:（）()【】\[\]「」『』"']+/).filter(Boolean);
    for (const piece of pieces) {
      if (piece.length < 2) continue;
      if (isDistinctiveTerm(piece)) {
        map.set(piece, Math.max(map.get(piece) ?? 0, piece.length >= 4 ? 2.0 : 1.2));
      }
      // 二元片段用于避免整句无法匹配摘要中的局部关键词；泛词片段被过滤。
      for (let i = 0; i < piece.length - 1; i += 1) {
        const bi = piece.slice(i, i + 2);
        if (!isDistinctiveTerm(bi)) continue;
        if (GENERIC_CJK_TERMS.has(bi)) continue;
        map.set(bi, Math.max(map.get(bi) ?? 0, 1.0));
      }
    }
  }
  return Array.from(map.entries())
    .sort((a, b) => b[1] - a[1] || b[0].length - a[0].length || a[0].localeCompare(b[0]))
    .slice(0, 16)
    .map(([term, weight]) => ({ term, weight }));
}

function termMatches(textLower: string, term: string): boolean {
  if (!term) return false;
  if (/^[a-z0-9._-]+$/.test(term)) {
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(^|[^a-z0-9_])${escaped}([^a-z0-9_]|$)`, "i").test(textLower);
  }
  return textLower.includes(term);
}

/**
 * Lexical fallback for hosts without a working embedding provider.
 * Scope/status filtering is applied in SQL before keyword relevance scoring;
 * generic words never trigger recall by themselves.
 */
export function searchTurnMemories(
  db: DatabaseSyncInstance,
  query: string,
  limit: number,
  scope?: GmRecallScope,
): GmTurnMemory[] {
  const phrase = query.trim().replace(/\s+/g, " ");
  if (!phrase) return [];
  const params: unknown[] = [];
  const scopeSql = recallScopeSql(scope, "tm", params);
  const rows = db.prepare(`
    SELECT tm.* FROM gm_turn_memories tm
    WHERE ${scopeSql}
  `).all(...(params as any[])) as any[];
  if (!rows.length) return [];
  const keywords = extractRecallKeywords(phrase);
  const hasStrongIdentifier = keywords.some(keyword => keyword.weight >= 2.2);
  const lowerPhrase = semanticLower(phrase);
  const now = Date.now();
  const scored: Array<{ row: any; score: number; coverage: number }> = [];
  for (const row of rows) {
    const summary = String(row.summary ?? "");
    const summaryLower = semanticLower(summary);
    let matched = 0;
    let total = 0;
    let matchedWeight = 0;
    let totalWeight = 0;
    let matchedStrongIdentifier = false;
    for (const keyword of keywords) {
      total += 1;
      totalWeight += keyword.weight;
      if (termMatches(summaryLower, keyword.term)) {
        matched += 1;
        matchedWeight += keyword.weight;
        if (keyword.weight >= 2.2) matchedStrongIdentifier = true;
      }
    }
    // 完整短语匹配是强相关，但只有短语本身有区分度才生效。
    const exact = lowerPhrase.length >= 2 && isDistinctiveTerm(lowerPhrase) && summaryLower.includes(lowerPhrase);
    if (!matched) continue;
    const coverage = totalWeight > 0 ? matchedWeight / totalWeight : 0;
    // 查询里存在型号、文件名、路径或测试编号等强标识时，摘要必须命中至少
    // 一个这样的标识；不能让“是什么、只输出、该编号”等通用指令词把真正
    // 包含标识的记忆挤出召回。
    if (hasStrongIdentifier && !matchedStrongIdentifier) continue;
    // 低相关性拒绝：查询关键词加权覆盖度过低（例如只命中一个泛化动词）不召回。
    // 强标识命中时允许其余通用词不覆盖，避免被附加说明稀释。
    if (matchedWeight < 1.0 || (!matchedStrongIdentifier && coverage < 0.4)) continue;
    // 新近度仅作为微小打破平局因素，置信度默认值不用于加权。
    const ageDays = Math.max(0, (now - Number(row.updated_at ?? 0)) / 86_400_000);
    const recency = ageDays < 14 ? 0.03 : 0;
    const score = (exact ? 3 : 0) + matchedWeight + coverage * 2 + recency;
    scored.push({ row, score, coverage });
  }
  scored.sort((a, b) => b.score - a.score || Number(b.row.updated_at) - Number(a.row.updated_at) || String(a.row.id).localeCompare(String(b.row.id)));
  return scored.slice(0, Math.max(1, limit)).map(item => toTurnMemory(db, item.row));
}

export function isDistinctiveNavigationTerm(normalized: string): boolean {
  return isDistinctiveTerm(normalized);
}

/** 返回作用域内可访问的记忆 ID 列表（用于导航图局部计算）。 */
export function getScopedMemoryIds(db: DatabaseSyncInstance, scope?: GmRecallScope): string[] {
  const params: unknown[] = [];
  const scopeSql = recallScopeSql(scope, "tm", params);
  const rows = db.prepare(`SELECT tm.id FROM gm_turn_memories tm WHERE ${scopeSql}`).all(...(params as any[])) as any[];
  return rows.map(row => String(row.id));
}

/** 在指定作用域内读取可访问的记忆 ID 集合（用于导航图候选限制）。 */
function scopedMemoryIds(db: DatabaseSyncInstance, scope?: GmRecallScope): Set<string> {
  return new Set(getScopedMemoryIds(db, scope));
}

export function saveTurnVector(
  db: DatabaseSyncInstance,
  memoryId: string,
  content: string,
  vec: number[],
): void {
  const hash = createHash("md5").update(content).digest("hex");
  db.prepare(`
    INSERT INTO gm_turn_vectors (memory_id, content_hash, embedding)
    VALUES (?, ?, ?)
    ON CONFLICT(memory_id) DO UPDATE SET
      content_hash=excluded.content_hash,
      embedding=excluded.embedding
  `).run(memoryId, hash, embeddingBlob(vec));
}

export function getTurnVectorHash(db: DatabaseSyncInstance, memoryId: string): string | null {
  return (db.prepare("SELECT content_hash FROM gm_turn_vectors WHERE memory_id=?").get(memoryId) as any)
    ?.content_hash ?? null;
}

export type ScoredTurnMemory = { memory: GmTurnMemory; score: number };

export function turnMemoryVectorSearchWithScore(
  db: DatabaseSyncInstance,
  queryVec: number[],
  limit: number,
  minScore: number,
  scope?: GmRecallScope,
): ScoredTurnMemory[] {
  const params: unknown[] = [];
  const scopeSql = recallScopeSql(scope, "m", params);
  const rows = db.prepare(`
    SELECT v.embedding, m.*
    FROM gm_turn_vectors v
    JOIN gm_turn_memories m ON m.id=v.memory_id
    WHERE ${scopeSql}
  `).all(...(params as any[])) as any[];
  if (!rows.length) return [];
  const query = new Float32Array(queryVec);
  const queryNorm = vectorNorm(query);
  if (queryNorm === 0) return [];
  return rows.map(row => ({
    memory: toTurnMemory(db, row),
    score: cosineSimilarity(query, queryNorm, row.embedding as Uint8Array),
  })).filter(result => result.score >= minScore)
    .sort((left, right) => right.score - left.score)
    .slice(0, limit);
}

/** Resolve graph navigation nodes whose evidence belongs to matched turns. */
export function nodesForTurnMemories(
  db: DatabaseSyncInstance,
  memoryIds: string[],
  limit: number,
): GmNode[] {
  const results: GmNode[] = [];
  const seen = new Set<string>();
  const statement = db.prepare(`
    SELECT DISTINCT n.*
    FROM gm_turn_memory_sources memory_source
    JOIN gm_node_sources node_source ON node_source.message_id=memory_source.message_id
    JOIN gm_nodes n ON n.id=node_source.node_id
    WHERE memory_source.memory_id=? AND n.status='active'
    ORDER BY n.updated_at DESC
  `);
  for (const memoryId of memoryIds) {
    for (const row of statement.all(memoryId) as any[]) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      results.push(toNode(row));
      if (results.length >= limit) return results;
    }
  }
  return results;
}

/** Read exact Q/A evidence for matched compact memories. */
export function getTurnMemorySourceMessages(
  db: DatabaseSyncInstance,
  memoryId: string,
  excludedMessageIds: ReadonlySet<string> = new Set(),
): Array<{ sessionId: string; turnIndex: number; role: string; text: string; createdAt: number }> {
  const rows = db.prepare(`
    SELECT m.id, tm.session_id, source.turn_index, m.role, m.content, m.created_at
    FROM gm_turn_memory_sources source
    JOIN gm_turn_memories tm ON tm.id=source.memory_id
    JOIN gm_messages m ON m.id=source.message_id
    WHERE source.memory_id=?
    ORDER BY source.source_order
  `).all(memoryId) as any[];
  return rows.flatMap(row => {
    if (excludedMessageIds.has(String(row.id))) return [];
    let text = "";
    try {
      text = extractStoredText(JSON.parse(row.content));
    } catch {
      text = String(row.content);
    }
    return text.trim() ? [{
      sessionId: String(row.session_id),
      turnIndex: Number(row.turn_index),
      role: String(row.role),
      text,
      createdAt: Number(row.created_at),
    }] : [];
  });
}

// ─── 统计 ────────────────────────────────────────────────────

export function getStats(db: DatabaseSyncInstance): {
  totalNodes: number;
  byType: Record<string, number>;
  totalEdges: number;
  byEdgeType: Record<string, number>;
  communities: number;
  turnMemories: number;
  navigationTerms: number;
  navigationTriples: number;
  navigationCommunities: number;
} {
  const totalNodes = (db.prepare("SELECT COUNT(*) as c FROM gm_nodes WHERE status='active'").get() as any).c;
  const byType: Record<string, number> = {};
  for (const r of db.prepare("SELECT type, COUNT(*) as c FROM gm_nodes WHERE status='active' GROUP BY type").all() as any[]) {
    byType[r.type] = r.c;
  }
  const totalEdges = (db.prepare("SELECT COUNT(*) as c FROM gm_edges").get() as any).c;
  const byEdgeType: Record<string, number> = {};
  for (const r of db.prepare("SELECT type, COUNT(*) as c FROM gm_edges GROUP BY type").all() as any[]) {
    byEdgeType[r.type] = r.c;
  }
  const communities = (db.prepare(
    "SELECT COUNT(DISTINCT community_id) as c FROM gm_nodes WHERE status='active' AND community_id IS NOT NULL"
  ).get() as any).c;
  const turnMemories = Number((db.prepare("SELECT COUNT(*) AS c FROM gm_turn_memories").get() as any).c);
  const navigationTerms = Number((db.prepare("SELECT COUNT(*) AS c FROM gm_navigation_terms").get() as any).c);
  const navigationTriples = Number((db.prepare("SELECT COUNT(*) AS c FROM gm_navigation_triples").get() as any).c);
  const navigationCommunities = Number((db.prepare(
    "SELECT COUNT(DISTINCT community_id) AS c FROM gm_navigation_terms WHERE community_id IS NOT NULL",
  ).get() as any).c);
  return {
    totalNodes,
    byType,
    totalEdges,
    byEdgeType,
    communities,
    turnMemories,
    navigationTerms,
    navigationTriples,
    navigationCommunities,
  };
}

// ─── 向量存储 + 搜索 ────────────────────────────────────────

export function saveVector(db: DatabaseSyncInstance, nodeId: string, content: string, vec: number[]): void {
  const hash = createHash("md5").update(content).digest("hex");
  db.prepare(`INSERT INTO gm_vectors (node_id, content_hash, embedding) VALUES (?,?,?)
    ON CONFLICT(node_id) DO UPDATE SET content_hash=excluded.content_hash, embedding=excluded.embedding`)
    .run(nodeId, hash, embeddingBlob(vec));
}

export function getVectorHash(db: DatabaseSyncInstance, nodeId: string): string | null {
  return (db.prepare("SELECT content_hash FROM gm_vectors WHERE node_id=?").get(nodeId) as any)?.content_hash ?? null;
}

export function getVectorStats(db: DatabaseSyncInstance): { count: number; dimensions: number[] } {
  const count = Number((db.prepare("SELECT COUNT(*) AS c FROM gm_vectors").get() as any)?.c ?? 0);
  const rows = db.prepare("SELECT embedding FROM gm_vectors").all() as Array<{ embedding: Uint8Array }>;
  const dimensions = [...new Set(rows.map((row) => row.embedding.byteLength / 4))].sort((a, b) => a - b);
  return { count, dimensions };
}

export type ScoredNode = { node: GmNode; score: number };

export function vectorSearchWithScore(
  db: DatabaseSyncInstance,
  queryVec: number[],
  limit: number,
  minScore?: number,
  withoutTurnMemory = false,
): ScoredNode[] {
  const rows = db.prepare(`
    SELECT v.node_id, v.embedding, n.*
    FROM gm_vectors v JOIN gm_nodes n ON n.id = v.node_id
    WHERE n.status = 'active'
      ${withoutTurnMemory ? `AND NOT EXISTS (
        SELECT 1 FROM gm_node_sources node_source
        JOIN gm_turn_memory_sources memory_source
          ON memory_source.message_id=node_source.message_id
        WHERE node_source.node_id=n.id
      )` : ""}
  `).all() as any[];

  if (!rows.length) return [];

  const q = new Float32Array(queryVec);
  const qNorm = vectorNorm(q);
  if (qNorm === 0) return [];

  return rows
    .map(row => ({
      score: cosineSimilarity(q, qNorm, row.embedding as Uint8Array),
      node: toNode(row),
    }))
    .filter(s => minScore === undefined || s.score >= minScore)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}

/** 兼容旧接口 */
export function vectorSearch(db: DatabaseSyncInstance, queryVec: number[], limit: number, minScore?: number): GmNode[] {
  return vectorSearchWithScore(db, queryVec, limit, minScore).map(s => s.node);
}

/**
 * 社区代表节点：每个社区取最近更新的 topN 个节点
 * 用于泛化召回 —— 用户问"做了哪些工作"时按领域返回概览
 */
export function communityRepresentatives(db: DatabaseSyncInstance, perCommunity = 2): GmNode[] {
  const rows = db.prepare(`
    SELECT * FROM gm_nodes
    WHERE status = 'active' AND community_id IS NOT NULL
    ORDER BY community_id, updated_at DESC
  `).all() as any[];

  const byCommunity = new Map<string, GmNode[]>();
  for (const r of rows) {
    const node = toNode(r);
    const cid = r.community_id as string;
    if (!byCommunity.has(cid)) byCommunity.set(cid, []);
    const list = byCommunity.get(cid)!;
    if (list.length < perCommunity) list.push(node);
  }

  // 社区按最新更新时间排序
  const communities = Array.from(byCommunity.entries())
    .sort((a, b) => {
      const aTime = Math.max(...a[1].map(n => n.updatedAt));
      const bTime = Math.max(...b[1].map(n => n.updatedAt));
      return bTime - aTime;
    });

  const result: GmNode[] = [];
  for (const [, nodes] of communities) {
    result.push(...nodes);
  }
  return result;
}
