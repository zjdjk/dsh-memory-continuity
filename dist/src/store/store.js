/**
 * graph-memory
 *
 * By: adoresever
 * Email: Wywelljob@gmail.com
 */
import { createHash } from "crypto";
// ─── 工具 ─────────────────────────────────────────────────────
function uid(p) {
    return `${p}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
}
function embeddingBlob(vector) {
    const values = new Float32Array(vector);
    return new Uint8Array(values.buffer, values.byteOffset, values.byteLength);
}
function vectorNorm(vector) {
    return Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
}
function cosineSimilarity(query, queryNorm, raw) {
    const vector = new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength / 4);
    if (vector.length !== query.length)
        return Number.NEGATIVE_INFINITY;
    let dot = 0;
    let candidateSquaredNorm = 0;
    for (let index = 0; index < query.length; index += 1) {
        dot += vector[index] * query[index];
        candidateSquaredNorm += vector[index] * vector[index];
    }
    return dot / (Math.sqrt(candidateSquaredNorm) * queryNorm + 1e-9);
}
function toNode(r) {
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
function toEdge(r) {
    return {
        id: r.id, fromId: r.from_id, toId: r.to_id, type: r.type,
        instruction: r.instruction, condition: r.condition ?? undefined,
        sessionId: r.session_id, createdAt: r.created_at,
    };
}
/** 标准化 name：全小写，空格转连字符，保留中文 */
function normalizeName(name) {
    return name.trim().toLowerCase()
        .replace(/[\s_]+/g, "-")
        .replace(/[^a-z0-9\u4e00-\u9fff\-]/g, "")
        .replace(/-{2,}/g, "-")
        .replace(/^-|-$/g, "");
}
// ─── 节点 CRUD ───────────────────────────────────────────────
export function findByName(db, name) {
    const r = db.prepare("SELECT * FROM gm_nodes WHERE name = ?").get(normalizeName(name));
    return r ? toNode(r) : null;
}
export function findById(db, id) {
    const r = db.prepare("SELECT * FROM gm_nodes WHERE id = ?").get(id);
    return r ? toNode(r) : null;
}
export function allActiveNodes(db) {
    return db.prepare("SELECT * FROM gm_nodes WHERE status='active'").all().map(toNode);
}
export function allEdges(db) {
    return db.prepare("SELECT * FROM gm_edges").all().map(toEdge);
}
export function upsertNode(db, c, sessionId, sources = []) {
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
                .run(ex.id, ex.description, ex.content, JSON.stringify(ex.temporal), ex.validatedCount, JSON.stringify(previousSourceRefs), sessionId, Date.now());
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
    const node = findByName(db, name);
    saveNodeSources(db, node.id, sessionId, sources);
    return { node, isNew: true };
}
/** Link one graph node to durable message rows that actually exist. */
export function saveNodeSources(db, nodeId, sessionId, sources) {
    const insert = db.prepare(`
    INSERT OR IGNORE INTO gm_node_sources (node_id, session_id, message_id, turn_index)
    SELECT ?, ?, id, turn_index FROM gm_messages WHERE id=?
  `);
    for (const source of sources) {
        insert.run(nodeId, sessionId, source.messageId);
    }
}
/** Read exact provenance refs without loading or truncating message content. */
export function getNodeSources(db, nodeIds) {
    if (!nodeIds.length)
        return [];
    const placeholders = nodeIds.map(() => "?").join(",");
    return db.prepare(`
    SELECT node_id, session_id, message_id, turn_index
    FROM gm_node_sources
    WHERE node_id IN (${placeholders})
    ORDER BY node_id, turn_index, message_id
  `).all(...nodeIds).map(row => ({
        nodeId: String(row.node_id),
        sessionId: String(row.session_id),
        messageId: String(row.message_id),
        turnIndex: Number(row.turn_index),
    }));
}
/** 按 name 精确更新 description / content；找不到返回 null（调用方决定报错语义） */
export function updateNode(db, name, patch) {
    const ex = findByName(db, name);
    if (!ex)
        return null;
    const now = Date.now();
    const description = patch.description ?? ex.description;
    const content = patch.content ?? ex.content;
    db.prepare("UPDATE gm_nodes SET description=?, content=?, updated_at=? WHERE id=?")
        .run(description, content, now, ex.id);
    return { ...ex, description, content, updatedAt: now };
}
export function deprecate(db, nodeId, temporalState = "historical") {
    const node = findById(db, nodeId);
    if (!node)
        return;
    const temporal = { ...node.temporal, state: temporalState };
    db.prepare("UPDATE gm_nodes SET status='deprecated', temporal_json=?, updated_at=? WHERE id=?")
        .run(JSON.stringify(temporal), Date.now(), nodeId);
}
/** 批量更新 PageRank 分数 */
export function updatePageranks(db, scores) {
    const stmt = db.prepare("UPDATE gm_nodes SET pagerank=? WHERE id=?");
    db.exec("BEGIN");
    try {
        for (const [id, score] of scores) {
            stmt.run(score, id);
        }
        db.exec("COMMIT");
    }
    catch (e) {
        db.exec("ROLLBACK");
        throw e;
    }
}
/** 批量更新社区 ID */
export function updateCommunities(db, labels) {
    const stmt = db.prepare("UPDATE gm_nodes SET community_id=? WHERE id=?");
    db.exec("BEGIN");
    try {
        for (const [id, cid] of labels) {
            stmt.run(cid, id);
        }
        db.exec("COMMIT");
    }
    catch (e) {
        db.exec("ROLLBACK");
        throw e;
    }
}
// ─── 边 CRUD ─────────────────────────────────────────────────
export function upsertEdge(db, e) {
    const ex = db.prepare("SELECT id FROM gm_edges WHERE from_id=? AND to_id=? AND type=?")
        .get(e.fromId, e.toId, e.type);
    if (ex) {
        db.prepare("UPDATE gm_edges SET instruction=?, condition=?, session_id=? WHERE id=?")
            .run(e.instruction, e.condition ?? null, e.sessionId, ex.id);
        return;
    }
    db.prepare(`INSERT INTO gm_edges (id, from_id, to_id, type, instruction, condition, session_id, created_at)
    VALUES (?,?,?,?,?,?,?,?)`)
        .run(uid("e"), e.fromId, e.toId, e.type, e.instruction, e.condition ?? null, e.sessionId, Date.now());
}
export function edgesFrom(db, id) {
    return db.prepare("SELECT * FROM gm_edges WHERE from_id=?").all(id).map(toEdge);
}
export function edgesTo(db, id) {
    return db.prepare("SELECT * FROM gm_edges WHERE to_id=?").all(id).map(toEdge);
}
// ─── FTS5 搜索 ───────────────────────────────────────────────
// FTS support belongs to a concrete connection. A process-global boolean is
// incorrect when multiple host profiles use different SQLite builds or when
// tests/DSH fibers own independent databases.
const fts5Availability = new WeakMap();
function fts5Available(db) {
    const cached = fts5Availability.get(db);
    if (cached !== undefined)
        return cached;
    try {
        db.prepare("SELECT * FROM gm_nodes_fts LIMIT 0").all();
        fts5Availability.set(db, true);
        return true;
    }
    catch {
        fts5Availability.set(db, false);
        return false;
    }
}
export function searchNodes(db, query, limit = 6, withoutTurnMemory = false) {
    const terms = Array.from(new Set(query.trim().split(/\s+/).filter(Boolean)));
    if (!terms.length)
        return topNodes(db, limit);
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
      `).all(ftsQuery, limit);
            if (rows.length > 0)
                return rows.map(toNode);
        }
        catch { /* FTS 查询失败，降级 */ }
    }
    const where = terms.map(() => "(name LIKE ? OR description LIKE ? OR content LIKE ?)").join(" OR ");
    const likes = terms.flatMap(t => [`%${t}%`, `%${t}%`, `%${t}%`]);
    return db.prepare(`
    SELECT * FROM gm_nodes n WHERE status='active' AND (${where})
      ${withoutTurnMemory ? `AND NOT EXISTS (
        SELECT 1 FROM gm_node_sources node_source
        JOIN gm_turn_memory_sources memory_source
          ON memory_source.message_id=node_source.message_id
        WHERE node_source.node_id=n.id
      )` : ""}
    ORDER BY pagerank DESC, validated_count DESC, updated_at DESC LIMIT ?
  `).all(...likes, limit).map(toNode);
}
/** 热门节点：综合 pagerank + validatedCount 排序 */
export function topNodes(db, limit = 6) {
    return db.prepare(`
    SELECT * FROM gm_nodes WHERE status='active'
    ORDER BY pagerank DESC, validated_count DESC, updated_at DESC LIMIT ?
  `).all(limit).map(toNode);
}
// ─── 递归 CTE 图遍历 ────────────────────────────────────────
export function graphWalk(db, seedIds, maxDepth) {
    if (!seedIds.length)
        return { nodes: [], edges: [] };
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
  `).all(...seedIds, maxDepth);
    const nodeIds = walkRows.map((r) => r.node_id);
    if (!nodeIds.length)
        return { nodes: [], edges: [] };
    const np = nodeIds.map(() => "?").join(",");
    const nodes = db.prepare(`
    SELECT * FROM gm_nodes WHERE id IN (${np}) AND status='active'
  `).all(...nodeIds).map(toNode);
    const edges = db.prepare(`
    SELECT * FROM gm_edges WHERE from_id IN (${np}) AND to_id IN (${np})
  `).all(...nodeIds, ...nodeIds).map(toEdge);
    return { nodes, edges };
}
// ─── 按 session 查询 ────────────────────────────────────────
export function getBySession(db, sessionId) {
    return db.prepare(`
    SELECT DISTINCT n.* FROM gm_nodes n, json_each(n.source_sessions) j
    WHERE j.value = ? AND n.status = 'active'
  `).all(sessionId).map(toNode);
}
/**
 * Nodes supported by the current session's recent completed turns.
 * The turn window follows the host's visible-history policy; it is not a
 * second node-count cap and therefore keeps every concept extracted per turn.
 */
export function getRecentBySession(db, sessionId, currentTurn, turnCount) {
    const firstTurn = Math.max(0, currentTurn - turnCount);
    return db.prepare(`
    SELECT DISTINCT n.*
    FROM gm_nodes n
    JOIN gm_node_sources s ON s.node_id=n.id
    WHERE n.status='active' AND s.session_id=?
      AND s.turn_index>=? AND s.turn_index<?
    ORDER BY n.updated_at DESC
  `).all(sessionId, firstTurn, currentTurn).map(toNode);
}
// ─── 消息 CRUD ───────────────────────────────────────────────
export function saveMessage(db, sid, turn, role, content) {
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
export function saveMessageOnce(db, eventId, sid, turn, role, content, workspaceId) {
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
export function getNextUnextractedTurn(db, sid, completedTurn) {
    const now = Date.now();
    const next = db.prepare(`
    SELECT MIN(turn_index) AS turn_index
    FROM gm_messages
    WHERE session_id=? AND extracted=0 AND extraction_state='pending'
      AND turn_index<=?
      AND (extraction_next_retry_at IS NULL OR extraction_next_retry_at<=?)
  `).get(sid, completedTurn, now);
    if (next?.turn_index === null || next?.turn_index === undefined)
        return [];
    return db.prepare(`
    SELECT * FROM gm_messages
    WHERE session_id=? AND turn_index=? AND extracted=0 AND extraction_state='pending'
      AND (extraction_next_retry_at IS NULL OR extraction_next_retry_at<=?)
    ORDER BY rowid
  `).all(sid, Number(next.turn_index), now);
}
/**
 * Read one exact completed turn. Live DSH extraction uses this path so an
 * unrelated legacy backlog can never be pulled into a foreground session.
 * Historical retries deliberately use getNextUnextractedTurn instead.
 */
export function getUnextractedTurn(db, sid, turn) {
    if (!Number.isInteger(turn) || turn < 1)
        return [];
    const now = Date.now();
    return db.prepare(`
    SELECT * FROM gm_messages
    WHERE session_id=? AND turn_index=? AND extracted=0 AND extraction_state='pending'
      AND (extraction_next_retry_at IS NULL OR extraction_next_retry_at<=?)
    ORDER BY rowid
  `).all(sid, turn, now);
}
/** Persist the highest DSH/OpenClaw turn known to be complete. */
export function markExtractionTurnCompleted(db, sid, completedTurn) {
    if (!Number.isFinite(completedTurn))
        return;
    db.prepare(`
    INSERT INTO gm_extraction_sessions (session_id, completed_turn, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(session_id) DO UPDATE SET
      completed_turn=MAX(completed_turn, excluded.completed_turn),
      updated_at=excluded.updated_at
  `).run(sid, completedTurn, Date.now());
}
export function getExtractionCompletedTurn(db, sid) {
    const row = db.prepare(`
    SELECT completed_turn FROM gm_extraction_sessions WHERE session_id=?
  `).get(sid);
    return row?.completed_turn === undefined ? null : Number(row.completed_turn);
}
function messageIdPlaceholders(ids) {
    return ids.map(() => "?").join(",");
}
/** Mark only the source rows actually accepted by the extractor. */
export function markMessagesExtracted(db, ids) {
    if (!ids.length)
        return 0;
    const result = db.prepare(`
    UPDATE gm_messages
    SET extracted=1, extraction_state='succeeded', extraction_error=NULL,
        extraction_next_retry_at=NULL, extraction_updated_at=?
    WHERE id IN (${messageIdPlaceholders(ids)}) AND extraction_state='pending'
  `).run(Date.now(), ...ids);
    return Number(result.changes);
}
export function recordExtractionFailure(db, ids, error, nextRetryAt) {
    if (!ids.length)
        return 0;
    const result = db.prepare(`
    UPDATE gm_messages
    SET extraction_attempts=extraction_attempts+1, extraction_error=?,
        extraction_next_retry_at=?, extraction_updated_at=?
    WHERE id IN (${messageIdPlaceholders(ids)}) AND extraction_state='pending'
  `).run(error.slice(0, 2_000), nextRetryAt, Date.now(), ...ids);
    return Number(result.changes);
}
/** A poison message remains durable and explicitly unlearned until retried. */
export function quarantineMessages(db, ids, error) {
    if (!ids.length)
        return 0;
    const result = db.prepare(`
    UPDATE gm_messages
    SET extracted=0, extraction_state='quarantined', extraction_error=?,
        extraction_next_retry_at=NULL, extraction_updated_at=?
    WHERE id IN (${messageIdPlaceholders(ids)}) AND extraction_state='pending'
  `).run(error.slice(0, 2_000), Date.now(), ...ids);
    return Number(result.changes);
}
export function requeueQuarantined(db, sid) {
    const now = Date.now();
    const turns = (sid
        ? db.prepare(`
        SELECT DISTINCT session_id, turn_index FROM gm_messages
        WHERE extraction_state='quarantined' AND session_id=?
      `).all(sid)
        : db.prepare(`
        SELECT DISTINCT session_id, turn_index FROM gm_messages
        WHERE extraction_state='quarantined'
      `).all());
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
    for (const turn of turns)
        resetJob.run(now, turn.session_id, turn.turn_index);
    return Number(result.changes);
}
/** Manual retry: allow pending messages and jobs to be claimed immediately, without touching attempts. */
export function resumePendingExtractionJobs(db, sid) {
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
    }
    else {
        db.prepare(`
      UPDATE gm_messages
      SET extraction_next_retry_at=NULL, extraction_updated_at=?
      WHERE extraction_state='pending' AND extracted=0
    `).run(now);
    }
    return Number(jobResult.changes);
}
export function getExtractionStats(db) {
    const rows = db.prepare(`
    SELECT extraction_state AS state, COUNT(*) AS count
    FROM gm_messages GROUP BY extraction_state
  `).all();
    const result = { pending: 0, succeeded: 0, quarantined: 0 };
    for (const row of rows) {
        if (row.state in result)
            result[row.state] = Number(row.count);
    }
    return result;
}
export function getPendingSessionIds(db, limit = 100) {
    return db.prepare(`
    SELECT session_id, MIN(turn_index) AS first_turn
    FROM gm_messages
    WHERE extracted=0 AND extraction_state='pending'
      AND (extraction_next_retry_at IS NULL OR extraction_next_retry_at<=?)
    GROUP BY session_id ORDER BY first_turn, session_id LIMIT ?
  `).all(Date.now(), limit).map(row => row.session_id);
}
// ─── 每轮作用域快照 ──────────────────────────────────────────
/** Persist the first resolved attribution for a turn; later switch/reload never rewrites it. */
export function saveTurnScope(db, input) {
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
  `).run(input.sessionId, input.turnIndex, scopeLevel, workspaceId, projectId, taskId, String(input.scopeSource || "ledger").slice(0, 80), input.capturedAt ?? Date.now());
}
export function getTurnScope(db, sessionId, turnIndex) {
    const row = db.prepare(`
    SELECT session_id, turn_index, scope_level, workspace_id, project_id, task_id, scope_source, captured_at
    FROM gm_turn_scopes WHERE session_id=? AND turn_index=?
  `).get(sessionId, turnIndex);
    if (!row)
        return null;
    return {
        sessionId: String(row.session_id),
        turnIndex: Number(row.turn_index),
        scopeLevel: row.scope_level,
        workspaceId: row.workspace_id ?? null,
        projectId: row.project_id ?? null,
        taskId: row.task_id ?? null,
        scopeSource: String(row.scope_source ?? "ledger"),
        capturedAt: Number(row.captured_at),
    };
}
export function getLatestTurnScope(db, sessionId) {
    const row = db.prepare(`
    SELECT session_id, turn_index, scope_level, workspace_id, project_id, task_id, scope_source, captured_at
    FROM gm_turn_scopes WHERE session_id=? ORDER BY turn_index DESC LIMIT 1
  `).get(sessionId);
    if (!row)
        return null;
    return {
        sessionId: String(row.session_id),
        turnIndex: Number(row.turn_index),
        scopeLevel: row.scope_level,
        workspaceId: row.workspace_id ?? null,
        projectId: row.project_id ?? null,
        taskId: row.task_id ?? null,
        scopeSource: String(row.scope_source ?? "ledger"),
        capturedAt: Number(row.captured_at),
    };
}
/**
 * Persist a user's explicit project pin immediately at pre-step. Clearing is a
 * durable row too, so a later turn or window reload never revives an old pin.
 */
export function saveProjectPin(db, input) {
    const projectId = input.state === "pinned" && typeof input.projectId === "string" && input.projectId.trim()
        ? input.projectId.trim()
        : null;
    if (input.state === "pinned" && !projectId)
        return;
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
  `).run(input.sessionId, input.state, projectId, input.scopeSource, input.turnIndex ?? null, input.capturedAt ?? Date.now());
}
/**
 * 项目绑定只由用户在消息开头显式给出的 `[[project:...]]` 决定。
 * 任务标记、cwd 推断和普通轮次不会改写或恢复已清除的绑定。
 */
export function getLatestProjectPin(db, sessionId) {
    const row = db.prepare(`
    SELECT state, project_id, scope_source, turn_index
    FROM gm_session_project_pins
    WHERE session_id=?
    LIMIT 1
  `).get(sessionId);
    if (!row)
        return null;
    if (row.state === "cleared") {
        return {
            state: "cleared",
            turnIndex: Number(row.turn_index ?? 0),
            scopeSource: String(row.scope_source),
        };
    }
    const projectId = typeof row.project_id === "string" ? row.project_id.trim() : "";
    if (!projectId)
        return null;
    return {
        state: "pinned",
        projectId,
        turnIndex: Number(row.turn_index ?? 0),
        scopeSource: String(row.scope_source),
    };
}
// ─── 持久化抽取作业 ──────────────────────────────────────────
export function ensureExtractionJob(db, sessionId, turnIndex, now = Date.now()) {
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
export function claimExtractionJob(db, sessionId, turnIndex, owner, leaseMs = 300_000, now = Date.now()) {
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
    `).get(sessionId, turnIndex);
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
    }
    catch (error) {
        try {
            db.exec("ROLLBACK");
        }
        catch { /* no active transaction */ }
        throw error;
    }
}
export function completeExtractionJob(db, sessionId, turnIndex, now = Date.now(), owner) {
    const ownerClause = owner === undefined ? "" : " AND state='running' AND lease_owner=?";
    const statement = db.prepare(`
    UPDATE gm_extraction_jobs
    SET state='succeeded', lease_owner=NULL, lease_until=NULL, next_attempt_at=NULL,
        last_error=NULL, updated_at=?
    WHERE session_id=? AND turn_index=?${ownerClause}
  `);
    const params = [now, sessionId, turnIndex];
    if (owner !== undefined)
        params.push(owner);
    return Number(statement.run(...params).changes) > 0;
}
export function failExtractionJob(db, sessionId, turnIndex, error, nextAttemptAt, now = Date.now(), owner) {
    const ownerClause = owner === undefined ? "" : " AND state='running' AND lease_owner=?";
    const statement = db.prepare(`
    UPDATE gm_extraction_jobs
    SET state='pending', lease_owner=NULL, lease_until=NULL, next_attempt_at=?,
        last_error=?, updated_at=?
    WHERE session_id=? AND turn_index=?${ownerClause}
  `);
    const params = [nextAttemptAt, error.slice(0, 2_000), now, sessionId, turnIndex];
    if (owner !== undefined)
        params.push(owner);
    return Number(statement.run(...params).changes) > 0;
}
/** Terminal state after retry exhaustion or an operator-confirmed stop. */
export function quarantineExtractionJob(db, sessionId, turnIndex, error, owner, now = Date.now()) {
    const ownerClause = owner === undefined ? "" : " AND state='running' AND lease_owner=?";
    const statement = db.prepare(`
    UPDATE gm_extraction_jobs
    SET state='quarantined', lease_owner=NULL, lease_until=NULL, next_attempt_at=NULL,
        last_error=?, updated_at=?
    WHERE session_id=? AND turn_index=?${ownerClause}
  `);
    const params = [error.slice(0, 2_000), now, sessionId, turnIndex];
    if (owner !== undefined)
        params.push(owner);
    return Number(statement.run(...params).changes) > 0;
}
export function releaseExtractionJob(db, sessionId, turnIndex, owner, nextAttemptAt = null, now = Date.now()) {
    db.prepare(`
    UPDATE gm_extraction_jobs
    SET state='pending', lease_owner=NULL, lease_until=NULL, next_attempt_at=?, updated_at=?
    WHERE session_id=? AND turn_index=? AND state='running' AND lease_owner=?
  `).run(nextAttemptAt, now, sessionId, turnIndex, owner);
}
export function getExtractionJob(db, sessionId, turnIndex) {
    return db.prepare(`
    SELECT * FROM gm_extraction_jobs WHERE session_id=? AND turn_index=?
  `).get(sessionId, turnIndex) ?? null;
}
export function getPendingScopedExtractionTurns(db, limit = 100, now = Date.now()) {
    return db.prepare(`
    SELECT j.session_id, j.turn_index
    FROM gm_extraction_jobs j
    JOIN gm_turn_scopes s
      ON s.session_id=j.session_id AND s.turn_index=j.turn_index
    WHERE j.state='pending'
      AND (j.next_attempt_at IS NULL OR j.next_attempt_at <= ?)
    ORDER BY j.updated_at, j.session_id, j.turn_index
    LIMIT ?
  `).all(now, limit).map(row => ({
        sessionId: String(row.session_id),
        turnIndex: Number(row.turn_index),
    }));
}
// ─── 记忆纠错、过期和验证 ────────────────────────────────────
export function getTurnMemoryById(db, id) {
    const row = db.prepare("SELECT * FROM gm_turn_memories WHERE id=?").get(id);
    return row ? toTurnMemory(db, row) : null;
}
export function archiveTurnMemory(db, id, reason) {
    const result = db.prepare(`
    UPDATE gm_turn_memories
    SET memory_status='archived', correction_reason=COALESCE(?, correction_reason), updated_at=?
    WHERE id=?
  `).run(reason?.slice(0, 500) ?? null, Date.now(), id);
    return Number(result.changes) > 0;
}
export function supersedeTurnMemory(db, oldId, newId, reason) {
    if (!oldId || !newId || oldId === newId)
        return false;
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
    }
    catch (error) {
        try {
            db.exec("ROLLBACK");
        }
        catch { /* no active transaction */ }
        throw error;
    }
}
export function setTurnMemoryValidity(db, id, validUntil, reason) {
    const result = db.prepare(`
    UPDATE gm_turn_memories
    SET valid_until=?, correction_reason=COALESCE(?, correction_reason), updated_at=?
    WHERE id=?
  `).run(validUntil, reason?.slice(0, 500) ?? null, Date.now(), id);
    return Number(result.changes) > 0;
}
export function verifyTurnMemory(db, id, confidence) {
    const result = db.prepare(`
    UPDATE gm_turn_memories
    SET last_verified_at=?, confidence=COALESCE(?, confidence), updated_at=?
    WHERE id=?
  `).run(Date.now(), confidence ?? null, Date.now(), id);
    return Number(result.changes) > 0;
}
/** Read exact durable message evidence for one node, in source order. */
export function getNodeSourceMessages(db, nodeId, excludedMessageIds = new Set()) {
    const rows = db.prepare(`
    SELECT s.message_id, s.session_id, s.turn_index, m.role, m.content, m.created_at
    FROM gm_node_sources s
    JOIN gm_messages m ON m.id=s.message_id
    WHERE s.node_id=?
    ORDER BY s.turn_index, m.created_at
  `).all(nodeId);
    const results = [];
    for (const row of rows) {
        if (excludedMessageIds.has(String(row.message_id)))
            continue;
        let text = "";
        try {
            text = extractStoredText(JSON.parse(row.content));
        }
        catch {
            text = String(row.content);
        }
        if (!text.trim())
            continue;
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
export function extractStoredText(value) {
    if (typeof value === "string")
        return value;
    if (Array.isArray(value))
        return value.map(extractStoredText).filter(Boolean).join("\n");
    if (!value || typeof value !== "object")
        return "";
    const record = value;
    if (record.type === "text" && typeof record.text === "string") {
        return record.text;
    }
    // Typed non-text blocks are reasoning/tool protocol data, not user-visible
    // evidence. Do not recurse into their payloads.
    if (typeof record.type === "string")
        return "";
    if (record.content !== undefined)
        return extractStoredText(record.content);
    if (record.message !== undefined)
        return extractStoredText(record.message);
    return "";
}
// ─── 分层轮次记忆 ──────────────────────────────────────────
function toTurnMemory(db, row) {
    const sources = db.prepare(`
    SELECT message_id, turn_index
    FROM gm_turn_memory_sources
    WHERE memory_id=?
    ORDER BY source_order
  `).all(row.id).map(source => ({
        messageId: String(source.message_id),
        turnIndex: Number(source.turn_index),
    }));
    return {
        id: String(row.id),
        sessionId: String(row.session_id),
        summary: String(row.summary),
        outcome: row.outcome,
        sources,
        createdAt: Number(row.created_at),
        updatedAt: Number(row.updated_at),
        scopeLevel: (row.scope_level ?? "unclassified"),
        workspaceId: row.workspace_id ?? null,
        projectId: row.project_id ?? null,
        taskId: row.task_id ?? null,
        memoryStatus: (row.memory_status ?? "active"),
        supersedesId: row.supersedes_id ?? null,
        supersededBy: row.superseded_by ?? null,
        confidence: row.confidence === null || row.confidence === undefined ? 1 : Number(row.confidence),
        validUntil: row.valid_until === null || row.valid_until === undefined ? null : Number(row.valid_until),
        lastVerifiedAt: row.last_verified_at === null || row.last_verified_at === undefined ? null : Number(row.last_verified_at),
        correctionReason: row.correction_reason ?? null,
    };
}
/** 工作区路径归一化：反斜杠转正斜杠、去掉末尾斜杠、盘符大写。 */
export function normalizeWorkspaceId(value) {
    if (typeof value !== "string")
        return null;
    const normalized = value.trim().replace(/\\/g, "/").replace(/\/+$/g, "");
    if (!normalized)
        return null;
    return normalized.replace(/^([a-z]):/, (_match, drive) => `${drive.toUpperCase()}:`);
}
/** 路径比较键：仅比较时做大小写折叠，不改变数据库保存的规范路径。 */
export function workspacePathKey(value) {
    const normalized = normalizeWorkspaceId(value);
    return normalized ? normalized.toLowerCase() : null;
}
/** 目录边界安全的包含判断：GTA5 不会错误匹配 GTA50。 */
export function isSameOrChildWorkspacePath(child, parent) {
    const childKey = workspacePathKey(child);
    const parentKey = workspacePathKey(parent);
    if (!childKey || !parentKey)
        return false;
    return childKey === parentKey || childKey.startsWith(`${parentKey}/`);
}
/** SQL 中按 Windows 路径规则比较 workspace_id：统一斜杠、去尾斜杠、忽略大小写。 */
function workspaceSqlPath(alias) {
    return `RTRIM(REPLACE(COALESCE(${alias}.workspace_id, ''), char(92), '/'), '/') COLLATE NOCASE`;
}
/** SQL 中比较稳定的项目标识（路径型 project_id 同样忽略大小写）。 */
function projectSqlId(alias) {
    return `COALESCE(${alias}.project_id, '') COLLATE NOCASE`;
}
/**
 * 作用域前置过滤 SQL：先判断 workspace/project/task 和记忆状态，再允许后续相关性评分。
 * global 必须显式标记；unclassified 仅在 includeHistory 且工作区匹配时放开。
 */
function recallScopeSql(scope, alias, params) {
    const ws = normalizeWorkspaceId(scope?.workspaceId);
    const projectId = typeof scope?.projectId === "string" && scope.projectId.trim()
        ? scope.projectId.trim()
        : null;
    const taskId = typeof scope?.taskId === "string" && scope.taskId.trim()
        ? scope.taskId.trim()
        : null;
    const branches = [`${alias}.scope_level='global'`];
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
            }
            else {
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
function turnMemoryId(sessionId, sources) {
    const sourceKey = sources.map(source => source.messageId).sort().join("\0");
    const digest = createHash("sha256").update(`${sessionId}\0${sourceKey}`).digest("hex");
    return `tm-${digest.slice(0, 32)}`;
}
function normalizedNavigationTerm(text) {
    return text.trim().replace(/\s+/g, " ").toLocaleLowerCase();
}
function navigationTermId(normalized) {
    return `nt-${createHash("sha256").update(normalized).digest("hex").slice(0, 32)}`;
}
function navigationTripleId(memoryId, subjectId, predicate, objectId) {
    const key = `${memoryId}\0${subjectId}\0${predicate.trim()}\0${objectId}`;
    return `tr-${createHash("sha256").update(key).digest("hex").slice(0, 32)}`;
}
/** Store one compact index while retaining exact message provenance. */
export function upsertTurnMemory(db, input) {
    if (!input.sources.length)
        throw new Error("turn memory requires at least one durable source message");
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
    let scopeLevel;
    if (input.scopeLevel === undefined || input.scopeLevel === null) {
        if (taskId && !workspaceId)
            throw new TypeError("task scope requires a valid workspaceId");
        if (projectId && !workspaceId)
            throw new TypeError("project scope requires a valid workspaceId");
        scopeLevel = taskId && workspaceId ? "task" : projectId && workspaceId ? "project" : "unclassified";
    }
    else {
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
  `).run(id, input.sessionId, input.summary, input.outcome, now, now, scopeLevel, workspaceId, projectId, taskId, now);
    const link = db.prepare(`
    INSERT OR IGNORE INTO gm_turn_memory_sources (memory_id, message_id, turn_index, source_order)
    SELECT ?, id, turn_index, ? FROM gm_messages WHERE id=?
  `);
    input.sources.forEach((source, index) => link.run(id, index, source.messageId));
    const row = db.prepare("SELECT * FROM gm_turn_memories WHERE id=?").get(id);
    return toTurnMemory(db, row);
}
export function getTurnMemoriesByIds(db, ids, scope) {
    const memories = [];
    const params = [];
    const scopeCondition = recallScopeSql(scope, "tm", params);
    const statement = db.prepare(`
    SELECT tm.* FROM gm_turn_memories tm
    WHERE tm.id=? AND ${scopeCondition}
  `);
    for (const id of ids) {
        const row = statement.get(id, ...params);
        if (row)
            memories.push(toTurnMemory(db, row));
    }
    return memories;
}
/**
 * 显式项目/任务作用域下，经核实的项目摘要（session_id 以 project-summary: 标识）
 * 不依赖查询关键词匹配，始终作为同一项目的背景恢复；不会访问其他项目或 unclassified。
 */
export function getVerifiedProjectSummaryMemories(db, scope, limit = 1) {
    const workspaceId = normalizeWorkspaceId(scope?.workspaceId);
    const projectId = typeof scope?.projectId === "string" ? scope.projectId.trim() : "";
    if (!workspaceId || !projectId)
        return [];
    const params = [];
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
  `).all(...params, Math.max(1, Math.floor(limit)));
    return rows.map(row => toTurnMemory(db, row));
}
/**
 * Recent summaries are reference-resolution context, not extraction evidence.
 * `beforeTurn` prevents the current Q/A pair from feeding itself on retries.
 */
export function getRecentTurnMemoriesBySession(db, sessionId, beforeTurn, limit) {
    if (!Number.isFinite(beforeTurn) || limit <= 0)
        return [];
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
  `).all(sessionId, beforeTurn, limit);
    return rows.map(row => toTurnMemory(db, row)).reverse();
}
function upsertNavigationTerm(db, text) {
    const display = text.trim().replace(/\s+/g, " ");
    const normalized = normalizedNavigationTerm(display);
    if (!normalized)
        throw new TypeError("navigation term must not be empty");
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
export function replaceNavigationTriples(db, memory, triples) {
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
            if (!predicate)
                throw new TypeError("navigation predicate must not be empty");
            insert.run(navigationTripleId(memory.id, subjectId, predicate, objectId), memory.id, memory.sessionId, subjectId, predicate, objectId, Date.now());
        }
        db.exec("COMMIT");
    }
    catch (error) {
        db.exec("ROLLBACK");
        throw error;
    }
}
/** Return navigation in the same memory-relevance order supplied by recall. */
export function getNavigationTriplesForMemories(db, memoryIds, termScores) {
    if (!memoryIds.length)
        return [];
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
        const triples = query.all(memoryId).map(row => ({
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
        }));
        if (!termScores?.size || triples.length < 2)
            return triples;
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
export function findNavigationSeedTermIds(db, query, memoryIds = [], scope) {
    const normalizedQuery = normalizedNavigationTerm(query);
    const seeds = [];
    const seen = new Set();
    const append = (id) => {
        if (!id || seen.has(id))
            return;
        seen.add(id);
        seeds.push(id);
    };
    // 导航词表的历史 workspace_id 为空不代表全局可访问；候选词必须来自
    // 当前作用域可访问记忆的 triple，后续召回还要再次关联 gm_turn_memories。
    const allowedIds = scopedMemoryIds(db, scope);
    if (!allowedIds.size)
        return [];
    const scopedTermIds = new Set();
    const tripleStatement = db.prepare(`
    SELECT subject_id, object_id FROM gm_navigation_triples WHERE memory_id=?
  `);
    for (const memoryId of allowedIds) {
        for (const row of tripleStatement.all(memoryId)) {
            scopedTermIds.add(String(row.subject_id));
            scopedTermIds.add(String(row.object_id));
        }
    }
    if (!scopedTermIds.size)
        return [];
    if (normalizedQuery && normalizedQuery.length >= 2 && isDistinctiveTerm(normalizedQuery)) {
        const rows = db.prepare("SELECT id, normalized FROM gm_navigation_terms ORDER BY updated_at DESC, id").all();
        const literalMatches = rows.filter(row => {
            if (!scopedTermIds.has(String(row.id)))
                return false;
            if (!isDistinctiveNavigationTerm(row.normalized))
                return false;
            if (normalizedQuery === row.normalized)
                return true;
            // 英文/技术词按词边界匹配，避免 "com" 在 "computer" 中误命中；
            // 中文按包含匹配，但也必须通过泛词表与长度过滤。
            if (/^[a-z0-9._-]+$/.test(row.normalized)) {
                const escaped = row.normalized.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
                return new RegExp(`(^|[^a-z0-9_])${escaped}([^a-z0-9_]|$)`, "i").test(normalizedQuery);
            }
            return normalizedQuery.includes(row.normalized);
        }).filter(row => {
            // 防止单字符和纯数字词通过（即使遗留 DB 中存在）。
            if (row.normalized.length < 2)
                return false;
            if (!/[a-zA-Z\u4e00-\u9fff]/.test(row.normalized))
                return false;
            return true;
        });
        // Prefer the most specific stored phrase. If both "ReleaseOrchestrator"
        // and "ReleaseOrchestrator addService" match, the shorter hub must not
        // expand unrelated memories. Independent terms remain separate seeds.
        for (const row of literalMatches) {
            const isContainedByMoreSpecificMatch = literalMatches.some(other => other.id !== row.id
                && other.normalized.length > row.normalized.length
                && other.normalized.includes(row.normalized));
            if (!isContainedByMoreSpecificMatch)
                append(String(row.id));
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
            if (!allowedIds.has(memoryId))
                continue;
            for (const row of statement.all(memoryId)) {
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
export function navigationCandidateTermIds(db, seedIds, scope) {
    if (!seedIds.length)
        return [];
    // 只允许当前作用域记忆引用过的词进入候选；空 workspace 词条不能绕过隔离。
    const allowedIds = scopedMemoryIds(db, scope);
    if (!allowedIds.size)
        return [];
    const scopedTermIds = new Set();
    const tripleStatement = db.prepare(`
    SELECT subject_id, object_id FROM gm_navigation_triples WHERE memory_id=?
  `);
    for (const memoryId of allowedIds) {
        for (const row of tripleStatement.all(memoryId)) {
            scopedTermIds.add(String(row.subject_id));
            scopedTermIds.add(String(row.object_id));
        }
    }
    const allowedSeeds = seedIds.filter(id => scopedTermIds.has(String(id)));
    if (!allowedSeeds.length)
        return [];
    const communityStatement = db.prepare("SELECT community_id FROM gm_navigation_terms WHERE id=?");
    const communities = new Set();
    for (const seedId of allowedSeeds) {
        const row = communityStatement.get(seedId);
        if (row?.community_id)
            communities.add(String(row.community_id));
    }
    if (!communities.size) {
        // 旧实现返回全库所有词条；现在只返回作用域内的种子与作用域词条。
        return allowedSeeds;
    }
    const candidates = new Set(allowedSeeds);
    const statement = db.prepare("SELECT id FROM gm_navigation_terms WHERE community_id=? ORDER BY id");
    for (const community of communities) {
        for (const row of statement.all(community)) {
            const id = String(row.id);
            if (scopedTermIds.has(id))
                candidates.add(id);
        }
    }
    return Array.from(candidates);
}
/** Map query-local graph relevance back to the exact dialogue evidence. */
export function navigationMemoryScores(db, termScores, scope) {
    const scores = new Map();
    if (!termScores.size)
        return scores;
    const allowedIds = scopedMemoryIds(db, scope);
    if (!allowedIds.size)
        return scores;
    const rows = db.prepare(`
    SELECT memory_id, subject_id, object_id
    FROM gm_navigation_triples
    ORDER BY created_at, id
  `).all();
    for (const row of rows) {
        const memoryId = String(row.memory_id);
        if (!allowedIds.has(memoryId))
            continue;
        // Max endpoint relevance prevents a verbose turn with many triples from
        // outranking a concise turn solely because it emitted more graph edges.
        const score = Math.max(termScores.get(String(row.subject_id)) ?? 0, termScores.get(String(row.object_id)) ?? 0);
        if (score > (scores.get(memoryId) ?? 0))
            scores.set(memoryId, score);
    }
    return scores;
}
export function rankTurnMemoryIdsByNavigation(db, termScores, scope) {
    const scores = navigationMemoryScores(db, termScores, scope);
    return Array.from(scores)
        .filter(([, score]) => score > 0)
        .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
        .map(([memoryId]) => memoryId);
}
export function updateNavigationCommunities(db, labels) {
    const statement = db.prepare("UPDATE gm_navigation_terms SET community_id=? WHERE id=?");
    db.exec("BEGIN");
    try {
        for (const [id, communityId] of labels)
            statement.run(communityId, id);
        db.exec("COMMIT");
    }
    catch (error) {
        db.exec("ROLLBACK");
        throw error;
    }
}
export function hasTurnMemories(db) {
    return Number(db.prepare("SELECT COUNT(*) AS count FROM gm_turn_memories").get()?.count ?? 0) > 0;
}
/** 供 recaller 使用：判断给定作用域内是否存在未分类历史记忆（仅显式历史查询）。 */
export function hasScopedHistoryMemories(db, scope) {
    if (!scope?.includeHistory)
        return false;
    const ws = normalizeWorkspaceId(scope.workspaceId);
    if (!ws)
        return false;
    const row = db.prepare(`
    SELECT COUNT(*) AS count FROM gm_turn_memories tm
    WHERE tm.scope_level='unclassified'
      AND ${workspaceSqlPath("tm")} = ? COLLATE NOCASE
      AND tm.memory_status='active' AND tm.superseded_by IS NULL
      AND (tm.valid_until IS NULL OR tm.valid_until > CAST(strftime('%s','now') AS INTEGER) * 1000)
  `).get(ws);
    return Number(row?.count ?? 0) > 0;
}
/**
 * 泛词与低区分度词过滤表（小写）：单字、无意义数字、中文常见泛词、英文停用词。
 * 只作为召回过滤，不删除数据库中任何词条。
 */
const GENERIC_CJK_TERMS = new Set([
    "文件", "问题", "安装", "日志", "配置", "处理", "修改", "项目", "任务", "记忆", "数据", "系统",
    "测试", "结果", "方法", "方案", "检查", "需要", "可以", "使用", "一下", "这个", "那个", "我们",
    "你们", "他们", "现在", "已经", "然后", "因为", "所以", "如何", "怎么", "什么", "为什么",
    "是否", "没有", "不是", "进行", "出现", "失败", "成功", "查看", "确认", "报告", "记录", "操作",
    "内容", "信息", "方式", "部分", "时间", "用户", "助手", "工具", "插件", "源码", "情况", "原因",
    "东西", "地方", "时候", "继续", "开始", "目前", "当前", "之后", "之前", "以后", "以前", "这些",
    "那些", "这样", "那样", "里面", "外面", "上面", "下面", "方式", "可能", "应该", "必须", "不要",
    "不能", "无法", "工作", "工作区", "资源", "版本", "更新", "删除", "创建", "保存", "读取",
    "写入", "返回", "设置", "显示", "打开", "关闭", "运行", "执行", "分析", "整理", "核对", "校验",
    "验证", "通过", "没有", "如果", "那么", "但是", "而且", "还是", "或者", "以及", "对于", "关于",
]);
const GENERIC_ASCII_TERMS = new Set([
    "the", "and", "for", "with", "that", "this", "from", "are", "was", "were", "will", "would",
    "can", "could", "should", "have", "has", "had", "not", "but", "all", "any", "you", "your",
    "our", "out", "about", "after", "before", "into", "over", "under", "more", "most", "some",
    "than", "then", "there", "they", "them", "what", "when", "where", "which", "while", "who",
    "why", "how", "use", "used", "using", "file", "files", "install", "problem", "log", "config",
    "fix", "change", "project", "task", "memory", "data", "system", "test", "result", "method",
    "report", "check", "need", "error", "failed", "success", "update", "delete", "create",
    "read", "write", "run", "add", "remove", "get", "set", "now", "new", "old", "true", "false",
    "none", "null", "undefined", "console", "error", "info", "warn", "debug", "yes", "no",
]);
/** 归一化中文/英文文本用于关键词匹配。 */
function semanticLower(text) {
    return text.toLowerCase().replace(/\s+/g, " ").trim();
}
/** 判断单个归一化词是否有足够区分度。 */
export function isDistinctiveTerm(normalized) {
    const term = normalized.trim();
    if (!term)
        return false;
    // 单字符、纯数字、纯标点、长度 1 的英文/中文全部过滤。
    if (term.length < 2)
        return false;
    if (/^[\d\s.,%+\-_/\\:：]+$/.test(term))
        return false;
    if (/^[a-z0-9]$/i.test(term))
        return false;
    const lower = term.toLowerCase();
    if (GENERIC_CJK_TERMS.has(lower) || GENERIC_ASCII_TERMS.has(lower))
        return false;
    // 纯中文常见单字（如 无、零）已经由长度过滤；两个以上标点无语义。
    if (!/[\p{L}\p{N}]/u.test(term))
        return false;
    return true;
}
/**
 * 从查询中抽取用于词法匹配的关键词。
 * 英文/数字技术词保留（如 KernelSU、TASKS.json、v17、F9）；中文按常用词与二元片段打分。
 */
export function extractRecallKeywords(query) {
    const lower = semanticLower(query);
    const map = new Map();
    // 英文、技术名、带数字的型号；过滤停用词和纯数字。
    for (const match of lower.matchAll(/[a-z][a-z0-9._-]{1,}|[a-z]+\d+[a-z0-9._-]*|\b\d+[a-z][a-z0-9._-]*/g)) {
        const raw = match[0].replace(/^[._-]+|[._-]+$/g, "");
        if (raw.length < 2 || !isDistinctiveTerm(raw))
            continue;
        if (/^\d+$/.test(raw))
            continue;
        map.set(raw, Math.max(map.get(raw) ?? 0, raw.length >= 4 ? 2.2 : 1.5));
    }
    // 中文连续片段：先按标点和停用泛词切分，再取 2–6 字子串和整体片段片段打分。
    const cjkRuns = lower.match(/[\u4e00-\u9fff]{2,}/g) ?? [];
    const FUNCTION_CHARS = /[的了呢吗吧啊呀嘛哦哈是在和与及或而但把被给对向从于之其]/g;
    for (const run of cjkRuns) {
        const cleanedRun = run.replace(FUNCTION_CHARS, " ");
        const pieces = cleanedRun.split(/[\s，。！？、；：,.!?;:（）()【】\[\]「」『』"']+/).filter(Boolean);
        for (const piece of pieces) {
            if (piece.length < 2)
                continue;
            if (isDistinctiveTerm(piece)) {
                map.set(piece, Math.max(map.get(piece) ?? 0, piece.length >= 4 ? 2.0 : 1.2));
            }
            // 二元片段用于避免整句无法匹配摘要中的局部关键词；泛词片段被过滤。
            for (let i = 0; i < piece.length - 1; i += 1) {
                const bi = piece.slice(i, i + 2);
                if (!isDistinctiveTerm(bi))
                    continue;
                if (GENERIC_CJK_TERMS.has(bi))
                    continue;
                map.set(bi, Math.max(map.get(bi) ?? 0, 1.0));
            }
        }
    }
    return Array.from(map.entries())
        .sort((a, b) => b[1] - a[1] || b[0].length - a[0].length || a[0].localeCompare(b[0]))
        .slice(0, 16)
        .map(([term, weight]) => ({ term, weight }));
}
function termMatches(textLower, term) {
    if (!term)
        return false;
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
export function searchTurnMemories(db, query, limit, scope) {
    const phrase = query.trim().replace(/\s+/g, " ");
    if (!phrase)
        return [];
    const params = [];
    const scopeSql = recallScopeSql(scope, "tm", params);
    const rows = db.prepare(`
    SELECT tm.* FROM gm_turn_memories tm
    WHERE ${scopeSql}
  `).all(...params);
    if (!rows.length)
        return [];
    const keywords = extractRecallKeywords(phrase);
    const hasStrongIdentifier = keywords.some(keyword => keyword.weight >= 2.2);
    const lowerPhrase = semanticLower(phrase);
    const now = Date.now();
    const scored = [];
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
                if (keyword.weight >= 2.2)
                    matchedStrongIdentifier = true;
            }
        }
        // 完整短语匹配是强相关，但只有短语本身有区分度才生效。
        const exact = lowerPhrase.length >= 2 && isDistinctiveTerm(lowerPhrase) && summaryLower.includes(lowerPhrase);
        if (!matched)
            continue;
        const coverage = totalWeight > 0 ? matchedWeight / totalWeight : 0;
        // 查询里存在型号、文件名、路径或测试编号等强标识时，摘要必须命中至少
        // 一个这样的标识；不能让“是什么、只输出、该编号”等通用指令词把真正
        // 包含标识的记忆挤出召回。
        if (hasStrongIdentifier && !matchedStrongIdentifier)
            continue;
        // 低相关性拒绝：查询关键词加权覆盖度过低（例如只命中一个泛化动词）不召回。
        // 强标识命中时允许其余通用词不覆盖，避免被附加说明稀释。
        if (matchedWeight < 1.0 || (!matchedStrongIdentifier && coverage < 0.4))
            continue;
        // 新近度仅作为微小打破平局因素，置信度默认值不用于加权。
        const ageDays = Math.max(0, (now - Number(row.updated_at ?? 0)) / 86_400_000);
        const recency = ageDays < 14 ? 0.03 : 0;
        const score = (exact ? 3 : 0) + matchedWeight + coverage * 2 + recency;
        scored.push({ row, score, coverage });
    }
    scored.sort((a, b) => b.score - a.score || Number(b.row.updated_at) - Number(a.row.updated_at) || String(a.row.id).localeCompare(String(b.row.id)));
    return scored.slice(0, Math.max(1, limit)).map(item => toTurnMemory(db, item.row));
}
export function isDistinctiveNavigationTerm(normalized) {
    return isDistinctiveTerm(normalized);
}
/** 返回作用域内可访问的记忆 ID 列表（用于导航图局部计算）。 */
export function getScopedMemoryIds(db, scope) {
    const params = [];
    const scopeSql = recallScopeSql(scope, "tm", params);
    const rows = db.prepare(`SELECT tm.id FROM gm_turn_memories tm WHERE ${scopeSql}`).all(...params);
    return rows.map(row => String(row.id));
}
/** 在指定作用域内读取可访问的记忆 ID 集合（用于导航图候选限制）。 */
function scopedMemoryIds(db, scope) {
    return new Set(getScopedMemoryIds(db, scope));
}
export function saveTurnVector(db, memoryId, content, vec) {
    const hash = createHash("md5").update(content).digest("hex");
    db.prepare(`
    INSERT INTO gm_turn_vectors (memory_id, content_hash, embedding)
    VALUES (?, ?, ?)
    ON CONFLICT(memory_id) DO UPDATE SET
      content_hash=excluded.content_hash,
      embedding=excluded.embedding
  `).run(memoryId, hash, embeddingBlob(vec));
}
export function getTurnVectorHash(db, memoryId) {
    return db.prepare("SELECT content_hash FROM gm_turn_vectors WHERE memory_id=?").get(memoryId)
        ?.content_hash ?? null;
}
export function turnMemoryVectorSearchWithScore(db, queryVec, limit, minScore, scope) {
    const params = [];
    const scopeSql = recallScopeSql(scope, "m", params);
    const rows = db.prepare(`
    SELECT v.embedding, m.*
    FROM gm_turn_vectors v
    JOIN gm_turn_memories m ON m.id=v.memory_id
    WHERE ${scopeSql}
  `).all(...params);
    if (!rows.length)
        return [];
    const query = new Float32Array(queryVec);
    const queryNorm = vectorNorm(query);
    if (queryNorm === 0)
        return [];
    return rows.map(row => ({
        memory: toTurnMemory(db, row),
        score: cosineSimilarity(query, queryNorm, row.embedding),
    })).filter(result => result.score >= minScore)
        .sort((left, right) => right.score - left.score)
        .slice(0, limit);
}
/** Resolve graph navigation nodes whose evidence belongs to matched turns. */
export function nodesForTurnMemories(db, memoryIds, limit) {
    const results = [];
    const seen = new Set();
    const statement = db.prepare(`
    SELECT DISTINCT n.*
    FROM gm_turn_memory_sources memory_source
    JOIN gm_node_sources node_source ON node_source.message_id=memory_source.message_id
    JOIN gm_nodes n ON n.id=node_source.node_id
    WHERE memory_source.memory_id=? AND n.status='active'
    ORDER BY n.updated_at DESC
  `);
    for (const memoryId of memoryIds) {
        for (const row of statement.all(memoryId)) {
            if (seen.has(row.id))
                continue;
            seen.add(row.id);
            results.push(toNode(row));
            if (results.length >= limit)
                return results;
        }
    }
    return results;
}
/** Read exact Q/A evidence for matched compact memories. */
export function getTurnMemorySourceMessages(db, memoryId, excludedMessageIds = new Set()) {
    const rows = db.prepare(`
    SELECT m.id, tm.session_id, source.turn_index, m.role, m.content, m.created_at
    FROM gm_turn_memory_sources source
    JOIN gm_turn_memories tm ON tm.id=source.memory_id
    JOIN gm_messages m ON m.id=source.message_id
    WHERE source.memory_id=?
    ORDER BY source.source_order
  `).all(memoryId);
    return rows.flatMap(row => {
        if (excludedMessageIds.has(String(row.id)))
            return [];
        let text = "";
        try {
            text = extractStoredText(JSON.parse(row.content));
        }
        catch {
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
export function getStats(db) {
    const totalNodes = db.prepare("SELECT COUNT(*) as c FROM gm_nodes WHERE status='active'").get().c;
    const byType = {};
    for (const r of db.prepare("SELECT type, COUNT(*) as c FROM gm_nodes WHERE status='active' GROUP BY type").all()) {
        byType[r.type] = r.c;
    }
    const totalEdges = db.prepare("SELECT COUNT(*) as c FROM gm_edges").get().c;
    const byEdgeType = {};
    for (const r of db.prepare("SELECT type, COUNT(*) as c FROM gm_edges GROUP BY type").all()) {
        byEdgeType[r.type] = r.c;
    }
    const communities = db.prepare("SELECT COUNT(DISTINCT community_id) as c FROM gm_nodes WHERE status='active' AND community_id IS NOT NULL").get().c;
    const turnMemories = Number(db.prepare("SELECT COUNT(*) AS c FROM gm_turn_memories").get().c);
    const navigationTerms = Number(db.prepare("SELECT COUNT(*) AS c FROM gm_navigation_terms").get().c);
    const navigationTriples = Number(db.prepare("SELECT COUNT(*) AS c FROM gm_navigation_triples").get().c);
    const navigationCommunities = Number(db.prepare("SELECT COUNT(DISTINCT community_id) AS c FROM gm_navigation_terms WHERE community_id IS NOT NULL").get().c);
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
export function saveVector(db, nodeId, content, vec) {
    const hash = createHash("md5").update(content).digest("hex");
    db.prepare(`INSERT INTO gm_vectors (node_id, content_hash, embedding) VALUES (?,?,?)
    ON CONFLICT(node_id) DO UPDATE SET content_hash=excluded.content_hash, embedding=excluded.embedding`)
        .run(nodeId, hash, embeddingBlob(vec));
}
export function getVectorHash(db, nodeId) {
    return db.prepare("SELECT content_hash FROM gm_vectors WHERE node_id=?").get(nodeId)?.content_hash ?? null;
}
export function getVectorStats(db) {
    const count = Number(db.prepare("SELECT COUNT(*) AS c FROM gm_vectors").get()?.c ?? 0);
    const rows = db.prepare("SELECT embedding FROM gm_vectors").all();
    const dimensions = [...new Set(rows.map((row) => row.embedding.byteLength / 4))].sort((a, b) => a - b);
    return { count, dimensions };
}
export function vectorSearchWithScore(db, queryVec, limit, minScore, withoutTurnMemory = false) {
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
  `).all();
    if (!rows.length)
        return [];
    const q = new Float32Array(queryVec);
    const qNorm = vectorNorm(q);
    if (qNorm === 0)
        return [];
    return rows
        .map(row => ({
        score: cosineSimilarity(q, qNorm, row.embedding),
        node: toNode(row),
    }))
        .filter(s => minScore === undefined || s.score >= minScore)
        .sort((a, b) => b.score - a.score)
        .slice(0, limit);
}
/** 兼容旧接口 */
export function vectorSearch(db, queryVec, limit, minScore) {
    return vectorSearchWithScore(db, queryVec, limit, minScore).map(s => s.node);
}
/**
 * 社区代表节点：每个社区取最近更新的 topN 个节点
 * 用于泛化召回 —— 用户问"做了哪些工作"时按领域返回概览
 */
export function communityRepresentatives(db, perCommunity = 2) {
    const rows = db.prepare(`
    SELECT * FROM gm_nodes
    WHERE status = 'active' AND community_id IS NOT NULL
    ORDER BY community_id, updated_at DESC
  `).all();
    const byCommunity = new Map();
    for (const r of rows) {
        const node = toNode(r);
        const cid = r.community_id;
        if (!byCommunity.has(cid))
            byCommunity.set(cid, []);
        const list = byCommunity.get(cid);
        if (list.length < perCommunity)
            list.push(node);
    }
    // 社区按最新更新时间排序
    const communities = Array.from(byCommunity.entries())
        .sort((a, b) => {
        const aTime = Math.max(...a[1].map(n => n.updatedAt));
        const bTime = Math.max(...b[1].map(n => n.updatedAt));
        return bTime - aTime;
    });
    const result = [];
    for (const [, nodes] of communities) {
        result.push(...nodes);
    }
    return result;
}
