import { describe, expect, it } from "vitest";
import { createTestDb } from "./helpers.ts";
import {
  claimExtractionJob,
  completeExtractionJob,
  ensureExtractionJob,
  failExtractionJob,
  getExtractionJob,
  quarantineExtractionJob,
  resumePendingExtractionJobs,
} from "../src/store/store.ts";

describe("durable extraction jobs", () => {
  it("allows only the current lease owner to complete or fail", () => {
    const db = createTestDb();
    try {
      ensureExtractionJob(db, "s1", 1, 100);
      expect(claimExtractionJob(db, "s1", 1, "worker-a", 1000, 100)).toBe(true);
      expect(claimExtractionJob(db, "s1", 1, "worker-b", 1000, 101)).toBe(false);
      expect(completeExtractionJob(db, "s1", 1, 102, "worker-b")).toBe(false);
      expect(getExtractionJob(db, "s1", 1).state).toBe("running");
      expect(failExtractionJob(db, "s1", 1, "stale", 2000, 103, "worker-b")).toBe(false);
      expect(completeExtractionJob(db, "s1", 1, 104, "worker-a")).toBe(true);
      expect(getExtractionJob(db, "s1", 1).state).toBe("succeeded");
    } finally {
      db.close();
    }
  });

  it("quarantines a job and blocks automatic reclaim until manual retry", () => {
    const db = createTestDb();
    try {
      ensureExtractionJob(db, "s1", 1, 100);
      expect(claimExtractionJob(db, "s1", 1, "worker-a", 1000, 100)).toBe(true);
      expect(quarantineExtractionJob(db, "s1", 1, "deterministic failure", "worker-a", 200)).toBe(true);
      expect(getExtractionJob(db, "s1", 1)).toMatchObject({ state: "quarantined", last_error: "deterministic failure" });
      expect(claimExtractionJob(db, "s1", 1, "worker-b", 1000, 300)).toBe(false);
    } finally {
      db.close();
    }
  });

  it("lets a manual retry clear the next-attempt delay without resetting attempts", () => {
    const db = createTestDb();
    try {
      ensureExtractionJob(db, "s1", 1, 100);
      expect(claimExtractionJob(db, "s1", 1, "worker-a", 1000, 100)).toBe(true);
      expect(failExtractionJob(db, "s1", 1, "temporary", 99_999, 200, "worker-a")).toBe(true);
      expect(getExtractionJob(db, "s1", 1).next_attempt_at).toBe(99_999);
      resumePendingExtractionJobs(db, "s1");
      expect(getExtractionJob(db, "s1", 1).next_attempt_at).toBeNull();
      expect(claimExtractionJob(db, "s1", 1, "worker-b", 1000, 300)).toBe(true);
    } finally {
      db.close();
    }
  });
});
