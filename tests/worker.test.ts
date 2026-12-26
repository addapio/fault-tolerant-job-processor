import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DatabaseSync } from "node:sqlite";
import { openDatabase } from "../src/db/database.ts";
import {
  claimNextJob,
  completeJob,
  createJob,
  failJob,
  getJob,
  recoverExpiredLeases,
  renewJobLease,
} from "../src/jobs/repository.ts";
import { defaultJobRuntime, type JobRuntime } from "../src/jobs/runtime.ts";
import type { JobHandler } from "../src/worker/handlers.ts";
import { processNextJob } from "../src/worker/processor.ts";

describe("job worker", () => {
  let database: DatabaseSync | undefined;

  afterEach(() => {
    vi.useRealTimers();
    database?.close();
    database = undefined;
  });

  it("executes a handler and marks the job succeeded", async () => {
    database = openDatabase(":memory:");
    const time = { value: 1_000 };
    const runtime = makeRuntime(time);
    const created = createJob(database, { type: "count", payload: { count: 1 }, maxAttempts: 3 }, runtime);
    const handler = vi.fn();

    await expect(
      processNextJob(database, new Map([["count", handler]]), vi.fn(), runtime),
    ).resolves.toBe(true);

    expect(handler).toHaveBeenCalledWith({ count: 1 });
    expect(getJob(database, created.job.id)).toMatchObject({
      status: "succeeded",
      attemptCount: 1,
      leaseExpiresAt: null,
    });
  });

  it("schedules handler failures with capped exponential backoff and jitter", async () => {
    database = openDatabase(":memory:");
    const time = { value: 1_000 };
    const runtime = makeRuntime(time, 0.25);
    const created = createJob(
      database,
      { type: "fail", payload: {}, maxAttempts: 2 },
      runtime,
    );
    const handler = vi.fn(() => {
      throw new Error("temporary failure");
    });

    await processNextJob(database, new Map([["fail", handler]]), vi.fn(), runtime);

    expect(getJob(database, created.job.id)).toMatchObject({
      status: "queued",
      attemptCount: 1,
      runAt: 1_025,
      lastError: "temporary failure",
      leaseExpiresAt: null,
    });

    await expect(
      processNextJob(database, new Map([["fail", handler]]), vi.fn(), runtime),
    ).resolves.toBe(false);
    time.value = 1_025;
    await processNextJob(database, new Map([["fail", handler]]), vi.fn(), runtime);

    expect(getJob(database, created.job.id)).toMatchObject({
      status: "dead",
      attemptCount: 2,
      lastError: "temporary failure",
    });
  });

  it("requeues a job left running by a crashed worker after its lease expires", () => {
    database = openDatabase(":memory:");
    const time = { value: 2_000 };
    const runtime = makeRuntime(time, 0);
    const created = createJob(
      database,
      { type: "log", payload: { message: "crash" }, maxAttempts: 3 },
      runtime,
    );

    const claimed = claimNextJob(database, runtime);
    expect(claimed).not.toBeNull();
    expect(getJob(database, created.job.id)?.status).toBe("running");

    time.value += runtime.leaseDurationMs + 1;
    expect(recoverExpiredLeases(database, runtime)).toEqual({ requeued: 1, deadLettered: 0 });
    expect(getJob(database, created.job.id)).toMatchObject({
      status: "queued",
      attemptCount: 1,
      runAt: time.value,
      leaseExpiresAt: null,
      lastError: "Processing lease expired",
    });
  });

  it("moves an expired final attempt to the Dead Letter Queue", () => {
    database = openDatabase(":memory:");
    const time = { value: 3_000 };
    const runtime = makeRuntime(time, 0);
    const created = createJob(
      database,
      { type: "log", payload: {}, maxAttempts: 1 },
      runtime,
    );

    claimNextJob(database, runtime);
    time.value += runtime.leaseDurationMs + 1;

    expect(recoverExpiredLeases(database, runtime)).toEqual({ requeued: 0, deadLettered: 1 });
    expect(getJob(database, created.job.id)).toMatchObject({
      status: "dead",
      attemptCount: 1,
      lastError: "Processing lease expired",
    });
  });

  it("renews a lease while an asynchronous handler is still running", async () => {
    vi.useFakeTimers();
    database = openDatabase(":memory:");
    const time = { value: 5_000 };
    const runtime = makeRuntime(time);
    const created = createJob(
      database,
      { type: "wait", payload: {}, maxAttempts: 3 },
      runtime,
    );
    let finishHandler: (() => void) | undefined;
    const handlerWork = new Promise<void>((resolve) => {
      finishHandler = resolve;
    });
    const handler: JobHandler = () => handlerWork;
    const processing = processNextJob(
      database,
      new Map([["wait", handler]]),
      vi.fn(),
      runtime,
    );

    time.value = 5_050;
    await vi.advanceTimersByTimeAsync(34);
    expect(getJob(database, created.job.id)?.leaseExpiresAt).toBe(5_150);

    time.value = 5_101;
    finishHandler?.();
    await processing;
    expect(getJob(database, created.job.id)?.status).toBe("succeeded");
  });

  it("renews leases and rejects stale tokens after a job is reclaimed", () => {
    database = openDatabase(":memory:");
    const time = { value: 4_000 };
    const runtime = makeRuntime(time, 0);
    const created = createJob(
      database,
      { type: "log", payload: {}, maxAttempts: 3 },
      runtime,
    );
    const firstClaim = claimNextJob(database, runtime);
    if (!firstClaim) {
      throw new Error("Expected first worker to claim the job");
    }

    time.value += 50;
    expect(renewJobLease(database, created.job.id, firstClaim.leaseToken, runtime)).toBe(true);
    expect(getJob(database, created.job.id)?.leaseExpiresAt).toBe(4_150);

    time.value = 4_151;
    expect(recoverExpiredLeases(database, runtime).requeued).toBe(1);
    const secondClaim = claimNextJob(database, runtime);
    if (!secondClaim) {
      throw new Error("Expected second worker to reclaim the job");
    }
    expect(secondClaim.leaseToken).not.toBe(firstClaim.leaseToken);

    expect(completeJob(database, created.job.id, firstClaim.leaseToken, runtime)).toBe(false);
    expect(renewJobLease(database, created.job.id, firstClaim.leaseToken, runtime)).toBe(false);
    expect(failJob(database, created.job.id, firstClaim.leaseToken, "stale", runtime)).toBe(
      "lease_lost",
    );
    expect(completeJob(database, created.job.id, secondClaim.leaseToken, runtime)).toBe(true);
    expect(getJob(database, created.job.id)?.status).toBe("succeeded");
  });

  it("allows only one concurrent worker to claim a queued job", async () => {
    const directory = mkdtempSync(join(tmpdir(), "job-claim-test-"));
    const databasePath = join(directory, "jobs.sqlite");
    database = openDatabase(databasePath);
    const created = createJob(database, {
      type: "log",
      payload: { message: "one claim" },
      maxAttempts: 3,
    });

    try {
      const claims = await Promise.all([
        claimInWorkerThread(databasePath),
        claimInWorkerThread(databasePath),
      ]);

      expect(claims.filter((claimedId) => claimedId === created.job.id)).toHaveLength(1);
      expect(claims.filter((claimedId) => claimedId === null)).toHaveLength(1);
      expect(getJob(database, created.job.id)?.status).toBe("running");
    } finally {
      database.close();
      database = undefined;
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

function makeRuntime(
  time: { value: number },
  randomValue = 0.5,
): JobRuntime {
  return {
    ...defaultJobRuntime,
    now: () => time.value,
    random: () => randomValue,
    leaseDurationMs: 100,
    retryBaseDelayMs: 100,
    retryMaxDelayMs: 500,
  };
}

function claimInWorkerThread(databasePath: string): Promise<string | null> {
  const worker = new Worker(new URL("./claim-thread.ts", import.meta.url), {
    workerData: { databasePath },
  });

  return new Promise((resolve, reject) => {
    let claimedId: string | null | undefined;
    worker.on("message", (message: string | null) => {
      claimedId = message;
    });
    worker.once("error", reject);
    worker.once("exit", (code) => {
      if (code !== 0) {
        reject(new Error(`Claim test worker exited with code ${code}`));
      } else if (claimedId === undefined) {
        reject(new Error("Claim test worker exited without returning a claim"));
      } else {
        resolve(claimedId);
      }
    });
  });
}
