import { describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { openDatabase } from "../src/db/database.ts";
import { runMigrations } from "../src/db/migrations.ts";
import { createJob, getJob } from "../src/jobs/repository.ts";

describe("database migrations", () => {
  it("preserves existing foundation jobs and permits processing without leases", () => {
    const database = new DatabaseSync(":memory:");

    try {
      database.exec(`
        CREATE TABLE schema_migrations (
          version INTEGER PRIMARY KEY,
          name TEXT NOT NULL,
          applied_at INTEGER NOT NULL
        );
        INSERT INTO schema_migrations VALUES (1, 'create_jobs', 1);

        CREATE TABLE jobs (
          id TEXT PRIMARY KEY,
          type TEXT NOT NULL,
          payload TEXT NOT NULL CHECK (json_valid(payload)),
          status TEXT NOT NULL DEFAULT 'queued'
            CHECK (status IN ('queued', 'running', 'succeeded', 'dead')),
          idempotency_key TEXT UNIQUE,
          attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
          max_attempts INTEGER NOT NULL DEFAULT 5 CHECK (max_attempts > 0),
          run_at INTEGER NOT NULL,
          lease_token TEXT,
          lease_expires_at INTEGER,
          last_error TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          CHECK (
            (status = 'running' AND lease_token IS NOT NULL AND lease_expires_at IS NOT NULL)
            OR (status <> 'running' AND lease_token IS NULL AND lease_expires_at IS NULL)
          )
        );
        CREATE INDEX jobs_due_idx ON jobs (status, run_at);
        CREATE INDEX jobs_lease_expiry_idx ON jobs (status, lease_expires_at);
        INSERT INTO jobs (id, type, payload, run_at, created_at, updated_at)
        VALUES ('existing-job', 'log', '{"message":"keep me"}', 1, 1, 1);
      `);

      runMigrations(database);

      const saved = database.prepare("SELECT id, payload, status FROM jobs WHERE id = ?").get("existing-job");
      expect(saved).toEqual({
        id: "existing-job",
        payload: '{"message":"keep me"}',
        status: "queued",
      });

      expect(() =>
        database
          .prepare(
            `INSERT INTO jobs (id, type, payload, status, run_at, created_at, updated_at)
             VALUES ('active-job', 'log', '{}', 'running', 2, 2, 2)`,
          )
          .run(),
      ).not.toThrow();
      expect(
        database.prepare("SELECT version FROM schema_migrations ORDER BY version").all(),
      ).toEqual([{ version: 1 }, { version: 2 }, { version: 3 }]);
    } finally {
      database.close();
    }
  });

  it("requeues a running job left by the pre-lease worker version", () => {
    const database = openDatabase(":memory:");

    try {
      const { job } = createJob(database, {
        type: "log",
        payload: { message: "legacy" },
        maxAttempts: 3,
      });
      database.exec("DROP INDEX jobs_lease_token_uidx");
      database.prepare("DELETE FROM schema_migrations WHERE version = 3").run();
      database
        .prepare("UPDATE jobs SET status = 'running', attempt_count = 1 WHERE id = ?")
        .run(job.id);

      runMigrations(database);

      expect(getJob(database, job.id)).toMatchObject({
        status: "queued",
        attemptCount: 1,
        runAt: 0,
        lastError: "Recovered job without a lease during migration",
      });
    } finally {
      database.close();
    }
  });
});
