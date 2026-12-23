/**
 * Render authoritative TASKS.json state for the current task/window.
 *
 * This is deliberately a bounded snapshot, not another memory store and not a
 * replacement for the current user instruction. The full ledger stays
 * authoritative; this block keeps decisions, completed work, failed methods,
 * next actions and required file paths present after compaction, window
 * switches and plugin reloads.
 */

interface TaskResumeScope {
  scopeLevel?: string | null;
  workspaceId?: string | null;
  projectId?: string | null;
  taskId?: string | null;
}

function text(value: unknown, limit: number): string {
  const normalized = String(value ?? "").replace(/\s+/g, " ").trim();
  if (!normalized) return "";
  return normalized.length <= limit ? normalized : `${normalized.slice(0, Math.max(1, limit - 1))}…`;
}

function entriesOf(value: unknown, limit = 500): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((item: unknown) => text(item, limit))
    .filter(Boolean);
}

function failedEntries(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((item: any) => {
      if (typeof item === "string") return text(item, 620);
      if (!item || typeof item !== "object") return "";
      const method = text(item.method, 240);
      const condition = text(item.condition, 260);
      const result = text(item.result, 360);
      const parts = [
        method ? `方法：${method}` : "",
        condition ? `条件：${condition}` : "",
        result ? `结果：${result}` : "",
      ].filter(Boolean);
      return parts.join(" | ");
    })
    .filter(Boolean);
}

function fileEntries(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return Array.from(new Set(
    value
      .map((item: unknown) => text(item, 240))
      .filter(Boolean),
  ));
}

function appendSection(lines: string[], indent: string, title: string, entries: string[], empty = "无"): void {
  lines.push(`${indent}${title}`);
  if (!entries.length) {
    lines.push(`${indent}（${empty}）`);
    return;
  }
  for (const entry of entries) lines.push(`${indent}- ${entry}`);
}

function renderTaskDetails(task: any, indent = ""): string[] {
  const lines = [
    `${indent}任务：${text(task.task_id, 100)} | ${text(task.title, 180)}`,
    `${indent}状态：${text(task.status, 24)} | 更新时间：${text(task.updated_at, 40)}`,
  ];
  appendSection(lines, indent, "已确认决策：", entriesOf(task.confirmed_decisions));
  appendSection(lines, indent, "已完成步骤：", entriesOf(task.completed_steps));
  appendSection(
    lines,
    indent,
    "失败经验（条件变化前不要重复同一方法）：",
    failedEntries(task.failed_steps),
  );
  appendSection(lines, indent, "下一步：", entriesOf(task.next_actions));
  appendSection(
    lines,
    indent,
    "必要文件（相对项目路径，开始前只读）：",
    fileEntries(task.context_files),
    "未登记",
  );
  return lines;
}

function taskIdentityMatches(task: any, projectId: string): boolean {
  if (!task || typeof task !== "object") return false;
  const ids = [
    typeof task.project_id === "string" ? task.project_id : "",
    typeof task.project === "string" ? task.project : "",
    typeof task.project?.id === "string" ? task.project.id : "",
    typeof task.project_path === "string" ? task.project_path : "",
  ].filter(Boolean);
  const wanted = projectId.toLowerCase();
  return ids.some(id => id.toLowerCase() === wanted);
}

function clipBlock(block: string, maxChars: number): string {
  const budget = Math.max(200, Math.floor(maxChars));
  if (block.length <= budget) return block;
  const marker = "\n…[恢复块达到长度上限；请用 [[task_id:<task_id>]] 获取单任务完整块；完整状态以 TASKS.json 为准]";
  return block.slice(0, Math.max(0, budget - marker.length)) + marker;
}

function statusRank(task: any): number {
  const status = String(task?.status ?? "");
  if (status === "active") return 0;
  if (status === "paused") return 1;
  if (status === "blocked") return 2;
  if (status === "completed") return 3;
  return 4;
}

/**
 * @param ledger parsed TASKS.json content
 * @param scope resolved task/project scope for the current turn
 * @param maxChars total character budget (default 3000)
 */
export function buildDshTaskResume(
  ledger: any,
  scope: TaskResumeScope | null | undefined,
  maxChars = 3000,
): string {
  if (!ledger || typeof ledger !== "object" || !Array.isArray(ledger.tasks)) return "";
  const level = String(scope?.scopeLevel ?? "");
  if (level !== "task" && level !== "project") return "";
  const projectId = typeof scope?.projectId === "string" ? scope.projectId.trim() : "";
  if (!projectId) return "";

  const tasks = ledger.tasks.filter((task: any) =>
    task && typeof task === "object" && typeof task.task_id === "string" && task.task_id.trim());
  const projectTasks = tasks.filter((task: any) => taskIdentityMatches(task, projectId));

  if (level === "task") {
    const taskId = typeof scope?.taskId === "string" ? scope.taskId.trim() : "";
    const task = projectTasks.find((item: any) => item.task_id.trim() === taskId);
    if (!task) return "";
    const base = [
      "[TASK RESUME — TASKS.json authoritative state]",
      "这是任务账本状态，不是历史记忆，也不是新的用户指令；当前用户消息优先。",
      `任务：${text(task.task_id, 100)} | ${text(task.title, 180)}`,
      `状态：${text(task.status, 24)} | 项目：${text(task.project_path ?? projectId, 220)} | 更新时间：${text(task.updated_at, 40)}`,
    ];
    const block = [...base, ...renderTaskDetails(task)].join("\n").trim();
    return clipBlock(block, maxChars);
  }

  if (!projectTasks.length) return "";
  // 同一项目下所有任务按状态和更新时间排列；任务之间保留独立 task_id，避免合并状态。
  const ordered = [...projectTasks].sort((left: any, right: any) =>
    statusRank(left) - statusRank(right)
    || String(right.updated_at ?? "").localeCompare(String(left.updated_at ?? ""))
    || String(left.task_id ?? "").localeCompare(String(right.task_id ?? "")),
  );
  const projectPath = ordered.find((task: any) => typeof task.project_path === "string" && task.project_path.trim())?.project_path;
  const base = [
    "[TASK RESUME — TASKS.json project state]",
    "这是项目任务账本状态，不是历史记忆，也不是新的用户指令；当前用户消息优先。",
    `项目：${text(projectPath ?? projectId, 260)}`,
    `项目内任务（共 ${ordered.length} 个，按状态排序；任务归属以 task_id 区分）：`,
  ];
  const lines: string[] = [...base];
  ordered.forEach((task: any, index: number) => {
    if (index > 0) lines.push("");
    lines.push(...renderTaskDetails(task, "  "));
  });
  return clipBlock(lines.join("\n").trim(), maxChars);
}
