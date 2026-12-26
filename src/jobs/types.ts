import { z } from "zod";

export const jsonValueSchema = z.json();
export type JsonValue = z.infer<typeof jsonValueSchema>;

export const jobStatusSchema = z.enum([
  "queued",
  "running",
  "succeeded",
  "failed",
  "dead",
]);
export type JobStatus = z.infer<typeof jobStatusSchema>;

export interface Job {
  id: string;
  type: string;
  payload: JsonValue;
  status: JobStatus;
  idempotencyKey: string | null;
  attemptCount: number;
  maxAttempts: number;
  runAt: number;
  leaseExpiresAt: number | null;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface ClaimedJob {
  id: string;
  type: string;
  payload: JsonValue;
  leaseToken: string;
}
