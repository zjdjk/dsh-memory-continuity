/**
 * Compatibility boundary for DSH Session reads and appends.
 *
 * Observed public shapes:
 * - DSH 0.2.1 exposes synchronous `snapshotEvents()`.
 * - DSH 0.2.2+ adds batch `append(inputs)` while retaining the single-event form.
 * - DSH 0.2.3/0.3.x expose asynchronous `readEvents()` and `readonlyView()`;
 *   `snapshotEvents()` remains as a deprecated compatibility read.
 *
 * The adapter prefers the async public reader for turn capture and compaction,
 * and falls back to the synchronous public reader or an older `events` array.
 * It never reads private session fields.
 */

export interface DshSessionEventLike {
  type?: string;
  seq?: number;
  surfaceOp?: unknown;
  data?: any;
  [key: string]: unknown;
}

export interface DshSessionLike {
  id?: unknown;
  header?: any;
  surface?: { nodes?: number[] };
  snapshotEvents?(fromSeq?: number, toSeqExclusive?: number): readonly DshSessionEventLike[];
  readEvents?(fromSeq?: number, toSeqExclusive?: number): Promise<readonly DshSessionEventLike[]>;
  readonlyView?(): any;
  /** Legacy/compatibility array used by older hosts and test doubles. */
  events?: Array<DshSessionEventLike | undefined>;
  append?(...args: any[]): any;
}

export type DshSessionReadMode =
  | "async-read-events"
  | "snapshot-events"
  | "events-array"
  | "unsupported";

export interface DshSessionApi {
  hasSnapshotEvents: boolean;
  hasReadEvents: boolean;
  hasReadonlyView: boolean;
  hasEventsArray: boolean;
  hasAppend: boolean;
  hasSurface: boolean;
  readMode: DshSessionReadMode;
}

function asSession(value: unknown): DshSessionLike | null {
  return value && typeof value === "object" ? value as DshSessionLike : null;
}

function safeReadonlyView(session: DshSessionLike | null): any {
  if (!session || typeof session.readonlyView !== "function") return null;
  try {
    return session.readonlyView();
  } catch {
    return null;
  }
}

/** Describe which public Session APIs are available without changing state. */
export function inspectDshSessionApi(sessionInput: unknown): DshSessionApi {
  const session = asSession(sessionInput);
  const view = safeReadonlyView(session);
  const hasReadEvents = typeof session?.readEvents === "function"
    || typeof view?.readEvents === "function";
  const hasSnapshotEvents = typeof session?.snapshotEvents === "function"
    || typeof view?.snapshotEvents === "function";
  const hasEventsArray = Array.isArray(session?.events) || Array.isArray(view?.events);
  const readMode: DshSessionReadMode = hasReadEvents
    ? "async-read-events"
    : hasSnapshotEvents
      ? "snapshot-events"
      : hasEventsArray
        ? "events-array"
        : "unsupported";
  return {
    hasSnapshotEvents,
    hasReadEvents,
    hasReadonlyView: typeof session?.readonlyView === "function",
    hasEventsArray,
    hasAppend: typeof session?.append === "function",
    hasSurface: Array.isArray(session?.surface?.nodes),
    readMode,
  };
}

/**
 * Synchronous compatibility read. Prefer `readSessionEvents()` on DSH 0.2.3+;
 * this path is retained for startup fallbacks and synchronous format helpers.
 */
export function readSessionEventsSync(
  sessionInput: unknown,
): readonly (DshSessionEventLike | undefined)[] | null {
  const session = asSession(sessionInput);
  if (!session) return null;
  try {
    if (typeof session.snapshotEvents === "function") {
      const events = session.snapshotEvents();
      if (Array.isArray(events)) return events;
    }
  } catch {
    // Try the compatibility array below before reporting unavailable.
  }
  if (Array.isArray(session.events)) return session.events;
  const view = safeReadonlyView(session);
  try {
    if (typeof view?.snapshotEvents === "function") {
      const events = view.snapshotEvents();
      if (Array.isArray(events)) return events;
    }
  } catch {
    // Fall through to the legacy array on the readonly view.
  }
  if (Array.isArray(view?.events)) return view.events;
  return null;
}

/**
 * Asynchronous public read. On 0.2.3+ `readEvents()` is preferred even when
 * the deprecated `snapshotEvents()` still exists. If it fails, public
 * compatibility readers are attempted before the error is surfaced.
 */
export async function readSessionEvents(
  sessionInput: unknown,
): Promise<readonly (DshSessionEventLike | undefined)[] | null> {
  const session = asSession(sessionInput);
  if (!session) return null;
  let primaryError: unknown = null;

  if (typeof session.readEvents === "function") {
    try {
      const events = await session.readEvents();
      if (Array.isArray(events)) return events;
    } catch (error) {
      primaryError = error;
    }
  }

  const view = safeReadonlyView(session);
  if (typeof view?.readEvents === "function") {
    try {
      const events = await view.readEvents();
      if (Array.isArray(events)) return events;
    } catch (error) {
      primaryError ??= error;
    }
  }

  const fallback = readSessionEventsSync(session);
  if (fallback) return fallback;
  if (primaryError) throw primaryError;
  return null;
}

/** Append one DSH surface event through the host's public Session contract. */
export function appendDshSessionEvent(
  sessionInput: unknown,
  type: string,
  data: unknown,
  options?: Record<string, unknown>,
): any {
  const session = asSession(sessionInput);
  if (!session || typeof session.append !== "function") {
    throw new Error("DSH session.append is unavailable; Graph Memory cannot own the model surface");
  }
  return session.append(type, data, options);
}
