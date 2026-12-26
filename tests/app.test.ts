import { afterEach, describe, expect, it } from "vitest";
import request from "supertest";
import type { DatabaseSync } from "node:sqlite";
import { createApp } from "../src/app.ts";
import { openDatabase } from "../src/db/database.ts";
import { runMigrations } from "../src/db/migrations.ts";

describe("API foundation", () => {
  let database: DatabaseSync | undefined;

  afterEach(() => {
    database?.close();
    database = undefined;
  });

  it("reports healthy only after confirming the database is reachable", async () => {
    database = openDatabase(":memory:");

    const response = await request(createApp(database)).get("/health");

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ status: "ok", database: "ok" });
  });

  it("applies all migrations once and creates the jobs indexes", () => {
    database = openDatabase(":memory:");
    const before = database.prepare("SELECT COUNT(*) AS count FROM schema_migrations").get();

    expect(before?.count).toBe(3);
    expect(() => database?.prepare("SELECT * FROM jobs").all()).not.toThrow();
    const indexes = database
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'jobs'")
      .all()
      .map((row) => row.name);
    expect(indexes).toContain("jobs_due_idx");
    expect(indexes).toContain("jobs_lease_expiry_idx");
    expect(indexes).toContain("jobs_lease_token_uidx");

    runMigrations(database);
    const after = database.prepare("SELECT COUNT(*) AS count FROM schema_migrations").get();
    expect(after?.count).toBe(3);
  });

  it("accepts a valid job and allows its status to be retrieved", async () => {
    database = openDatabase(":memory:");
    const app = createApp(database);

    const created = await request(app)
      .post("/jobs")
      .send({ type: "log", payload: { message: "hello" } });

    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      type: "log",
      payload: { message: "hello" },
      status: "queued",
    });

    const retrieved = await request(app).get(`/jobs/${created.body.id}`);
    expect(retrieved.status).toBe(200);
    expect(retrieved.body).toEqual(created.body);
  });

  it("rejects malformed job requests and returns 404 for unknown ids", async () => {
    database = openDatabase(":memory:");
    const app = createApp(database);

    const invalid = await request(app).post("/jobs").send({ type: "", payload: undefined });
    const missing = await request(app).get("/jobs/not-a-job");

    expect(invalid.status).toBe(400);
    expect(missing.status).toBe(404);
  });

  it("returns an existing job for duplicate idempotency keys and lists dead jobs", async () => {
    database = openDatabase(":memory:");
    const app = createApp(database);
    const first = await request(app)
      .post("/jobs")
      .send({
        type: "log",
        payload: { message: "first" },
        idempotencyKey: "client-request-42",
        maxAttempts: 2,
      });
    const duplicate = await request(app)
      .post("/jobs")
      .send({
        type: "log",
        payload: { message: "different payload" },
        idempotencyKey: "client-request-42",
        maxAttempts: 5,
      });

    expect(first.status).toBe(201);
    expect(duplicate.status).toBe(200);
    expect(duplicate.body.id).toBe(first.body.id);
    expect(duplicate.body.payload).toEqual({ message: "first" });
    expect(database.prepare("SELECT COUNT(*) AS count FROM jobs").get()?.count).toBe(1);

    database
      .prepare("UPDATE jobs SET status = 'dead', attempt_count = 2, last_error = 'final failure' WHERE id = ?")
      .run(first.body.id);
    const deadJobs = await request(app).get("/jobs?status=dead");

    expect(deadJobs.status).toBe(200);
    expect(deadJobs.body).toHaveLength(1);
    expect(deadJobs.body[0]).toMatchObject({
      id: first.body.id,
      status: "dead",
      attemptCount: 2,
      maxAttempts: 2,
      lastError: "final failure",
    });
  });
});
