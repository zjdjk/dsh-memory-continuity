import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  LedgerError,
  applyMutations,
  mutateLedger,
  parseLedger,
  validateTask,
} from "../src/ledger/index.ts";

const cleanup: string[] = [];
afterEach(() => {
  for (const directory of cleanup.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function fixture(): { directory: string; file: string } {
  const directory = mkdtempSync(join(tmpdir(), "dsh-cm-ledger-"));
  cleanup.push(directory);
  const file = join(directory, "TASKS.json");
  writeFileSync(file, JSON.stringify({
    workspace: directory,
    revision: 1,
    updated_at: "2026-12-23T00:00:00.000Z",
    tasks: [{
      task_id: "demo",
      title: "演示任务",
      project_path: join(directory, "project"),
      status: "active",
      confirmed_decisions: [],
      completed_steps: [],
      failed_steps: [],
      next_actions: [],
      updated_at: "2026-12-23T00:00:00.000Z",
    }],
  }, null, 2));
  return { directory, file };
}

describe("task ledger writer", () => {
  it("increments revision and preserves immutable fields", async () => {
    const { file } = fixture();
    const ledger = await mutateLedger(file, [{ task_id: "demo", patch: { status: "paused", next_actions: ["继续"] } }], {
      expectedRevision: 1,
    });
    expect(ledger.revision).toBe(2);
    expect(ledger.tasks[0]).toMatchObject({ status: "paused", next_actions: ["继续"] });
    expect(parseLedger(file).tasks[0].title).toBe("演示任务");
  });

  it("rejects stale revisions instead of overwriting concurrent work", async () => {
    const { file } = fixture();
    const results = await Promise.allSettled([
      mutateLedger(file, [{ task_id: "demo", patch: { next_actions: ["A"] } }], { expectedRevision: 1 }),
      mutateLedger(file, [{ task_id: "demo", patch: { next_actions: ["B"] } }], { expectedRevision: 1 }),
    ]);
    const rejected = results.filter(result => result.status === "rejected");
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(LedgerError);
    expect((rejected[0] as PromiseRejectedResult).reason.code).toBe("REVISION_CONFLICT");
    const current = JSON.parse(readFileSync(file, "utf8"));
    expect(current.revision).toBe(2);
    expect(["A", "B"]).toContain(current.tasks[0].next_actions[0]);
  });

  it("validates status and immutable task_id", () => {
    const ledger = {
      revision: 1,
      tasks: [{ task_id: "demo", status: "active", title: "t", project_path: "/p" }],
    };
    expect(() => applyMutations(ledger, [{ task_id: "demo", patch: { status: "bogus" } }]))
      .toThrow(LedgerError);
    expect(() => validateTask({ task_id: "other", status: "active" }, "demo"))
      .toThrow(LedgerError);
  });
});
