import express from "express";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { createJob, getJob, listJobs } from "./jobs/repository.ts";
import { jobStatusSchema, jsonValueSchema } from "./jobs/types.ts";

const createJobRequestSchema = z
  .object({
    type: z.string().trim().min(1).max(100),
    payload: jsonValueSchema,
    idempotencyKey: z.string().trim().min(1).max(200).optional(),
    maxAttempts: z.number().int().min(1).max(100).default(5),
  })
  .strict();

const listJobsQuerySchema = z.object({
  status: jobStatusSchema.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(100),
});

export function createApp(database: DatabaseSync): express.Express {
  const app = express();
  app.use(express.json({ limit: "1mb" }));

  app.get("/health", (_request, response) => {
    database.prepare("SELECT 1").get();
    response.status(200).json({ status: "ok", database: "ok" });
  });

  app.post("/jobs", (request, response) => {
    const parsed = createJobRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({
        error: "Invalid job request",
        details: z.treeifyError(parsed.error),
      });
      return;
    }

    const result = createJob(database, parsed.data);
    response.status(result.created ? 201 : 200).json(result.job);
  });

  app.get("/jobs", (request, response) => {
    const parsed = listJobsQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      response.status(400).json({
        error: "Invalid job query",
        details: z.treeifyError(parsed.error),
      });
      return;
    }

    response
      .status(200)
      .json(listJobs(database, parsed.data.status, parsed.data.limit));
  });

  app.get("/jobs/:id", (request, response) => {
    const job = getJob(database, request.params.id);
    if (!job) {
      response.status(404).json({ error: "Job not found" });
      return;
    }

    response.status(200).json(job);
  });

  return app;
}
