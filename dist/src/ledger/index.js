/**
 * Single-writer task ledger helpers.
 *
 * All writes use an exclusive sibling lock, a revision check, a same-directory
 * temporary file, fsync and an atomic rename. The ledger itself is the source
 * of truth for task state; memory is never allowed to overwrite it.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
export const ALLOWED_TASK_STATUS = new Set(["active", "paused", "completed", "blocked"]);
export const DEFAULT_LOCK_STALE_MS = 30_000;
export const DEFAULT_LOCK_TIMEOUT_MS = 15_000;
export class LedgerError extends Error {
    code;
    constructor(message, code = "LEDGER_ERROR") {
        super(message);
        this.code = code;
        this.name = "LedgerError";
    }
}
export function findLedgerFile(explicit, cwd = process.cwd()) {
    if (explicit && explicit.trim())
        return path.resolve(explicit);
    let current = path.resolve(cwd);
    for (let depth = 0; depth < 12; depth += 1) {
        const candidate = path.join(current, "TASKS.json");
        if (fs.existsSync(candidate))
            return candidate;
        const parent = path.dirname(current);
        if (parent === current)
            break;
        current = parent;
    }
    return path.resolve(cwd, "TASKS.json");
}
export function parseLedger(file) {
    let raw;
    try {
        raw = fs.readFileSync(file, "utf8");
    }
    catch (error) {
        throw new LedgerError(`无法读取任务账本 ${file}：${String(error?.message ?? error)}`, "READ_FAILED");
    }
    try {
        const ledger = JSON.parse(raw);
        if (!ledger || typeof ledger !== "object" || !Array.isArray(ledger.tasks)) {
            throw new Error("缺少 tasks 数组");
        }
        return ledger;
    }
    catch (error) {
        throw new LedgerError(`任务账本结构无效 ${file}：${String(error?.message ?? error)}`, "INVALID_LEDGER");
    }
}
export function validateTask(task, taskId) {
    if (!task || typeof task !== "object" || Array.isArray(task)) {
        throw new LedgerError(`任务 ${taskId} 的 patch 必须是对象`, "INVALID_TASK");
    }
    if (task.task_id !== undefined && task.task_id !== taskId) {
        throw new LedgerError(`task_id 不允许改写：${taskId} -> ${String(task.task_id)}`, "IMMUTABLE_TASK_ID");
    }
    if (task.status !== undefined && !ALLOWED_TASK_STATUS.has(task.status)) {
        throw new LedgerError(`任务 ${taskId} 的 status 无效：${String(task.status)}`, "INVALID_STATUS");
    }
}
function upsertTask(ledger, rawTask, create, now) {
    const task = rawTask && typeof rawTask === "object" && !Array.isArray(rawTask) ? rawTask : null;
    if (!task)
        throw new LedgerError("任务必须是对象", "INVALID_TASK");
    const taskId = typeof task.task_id === "string" ? task.task_id.trim() : "";
    if (!taskId)
        throw new LedgerError("任务必须包含非空 task_id", "MISSING_TASK_ID");
    validateTask(task, taskId);
    const tasks = ledger.tasks;
    const index = tasks.findIndex((item) => item && item.task_id === taskId);
    if (index >= 0) {
        const existing = tasks[index];
        const { task_id: _ignored, created_at: _oldCreated, ...patch } = task;
        tasks[index] = {
            ...existing,
            ...patch,
            task_id: taskId,
            updated_at: now,
            ...(existing.created_at ? { created_at: existing.created_at } : {}),
        };
        return;
    }
    if (!create)
        throw new LedgerError(`任务不存在：${taskId}`, "NOT_FOUND");
    if (typeof task.title !== "string" || !task.title.trim()) {
        throw new LedgerError(`新任务 ${taskId} 缺少 title`, "MISSING_TITLE");
    }
    if (!task.project_path)
        throw new LedgerError(`新任务 ${taskId} 缺少 project_path`, "MISSING_PROJECT");
    if (!ALLOWED_TASK_STATUS.has(task.status || "")) {
        throw new LedgerError(`新任务 ${taskId} 缺少有效 status`, "INVALID_STATUS");
    }
    tasks.push({
        ...task,
        task_id: taskId,
        created_at: task.created_at || now,
        updated_at: now,
    });
}
export function applyMutations(ledger, mutations) {
    if (!Array.isArray(mutations) || !mutations.length) {
        throw new LedgerError("mutations 必须是非空数组", "EMPTY_MUTATIONS");
    }
    const now = new Date().toISOString();
    for (const mutation of mutations) {
        if (!mutation || typeof mutation !== "object") {
            throw new LedgerError("mutation 必须是对象", "INVALID_MUTATION");
        }
        const taskId = typeof mutation.task_id === "string" ? mutation.task_id.trim() : "";
        if (!taskId)
            throw new LedgerError("mutation 缺少 task_id", "MISSING_TASK_ID");
        const patch = mutation.patch && typeof mutation.patch === "object" ? mutation.patch : {};
        const candidate = mutation.task && typeof mutation.task === "object"
            ? { ...mutation.task, task_id: taskId }
            : { task_id: taskId, ...patch };
        upsertTask(ledger, candidate, mutation.create === true || mutation.upsert === true, now);
    }
    ledger.revision = Number(ledger.revision || 0) + 1;
    ledger.updated_at = now;
    return ledger;
}
export async function writeLedgerAtomic(file, ledger) {
    const token = randomUUID().slice(0, 12);
    const temporary = path.join(path.dirname(file), `${path.basename(file)}.${process.pid}.${token}.tmp`);
    const content = `${JSON.stringify(ledger, null, 2)}\n`;
    let fd;
    try {
        fd = fs.openSync(temporary, "wx");
        fs.writeFileSync(fd, content, "utf8");
        fs.fsyncSync(fd);
        fs.closeSync(fd);
        fd = undefined;
        fs.renameSync(temporary, file);
    }
    finally {
        if (fd !== undefined) {
            try {
                fs.closeSync(fd);
            }
            catch { /* ignore */ }
        }
        try {
            fs.unlinkSync(temporary);
        }
        catch { /* already renamed or never created */ }
    }
}
async function sleep(ms) {
    await new Promise(resolve => setTimeout(resolve, ms));
}
export async function withLedgerLock(file, body, options = {}) {
    const lockPath = `${file}.lock`;
    const staleMs = options.lockStaleMs ?? DEFAULT_LOCK_STALE_MS;
    const timeoutMs = options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
    const token = randomUUID();
    const started = Date.now();
    for (;;) {
        try {
            const fd = fs.openSync(lockPath, "wx");
            try {
                fs.writeFileSync(fd, JSON.stringify({
                    pid: process.pid,
                    hostname: os.hostname(),
                    token,
                    createdAt: Date.now(),
                }));
                fs.fsyncSync(fd);
            }
            finally {
                fs.closeSync(fd);
            }
            break;
        }
        catch (error) {
            if (error?.code !== "EEXIST")
                throw error;
            let stale = false;
            try {
                const stat = fs.statSync(lockPath);
                stale = Date.now() - stat.mtimeMs > staleMs;
            }
            catch {
                continue;
            }
            if (stale) {
                try {
                    fs.unlinkSync(lockPath);
                }
                catch { /* another process cleaned it */ }
                continue;
            }
            if (Date.now() - started > timeoutMs) {
                throw new LedgerError(`TASKS.json 写入锁等待超时：${lockPath}`, "LOCK_TIMEOUT");
            }
            await sleep(40 + Math.floor(Math.random() * 80));
        }
    }
    try {
        return await body();
    }
    finally {
        try {
            const raw = JSON.parse(fs.readFileSync(lockPath, "utf8"));
            if (raw?.token === token)
                fs.unlinkSync(lockPath);
        }
        catch {
            /* Lock was replaced or already cleaned; never remove someone else's lock. */
        }
    }
}
export async function mutateLedger(file, mutations, options = {}) {
    return withLedgerLock(file, async () => {
        const ledger = parseLedger(file);
        const currentRevision = Number(ledger.revision || 0);
        const expected = options.expectedRevision;
        if (expected !== undefined && expected !== null && Number(expected) !== currentRevision) {
            throw new LedgerError(`TASKS.json revision 已变化：期望 ${expected}，实际 ${currentRevision}；请重新读取后合并`, "REVISION_CONFLICT");
        }
        applyMutations(ledger, mutations);
        await writeLedgerAtomic(file, ledger);
        return ledger;
    }, options);
}
