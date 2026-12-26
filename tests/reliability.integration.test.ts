import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fork, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { DatabaseSync } from "node:sqlite";
import { openDatabase } from "../src/db/database.ts";
import { createJob, getJob } from "../src/jobs/repository.ts";
import { defaultJobRuntime } from "../src/jobs/runtime.ts";

const workerFixturePath = fileURLToPath(new URL("./fixtures/reliability-worker.ts", import.meta.url));
const apiFixturePath = fileURLToPath(new URL("./fixtures/api-process.ts", import.meta.url));
const children = new Set<ChildProcess>();
const databases = new Set<DatabaseSync>();

afterEach(async () => {
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
    await waitForExit(child);
  }
  children.clear();

  for (const database of databases) {
    database.close();
  }
  databases.clear();
});

describe("reliability across real processes", () => {
  it("recovers a job after a worker process is killed during its handler", async () => {
    const directory = mkdtempSync(join(tmpdir(), "worker-crash-test-"));
    const databasePath = join(directory, "jobs.sqlite");
    const effectsPath = join(directory, "effects.log");
    const database = trackDatabase(openDatabase(databasePath));
    const created = createJob(database, {
      type: "external",
      payload: { effectsPath, marker: "replacement" },
      maxAttempts: 3,
    });
    const firstWorker = startWorker(databasePath, "crash", { TEST_LEASE_MS: "250" });

    try {
      await waitForMessage(firstWorker, "handler-started");
      firstWorker.kill("SIGKILL");
      await waitForExit(firstWorker);

      expect(getJob(database, created.job.id)?.status).toBe("running");
      const expiry = getJob(database, created.job.id)?.leaseExpiresAt;
      expect(expiry).not.toBeNull();
      await waitUntil(() => Date.now() > (expiry ?? 0));

      const replacementWorker = startWorker(databasePath, "effect", {
        TEST_LEASE_MS: "250",
        TEST_RANDOM: "0",
      });
      await waitForMessage(replacementWorker, "done");
      await waitForExit(replacementWorker);

      expect(getJob(database, created.job.id)).toMatchObject({
        status: "succeeded",
        attemptCount: 2,
      });
      expect(readFileSync(effectsPath, "utf8")).toBe("replacement\n");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("renews a lease in a real worker process during work longer than the lease", async () => {
    const directory = mkdtempSync(join(tmpdir(), "lease-renewal-test-"));
    const databasePath = join(directory, "jobs.sqlite");
    const effectsPath = join(directory, "effects.log");
    const database = trackDatabase(openDatabase(databasePath));
    const created = createJob(database, {
      type: "external",
      payload: { effectsPath, marker: "slow", delayMs: 550 },
      maxAttempts: 3,
    });
    const worker = startWorker(databasePath, "delayed-effect", { TEST_LEASE_MS: "300" });

    try {
      await waitForMessage(worker, "handler-started");
      const initialExpiry = getJob(database, created.job.id)?.leaseExpiresAt ?? 0;
      await waitUntil(() => (getJob(database, created.job.id)?.leaseExpiresAt ?? 0) > initialExpiry);

      await waitForMessage(worker, "done");
      await waitForExit(worker);
      expect(getJob(database, created.job.id)).toMatchObject({
        status: "succeeded",
        attemptCount: 1,
      });
      expect(readFileSync(effectsPath, "utf8")).toBe("slow\n");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("lets two separate workers claim distinct jobs against the same SQLite file", async () => {
    const directory = mkdtempSync(join(tmpdir(), "multi-worker-test-"));
    const databasePath = join(directory, "jobs.sqlite");
    const effectsPath = join(directory, "effects.log");
    const database = trackDatabase(openDatabase(databasePath));
    const first = createJob(database, {
      type: "external",
      payload: { effectsPath, marker: "first", delayMs: 150 },
      maxAttempts: 3,
    });
    const second = createJob(database, {
      type: "external",
      payload: { effectsPath, marker: "second", delayMs: 150 },
      maxAttempts: 3,
    });
    const workers = [
      startWorker(databasePath, "delayed-effect", { TEST_LEASE_MS: "1000" }),
      startWorker(databasePath, "delayed-effect", { TEST_LEASE_MS: "1000" }),
    ];

    try {
      await Promise.all(workers.map((worker) => waitForMessage(worker, "done")));
      await Promise.all(workers.map(waitForExit));

      expect(getJob(database, first.job.id)?.status).toBe("succeeded");
      expect(getJob(database, second.job.id)?.status).toBe("succeeded");
      expect(getJob(database, first.job.id)?.attemptCount).toBe(1);
      expect(getJob(database, second.job.id)?.attemptCount).toBe(1);
      expect(readFileSync(effectsPath, "utf8").trim().split("\n").sort()).toEqual([
        "first",
        "second",
      ]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("persists jobs and idempotency across API process restarts", async () => {
    const directory = mkdtempSync(join(tmpdir(), "api-restart-test-"));
    const databasePath = join(directory, "jobs.sqlite");
    let api = startApi(databasePath);
    let secondApi: ChildProcess | undefined;

    try {
      const firstPort = await waitForApi(api);
      const firstResponse = await fetch(`http://127.0.0.1:${firstPort}/jobs`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          type: "external",
          payload: { marker: "persisted" },
          idempotencyKey: "restart-test",
        }),
      });
      expect(firstResponse.status).toBe(201);
      const firstJob = await firstResponse.json();

      api.kill("SIGTERM");
      await waitForExit(api);
      api = startApi(databasePath);
      const secondPort = await waitForApi(api);

      const retrieved = await fetch(`http://127.0.0.1:${secondPort}/jobs/${firstJob.id}`);
      expect(retrieved.status).toBe(200);
      expect(await retrieved.json()).toMatchObject({
        id: firstJob.id,
        status: "queued",
        idempotencyKey: "restart-test",
      });

      const duplicate = await fetch(`http://127.0.0.1:${secondPort}/jobs`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          type: "external",
          payload: { marker: "ignored" },
          idempotencyKey: "restart-test",
        }),
      });
      expect(duplicate.status).toBe(200);
      expect((await duplicate.json()).id).toBe(firstJob.id);

      secondApi = startApi(databasePath);
      const thirdPort = await waitForApi(secondApi);
      const concurrentPosts = await Promise.all(
        [secondPort, thirdPort].map((port, index) =>
          fetch(`http://127.0.0.1:${port}/jobs`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              type: "external",
              payload: { marker: `concurrent-${index}` },
              idempotencyKey: "concurrent-restart-test",
            }),
          }),
        ),
      );
      const concurrentJobs = await Promise.all(concurrentPosts.map((response) => response.json()));
      expect(concurrentPosts.map((response) => response.status).sort()).toEqual([200, 201]);
      expect(concurrentJobs[0].id).toBe(concurrentJobs[1].id);
    } finally {
      await stopChildProcesses();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("moves an exhausted worker failure into the API-visible Dead Letter Queue", async () => {
    const directory = mkdtempSync(join(tmpdir(), "dead-letter-test-"));
    const databasePath = join(directory, "jobs.sqlite");
    const effectsPath = join(directory, "unused-effects.log");
    const database = trackDatabase(openDatabase(databasePath));
    const created = createJob(database, {
      type: "external",
      payload: { effectsPath, marker: "will-fail" },
      maxAttempts: 1,
    });
    const worker = startWorker(databasePath, "fail");
    const api = startApi(databasePath);

    try {
      await waitForMessage(worker, "done");
      await waitForExit(worker);
      expect(getJob(database, created.job.id)).toMatchObject({
        status: "dead",
        attemptCount: 1,
        lastError: "intentional integration-test failure",
      });

      const port = await waitForApi(api);
      const response = await fetch(`http://127.0.0.1:${port}/jobs?status=dead`);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject([
        {
          id: created.job.id,
          status: "dead",
          lastError: "intentional integration-test failure",
          attemptCount: 1,
          maxAttempts: 1,
        },
      ]);
    } finally {
      await stopChildProcesses();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("shows a reclaimed worker can still perform a late external side effect", async () => {
    const directory = mkdtempSync(join(tmpdir(), "stale-side-effect-test-"));
    const databasePath = join(directory, "jobs.sqlite");
    const effectsPath = join(directory, "effects.log");
    const database = trackDatabase(openDatabase(databasePath));
    const now = 10_000;
    const runtime = {
      ...defaultJobRuntime,
      now: () => now,
      random: () => 0,
    };
    const created = createJob(
      database,
      {
        type: "external",
        payload: { effectsPath, marker: "stale" },
        maxAttempts: 3,
      },
      runtime,
    );
    const staleWorker = startWorker(databasePath, "gated-effect", {
      TEST_LEASE_MS: "100",
      TEST_NOW: String(now),
    });

    try {
      await waitForMessage(staleWorker, "handler-started");
      staleWorker.send({ event: "advance-clock", now: now + 101 });
      await waitForMessage(staleWorker, "worker-error");

      const replacementWorker = startWorker(databasePath, "effect", {
        TEST_LEASE_MS: "100",
        TEST_NOW: String(now + 101),
        TEST_RANDOM: "0",
        TEST_MARKER: "replacement",
      });
      await waitForMessage(replacementWorker, "done");
      await waitForExit(replacementWorker);
      expect(getJob(database, created.job.id)?.status).toBe("succeeded");

      staleWorker.send({ event: "release-handler" });
      await waitForMessage(staleWorker, "done");
      await waitForExit(staleWorker);

      expect(readFileSync(effectsPath, "utf8")).toBe("replacement\nstale\n");
      expect(getJob(database, created.job.id)).toMatchObject({
        status: "succeeded",
        attemptCount: 2,
      });
    } finally {
      await stopChildProcesses();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

function trackDatabase(database: DatabaseSync): DatabaseSync {
  databases.add(database);
  return database;
}

function startWorker(
  databasePath: string,
  mode: string,
  variables: Record<string, string> = {},
): ChildProcess {
  const child = fork(workerFixturePath, [mode], {
    execArgv: [],
    env: { ...process.env, TEST_DATABASE_PATH: databasePath, ...variables },
    stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  children.add(child);
  return child;
}

function startApi(databasePath: string): ChildProcess {
  const child = fork(apiFixturePath, [], {
    execArgv: [],
    env: { ...process.env, TEST_DATABASE_PATH: databasePath },
    stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  children.add(child);
  return child;
}

function waitForApi(child: ChildProcess): Promise<number> {
  return waitForMessage(child, "listening").then((message) => Number(message.port));
}

function waitForMessage(
  child: ChildProcess,
  event: string,
  timeoutMs = 5_000,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error(`Timed out waiting for child event "${event}"`));
    }, timeoutMs);

    const onMessage = (message: unknown) => {
      if (
        typeof message === "object" &&
        message !== null &&
        "event" in message &&
        message.event === event
      ) {
        cleanup();
        resolve(message as Record<string, unknown>);
      }
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      cleanup();
      reject(new Error(`Child exited before "${event}" (code=${code}, signal=${signal})`));
    };
    const cleanup = () => {
      clearTimeout(timeout);
      child.off("message", onMessage);
      child.off("exit", onExit);
    };

    child.on("message", onMessage);
    child.once("exit", onExit);
  });
}

function waitForExit(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    child.once("exit", () => resolve());
  });
}

async function waitUntil(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (condition()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Condition was not met before the deadline");
}

async function stopChildProcesses(): Promise<void> {
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
    await waitForExit(child);
  }
}
