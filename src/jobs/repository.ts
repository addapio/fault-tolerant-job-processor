import { randomUUID } from "node:crypto";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { withImmediateTransaction } from "../db/transactions.ts";
import { defaultJobRuntime, retryDelayMs, type JobRuntime } from "./runtime.ts";
import { jobStatusSchema, jsonValueSchema, type ClaimedJob, type Job, type JobStatus, type JsonValue } from "./types.ts";

type JobRow = Record<string, SQLOutputValue>;

export interface CreateJobInput {
  type: string;
  payload: JsonValue;
  idempotencyKey?: string;
  maxAttempts: number;
}

export interface CreateJobResult {
  job: Job;
  created: boolean;
}

export type JobFailureOutcome = "retry_scheduled" | "dead" | "lease_lost";

export interface LeaseRecoveryResult {
  requeued: number;
  deadLettered: number;
}

const recoveryBatchSize = 100;

function decodePayload(value: SQLOutputValue): JsonValue {
  return jsonValueSchema.parse(JSON.parse(String(value)));
}

function decodeJob(row: JobRow): Job {
  return {
    id: String(row.id),
    type: String(row.type),
    payload: decodePayload(row.payload),
    status: jobStatusSchema.parse(row.status),
    idempotencyKey: row.idempotency_key === null ? null : String(row.idempotency_key),
    attemptCount: Number(row.attempt_count),
    maxAttempts: Number(row.max_attempts),
    runAt: Number(row.run_at),
    leaseExpiresAt: row.lease_expires_at === null ? null : Number(row.lease_expires_at),
    lastError: row.last_error === null ? null : String(row.last_error),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function createJob(
  database: DatabaseSync,
  input: CreateJobInput,
  runtime: JobRuntime = defaultJobRuntime,
): CreateJobResult {
  return withImmediateTransaction(database, () => {
    if (input.idempotencyKey) {
      const existing = database
        .prepare("SELECT * FROM jobs WHERE idempotency_key = ?")
        .get(input.idempotencyKey);
      if (existing) {
        return { job: decodeJob(existing), created: false };
      }
    }

    const id = randomUUID();
    const now = runtime.now();
    database
      .prepare(
        `INSERT INTO jobs (
          id, type, payload, status, idempotency_key, attempt_count, max_attempts,
          run_at, created_at, updated_at
        ) VALUES (?, ?, ?, 'queued', ?, 0, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.type,
        JSON.stringify(input.payload),
        input.idempotencyKey ?? null,
        input.maxAttempts,
        now,
        now,
        now,
      );

    return {
      created: true,
      job: {
        id,
        type: input.type,
        payload: input.payload,
        status: "queued",
        idempotencyKey: input.idempotencyKey ?? null,
        attemptCount: 0,
        maxAttempts: input.maxAttempts,
        runAt: now,
        leaseExpiresAt: null,
        lastError: null,
        createdAt: now,
        updatedAt: now,
      },
    };
  });
}

export function getJob(database: DatabaseSync, id: string): Job | null {
  const row = database.prepare("SELECT * FROM jobs WHERE id = ?").get(id);
  return row ? decodeJob(row) : null;
}

export function listJobs(
  database: DatabaseSync,
  status: JobStatus | undefined,
  limit: number,
): Job[] {
  const rows = status
    ? database
        .prepare("SELECT * FROM jobs WHERE status = ? ORDER BY created_at DESC, id LIMIT ?")
        .all(status, limit)
    : database
        .prepare("SELECT * FROM jobs ORDER BY created_at DESC, id LIMIT ?")
        .all(limit);

  return rows.map(decodeJob);
}

export function claimNextJob(
  database: DatabaseSync,
  runtime: JobRuntime = defaultJobRuntime,
): ClaimedJob | null {
  return withImmediateTransaction(database, () => {
    const now = runtime.now();
    const row = database
      .prepare(
        `SELECT id, type, payload
         FROM jobs
         WHERE status = 'queued' AND run_at <= ?
         ORDER BY run_at, created_at, id
         LIMIT 1`,
      )
      .get(now);

    if (!row) {
      return null;
    }

    const leaseToken = randomUUID();
    const update = database
      .prepare(
        `UPDATE jobs
         SET status = 'running',
             attempt_count = attempt_count + 1,
             lease_token = ?,
             lease_expires_at = ?,
             updated_at = ?
         WHERE id = ? AND status = 'queued' AND run_at <= ?`,
      )
      .run(leaseToken, now + runtime.leaseDurationMs, now, String(row.id), now);

    if (Number(update.changes) !== 1) {
      throw new Error(`Unable to claim selected job ${String(row.id)}`);
    }

    return {
      id: String(row.id),
      type: String(row.type),
      payload: decodePayload(row.payload),
      leaseToken,
    };
  });
}

export function renewJobLease(
  database: DatabaseSync,
  id: string,
  leaseToken: string,
  runtime: JobRuntime = defaultJobRuntime,
): boolean {
  return withImmediateTransaction(database, () => {
    const now = runtime.now();
    const result = database
      .prepare(
        `UPDATE jobs
         SET lease_expires_at = ?, updated_at = ?
         WHERE id = ? AND status = 'running'
           AND lease_token = ? AND lease_expires_at > ?`,
      )
      .run(now + runtime.leaseDurationMs, now, id, leaseToken, now);

    return Number(result.changes) === 1;
  });
}

export function completeJob(
  database: DatabaseSync,
  id: string,
  leaseToken: string,
  runtime: JobRuntime = defaultJobRuntime,
): boolean {
  return withImmediateTransaction(database, () => {
    const now = runtime.now();
    const result = database
      .prepare(
        `UPDATE jobs
         SET status = 'succeeded', lease_token = NULL, lease_expires_at = NULL,
             last_error = NULL, updated_at = ?
         WHERE id = ? AND status = 'running'
           AND lease_token = ? AND lease_expires_at > ?`,
      )
      .run(now, id, leaseToken, now);

    return Number(result.changes) === 1;
  });
}

export function failJob(
  database: DatabaseSync,
  id: string,
  leaseToken: string,
  error: string,
  runtime: JobRuntime = defaultJobRuntime,
): JobFailureOutcome {
  return withImmediateTransaction(database, () => {
    const now = runtime.now();
    const row = database
      .prepare(
        `SELECT attempt_count, max_attempts
         FROM jobs
         WHERE id = ? AND status = 'running'
           AND lease_token = ? AND lease_expires_at > ?`,
      )
      .get(id, leaseToken, now);

    if (!row) {
      return "lease_lost";
    }

    const attemptCount = Number(row.attempt_count);
    const maxAttempts = Number(row.max_attempts);
    const exhausted = attemptCount >= maxAttempts;
    const nextStatus = exhausted ? "dead" : "queued";
    const runAt = exhausted ? now : now + retryDelayMs(attemptCount, runtime);
    const result = database
      .prepare(
        `UPDATE jobs
         SET status = ?, last_error = ?, run_at = ?,
             lease_token = NULL, lease_expires_at = NULL, updated_at = ?
         WHERE id = ? AND status = 'running'
           AND lease_token = ? AND lease_expires_at > ?`,
      )
      .run(nextStatus, error, runAt, now, id, leaseToken, now);

    if (Number(result.changes) !== 1) {
      return "lease_lost";
    }

    return exhausted ? "dead" : "retry_scheduled";
  });
}

export function recoverExpiredLeases(
  database: DatabaseSync,
  runtime: JobRuntime = defaultJobRuntime,
): LeaseRecoveryResult {
  const hasExpiredLease = database
    .prepare(
      `SELECT 1 AS expired
       FROM jobs
       WHERE status = 'running' AND lease_expires_at <= ?
       LIMIT 1`,
    )
    .get(runtime.now());

  if (!hasExpiredLease) {
    return { requeued: 0, deadLettered: 0 };
  }

  return withImmediateTransaction(database, () => {
    const now = runtime.now();
    const expiredJobs = database
      .prepare(
        `SELECT id, attempt_count, max_attempts
         FROM jobs
         WHERE status = 'running' AND lease_expires_at <= ?
         ORDER BY lease_expires_at, id
         LIMIT ?`,
      )
      .all(now, recoveryBatchSize);
    const result: LeaseRecoveryResult = { requeued: 0, deadLettered: 0 };

    for (const job of expiredJobs) {
      const attemptCount = Number(job.attempt_count);
      const exhausted = attemptCount >= Number(job.max_attempts);
      const nextStatus = exhausted ? "dead" : "queued";
      const runAt = exhausted ? now : now + retryDelayMs(attemptCount, runtime);
      const update = database
        .prepare(
          `UPDATE jobs
           SET status = ?, run_at = ?, last_error = 'Processing lease expired',
               lease_token = NULL, lease_expires_at = NULL, updated_at = ?
           WHERE id = ? AND status = 'running' AND lease_expires_at <= ?`,
        )
        .run(nextStatus, runAt, now, String(job.id), now);

      if (Number(update.changes) === 1) {
        if (exhausted) {
          result.deadLettered += 1;
        } else {
          result.requeued += 1;
        }
      }
    }

    return result;
  });
}
