import type { DatabaseSync } from "node:sqlite";

interface Migration {
  version: number;
  name: string;
  sql: string;
}

const migrations: Migration[] = [
  {
    version: 1,
    name: "create_jobs",
    sql: `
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
          OR
          (status <> 'running' AND lease_token IS NULL AND lease_expires_at IS NULL)
        )
      );

      CREATE INDEX jobs_due_idx ON jobs (status, run_at);
      CREATE INDEX jobs_lease_expiry_idx ON jobs (status, lease_expires_at);
    `,
  },
  {
    version: 2,
    name: "enable_job_processing",
    sql: `
      CREATE TABLE jobs_new (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        payload TEXT NOT NULL CHECK (json_valid(payload)),
        status TEXT NOT NULL DEFAULT 'queued'
          CHECK (status IN ('queued', 'running', 'succeeded', 'failed', 'dead')),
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
          (status = 'running' AND (
            (lease_token IS NULL AND lease_expires_at IS NULL)
            OR (lease_token IS NOT NULL AND lease_expires_at IS NOT NULL)
          ))
          OR
          (status <> 'running' AND lease_token IS NULL AND lease_expires_at IS NULL)
        )
      );

      INSERT INTO jobs_new (
        id, type, payload, status, idempotency_key, attempt_count, max_attempts,
        run_at, lease_token, lease_expires_at, last_error, created_at, updated_at
      )
      SELECT
        id, type, payload, status, idempotency_key, attempt_count, max_attempts,
        run_at, lease_token, lease_expires_at, last_error, created_at, updated_at
      FROM jobs;

      DROP TABLE jobs;
      ALTER TABLE jobs_new RENAME TO jobs;
      CREATE INDEX jobs_due_idx ON jobs (status, run_at);
      CREATE INDEX jobs_lease_expiry_idx ON jobs (status, lease_expires_at);
    `,
  },
  {
    version: 3,
    name: "add_lease_token_uniqueness_and_recover_legacy_jobs",
    sql: `
      UPDATE jobs
      SET status = CASE
            WHEN attempt_count >= max_attempts THEN 'dead'
            ELSE 'queued'
          END,
          run_at = 0,
          lease_token = NULL,
          lease_expires_at = NULL,
          last_error = COALESCE(last_error, 'Recovered job without a lease during migration'),
          updated_at = created_at
      WHERE status = 'running'
        AND lease_token IS NULL
        AND lease_expires_at IS NULL;

      CREATE UNIQUE INDEX jobs_lease_token_uidx
        ON jobs (lease_token)
        WHERE lease_token IS NOT NULL;
    `,
  },
];

export function runMigrations(database: DatabaseSync): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at INTEGER NOT NULL
    );
  `);

  for (const migration of migrations) {
    database.exec("BEGIN IMMEDIATE");
    try {
      const applied = database
        .prepare("SELECT 1 AS applied FROM schema_migrations WHERE version = ?")
        .get(migration.version);
      if (applied) {
        database.exec("COMMIT");
        continue;
      }

      database.exec(migration.sql);
      database
        .prepare("INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)")
        .run(migration.version, migration.name, Date.now());
      database.exec("COMMIT");
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
  }
}
