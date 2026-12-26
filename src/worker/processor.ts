import type { DatabaseSync } from "node:sqlite";
import {
  claimNextJob,
  completeJob,
  failJob,
  recoverExpiredLeases,
  renewJobLease,
} from "../jobs/repository.ts";
import { defaultJobRuntime, type JobRuntime } from "../jobs/runtime.ts";
import type { JobHandler } from "./handlers.ts";

export async function processNextJob(
  database: DatabaseSync,
  handlers: ReadonlyMap<string, JobHandler>,
  reportError: (jobId: string, error: string) => void = (jobId, error) => {
    console.error(`Job ${jobId} failed: ${error}`);
  },
  runtime: JobRuntime = defaultJobRuntime,
): Promise<boolean> {
  recoverExpiredLeases(database, runtime);
  const job = claimNextJob(database, runtime);
  if (!job) {
    return false;
  }

  let leaseLost = false;
  const renewalTimer = setInterval(() => {
    try {
      if (!renewJobLease(database, job.id, job.leaseToken, runtime)) {
        leaseLost = true;
        clearInterval(renewalTimer);
        reportError(job.id, "Lease lost before handler completed");
      }
    } catch (error) {
      leaseLost = true;
      clearInterval(renewalTimer);
      reportError(
        job.id,
        `Lease renewal failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }, Math.max(1, Math.floor(runtime.leaseDurationMs / 3)));

  let handlerFailed = false;
  let handlerError = "";
  try {
    const handler = handlers.get(job.type);
    if (!handler) {
      throw new Error(`No handler registered for job type "${job.type}"`);
    }

    await handler(job.payload);
  } catch (error) {
    handlerFailed = true;
    handlerError = error instanceof Error ? error.message : String(error);
  } finally {
    clearInterval(renewalTimer);
  }

  if (leaseLost) {
    return true;
  }

  if (handlerFailed) {
    const outcome = failJob(database, job.id, job.leaseToken, handlerError, runtime);
    reportError(
      job.id,
      outcome === "lease_lost" ? "Lease lost before failure could be recorded" : handlerError,
    );
    return true;
  }

  if (!completeJob(database, job.id, job.leaseToken, runtime)) {
    reportError(job.id, "Lease lost before completion could be recorded");
  }
  return true;
}
