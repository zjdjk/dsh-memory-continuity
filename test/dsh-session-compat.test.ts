import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { apply } from "../dsh.ts";
import {
  inspectDshSessionApi,
  readSessionEvents,
  readSessionEventsSync,
} from "../src/compat/dsh-session.ts";
import {
  replaceDshArchivedPrefix,
  selectDshRollingCompactionRange,
} from "../src/format/dsh-compaction.ts";
import {
  projectDshCompletedTurnMemory,
  selectDshCompletedTurnTraceRange,
} from "../src/format/dsh-turn-projection.ts";
import { DatabaseSync } from "../src/store/sqlite.ts";

const cleanup: string[] = [];
afterEach(() => {
  for (const directory of cleanup.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function sessionEvents() {
  return [
    { type: "turn/start", seq: 0, data: { turn: 1 } },
    {
      type: "user/message", seq: 1, data: {
        id: "u1", role: "user", source: { kind: "user" },
        content: [{ type: "text", text: "Remember the async API adapter." }],
      },
    },
    {
      type: "assistant/message", seq: 2, data: {
        turn: 1, message: { content: [{ type: "text", text: "Adapter result confirmed." }] },
      },
    },
    { type: "turn/end", seq: 3, data: { turn: 1, reason: { kind: "completed" } } },
  ];
}

async function waitFor(check: () => boolean, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timeout");
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

function messageCount(dbPath: string): number {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return Number((db.prepare("SELECT COUNT(*) AS count FROM gm_messages").get() as any).count);
  } finally {
    db.close();
  }
}

function context(listeners: Map<string, Array<(...args: any[]) => any>>, cleanups: Array<() => void | Promise<void>>) {
  return {
    logger: { info() {}, warn() {}, error() {} },
    llm: { async *stream() {} },
    tools: { register() { return () => {}; }, list() { return []; } },
    credentials: { async resolve() { return undefined; } },
    on(name: string, listener: (...args: any[]) => any) {
      const list = listeners.get(name) ?? [];
      list.push(listener);
      listeners.set(name, list);
      return () => {};
    },
    effect(register: () => () => void | Promise<void>) {
      cleanups.push(register());
      return () => {};
    },
  } as any;
}

describe("DSH session API compatibility layer", () => {
  it("detects legacy snapshot, async readEvents and readonlyView shapes", () => {
    expect(inspectDshSessionApi({ snapshotEvents: () => [] }).readMode).toBe("snapshot-events");
    expect(inspectDshSessionApi({ readEvents: async () => [], snapshotEvents: () => [] }).readMode).toBe("async-read-events");
    expect(inspectDshSessionApi({ events: [] }).readMode).toBe("events-array");
    expect(inspectDshSessionApi({ readonlyView: () => ({ readEvents: async () => [] }) }).hasReadEvents).toBe(true);
    expect(inspectDshSessionApi({}).readMode).toBe("unsupported");
  });

  it("prefers readEvents and falls back to snapshotEvents, readonlyView and events", async () => {
    const events = sessionEvents();
    let snapshots = 0;
    let reads = 0;
    const session = {
      readEvents: async () => { reads += 1; return events; },
      snapshotEvents: () => { snapshots += 1; return events; },
    };
    expect(await readSessionEvents(session)).toHaveLength(4);
    expect(reads).toBe(1);
    expect(snapshots).toBe(0);

    const legacy = { snapshotEvents: () => events };
    expect(readSessionEventsSync(legacy)).toHaveLength(4);

    const viewOnly = { readonlyView: () => ({ readEvents: async () => events }) };
    expect(await readSessionEvents(viewOnly)).toHaveLength(4);

    const arrayOnly = { events };
    expect(await readSessionEvents(arrayOnly)).toHaveLength(4);

    let calls = 0;
    const fallbackAfterError = {
      readEvents: async () => { calls += 1; throw new Error("async read failed"); },
      snapshotEvents: () => events,
    };
    expect(await readSessionEvents(fallbackAfterError)).toHaveLength(4);
    expect(calls).toBe(1);
  });

  it("projects and selects with caller-supplied async events without deprecated reads", () => {
    const events = sessionEvents();
    const surface = { nodes: [1, 2] };
    const asyncSession = { id: "async-only", surface, readEvents: async () => events };
    expect(projectDshCompletedTurnMemory(asyncSession as any, 1, 4, events)).toMatchObject({
      turn: 1,
      userQuestion: "Remember the async API adapter.",
      finalAnswer: "Adapter result confirmed.",
    });
    expect(selectDshCompletedTurnTraceRange(asyncSession as any, 1, 3, events)).toBeNull();
    expect(selectDshRollingCompactionRange(asyncSession as any, 1, false, events)).toBeNull();

    const session = {
      id: "archive",
      surface: { nodes: [1, 2] },
      append(type: string, data: any, options?: any) {
        return { type, data, ...options, seq: 3 };
      },
    } as any;
    const range = {
      start: 1,
      end: 1,
      shadowedSeqs: [1],
      retainedUserTurns: 1,
    };
    const result = replaceDshArchivedPrefix(session, {
      measure() { return { nodes: [{ seq: 1, heuristicTokens: 7 }] }; },
    }, range);
    expect(result).toMatchObject({ replacementSeq: 3, shadowedTokenCount: 7 });
  });

  it("captures a completed turn through an async-only 0.3-style session", async () => {
    const directory = mkdtempSync(join(tmpdir(), "dsh-cm-async-session-"));
    cleanup.push(directory);
    const dbPath = join(directory, "context.db");
    const listeners = new Map<string, Array<(...args: any[]) => any>>();
    const cleanups: Array<() => void | Promise<void>> = [];
    apply(context(listeners, cleanups), {
      dbPath,
      extractionEnabled: false,
      recallEnabled: false,
    });

    const events = sessionEvents();
    const session = {
      id: "async-session",
      surface: { nodes: [1, 2] },
      readEvents: async () => events,
      append() { throw new Error("append is not expected in capture-only test"); },
    };
    await listeners.get("session/event")![0](session, events[3]);
    await waitFor(() => messageCount(dbPath) === 2);

    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const messages = db.prepare("SELECT role, content FROM gm_messages ORDER BY role").all() as Array<{ role: string; content: string }>;
      expect(messages).toHaveLength(2);
      expect(messages.find(row => row.role === "user")?.content).toContain("Remember the async API adapter.");
      expect(messages.find(row => row.role === "assistant")?.content).toContain("Adapter result confirmed.");
      const scope = db.prepare("SELECT turn_index, scope_level FROM gm_turn_scopes").get() as any;
      expect(scope.turn_index).toBe(1);
      expect(scope.scope_level).toBe("unclassified");
    } finally {
      db.close();
    }
    await Promise.all(cleanups.map(cleanup => cleanup()));
  });
});
