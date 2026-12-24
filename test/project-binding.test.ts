import { describe, expect, it } from "vitest";
import {
  parseExplicitUserSelectors,
  resolveScopeWithLedger,
  stripExplicitUserSelectors,
} from "../dsh.ts";
import { buildDshTaskResume } from "../src/format/dsh-task-resume.ts";
import { createTestDb } from "./helpers.ts";
import { getLatestProjectPin, saveProjectPin } from "../src/store/store.ts";

const workspace = "C:/ws";

function task(taskId: string, projectId: string, projectPath: string, status = "paused") {
  return {
    task_id: taskId,
    title: `任务 ${taskId}`,
    project_id: projectId,
    project_path: projectPath,
    status,
    confirmed_decisions: [`${taskId} 决策`],
    completed_steps: [`${taskId} 已完成`],
    failed_steps: [{ method: `${taskId} 旧方法`, condition: "相同条件", result: `${taskId} 失败` }],
    next_actions: [`${taskId} 下一步`],
    context_files: [`${taskId}.md`],
    updated_at: "2026-12-23T00:00:00.000Z",
  };
}

const ledger = {
  workspace,
  revision: 3,
  tasks: [
    task("alpha-1", "alpha", "C:/ws/alpha"),
    task("alpha-2", "alpha", "C:/ws/alpha"),
    task("beta-1", "beta", "C:/ws/beta", "active"),
    task("demo-x", "demo-x", "C:/ws/x/demo"),
    task("demo-y", "demo-y", "C:/ws/y/demo"),
  ],
};

describe("explicit project binding", () => {
  it("parses only the leading direct-user selectors", () => {
    expect(parseExplicitUserSelectors("[[project:alpha]] 继续")).toMatchObject({
      projectRef: "alpha",
      clearProject: false,
      projectConflict: false,
    });
    expect(parseExplicitUserSelectors("请看看 [[project:alpha]]")).toEqual({
      taskId: null,
      projectRef: null,
      clearProject: false,
      projectConflict: false,
    });
    expect(parseExplicitUserSelectors("[[project:none]]")).toMatchObject({ clearProject: true });
  });

  it("removes selectors from the recall query without touching the message body", () => {
    expect(stripExplicitUserSelectors("[[project:alpha]] [[task_id:alpha-1]] ALPHA-MEMORY-9157 是什么？"))
      .toBe("ALPHA-MEMORY-9157 是什么？");
    expect(stripExplicitUserSelectors("普通问题 [[project:alpha]]")).toBe("普通问题 [[project:alpha]]");
  });

  it("selects a unique project basename but refuses ambiguity", () => {
    const session = { id: "s1" };
    const alpha = resolveScopeWithLedger(session, workspace, ledger, null, {
      userProjectRef: "alpha",
    });
    expect(alpha).toMatchObject({ scopeLevel: "project", projectId: "alpha", source: "explicit_user_project" });
    const ambiguous = resolveScopeWithLedger(session, workspace, ledger, null, {
      userProjectRef: "demo",
    });
    expect(ambiguous.scopeLevel).toBe("unclassified");
    expect(ambiguous.source).toBe("explicit_user_project_ambiguous");
  });

  it("prefers an explicit project_id over a display project name", () => {
    const scope = resolveScopeWithLedger({ id: "s1" }, workspace, {
      workspace,
      tasks: [{
        ...task("alpha-1", "stable-alpha", "C:/ws/alpha", "active"),
        project: "审计项目甲",
        project_id: "stable-alpha",
      }],
    }, null, { userProjectRef: "alpha" });
    expect(scope).toMatchObject({
      projectId: "stable-alpha",
      taskId: "alpha-1",
      scopeLevel: "task",
    });
  });

  it("keeps a task marker one-round while the project pin resumes next turn", () => {
    const session = { id: "s1" };
    const pin = {
      state: "pinned" as const,
      projectId: "alpha",
      turnIndex: 1,
      scopeSource: "explicit_user_project",
    };
    const explicitTask = resolveScopeWithLedger(session, workspace, ledger, "beta-1", { sessionPin: pin });
    expect(explicitTask).toMatchObject({
      scopeLevel: "task",
      projectId: "beta",
      taskId: "beta-1",
      source: "explicit_user_task",
    });
    const nextTurn = resolveScopeWithLedger(session, workspace, ledger, null, { sessionPin: pin });
    expect(nextTurn).toMatchObject({
      scopeLevel: "project",
      projectId: "alpha",
      source: "session_project_pinned",
    });
  });

  it("persists cleared state and never revives an old pin", () => {
    const db = createTestDb();
    try {
      saveProjectPin(db, { sessionId: "s-pin", state: "pinned", projectId: "alpha", scopeSource: "explicit_user_project" });
      expect(getLatestProjectPin(db, "s-pin")).toMatchObject({ state: "pinned", projectId: "alpha" });
      saveProjectPin(db, { sessionId: "s-pin", state: "cleared", scopeSource: "explicit_user_project_cleared" });
      expect(getLatestProjectPin(db, "s-pin")).toMatchObject({ state: "cleared" });
      expect(getLatestProjectPin(db, "other-session")).toBeNull();
    } finally {
      db.close();
    }
  });

  it("renders complete task resume blocks for only the selected project", () => {
    const db = createTestDb();
    try {
      saveProjectPin(db, { sessionId: "s-pin", state: "pinned", projectId: "alpha", scopeSource: "explicit_user_project" });
      const scope = resolveScopeWithLedger({ id: "s-pin" }, workspace, ledger, null, { sessionPin: getLatestProjectPin(db, "s-pin") });
      const block = buildDshTaskResume(ledger, scope, 6000);
      expect(block).toContain("alpha-1");
      expect(block).toContain("alpha-2");
      expect(block).not.toContain("beta-1");
      expect(block).toContain("已确认决策");
      expect(block).toContain("已完成步骤");
      expect(block).toContain("失败经验");
      expect(block).toContain("下一步");
      expect(block).toContain("必要文件");
      expect(block).toContain("alpha-1 旧方法");
    } finally {
      db.close();
    }
  });
});
