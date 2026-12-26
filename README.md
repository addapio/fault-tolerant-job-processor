# Fault-Tolerant Job Processing Service

An Express API and a separate SQLite-backed worker process accept and execute
persistent jobs. The worker atomically claims queued jobs and records terminal
success or failure.

## Architecture

The service separates job submission from job execution. The Express API
validates and persists incoming jobs, while an independent worker claims
and processes them using the shared SQLite database.

![Fault-Tolerant Job Processing Architecture](docs/architecture.png)

### Key design decisions

- **Independent worker:** Job execution is separated from the HTTP API.
- **Atomic job claims:** Database transactions prevent competing workers
  from claiming the same available job.
- **Lease-based recovery:** Expired jobs can be recovered after worker failure.
- **Idempotency:** Submission keys prevent duplicate job creation.
- **Retry handling:** Failed jobs are retried with capped exponential backoff
  and jitter, then moved to the Dead Letter Queue when attempts are exhausted.

See RELIABILITY_EVALUATION.md for the tests, experiments, and known limitations.

## Requirements

- Node.js 26.15.1 or later
- npm

SQLite uses Node's built-in `node:sqlite` module, so no separate SQLite service or
native database package is needed.

## Run with Docker Compose

Install Docker Desktop (or another Docker Engine with Compose), then build and
start the API and worker:

```sh
docker compose build
docker compose up -d
docker compose ps
```

The API is published on `http://localhost:3000` by default. Set `PORT` in the
project `.env` file to change the host port; the container continues to listen
on port `3000`. Compose builds the TypeScript production output into the image.
Both services run as the non-root `node` user and mount the named `jobs-data`
volume at `/app/data`, using `/app/data/jobs.sqlite` for the shared database.
The API becomes healthy only after its database is open; the worker waits for
that health check before starting. Migrations are transactional and versioned,
so the API applies them before the worker starts and a later worker startup
rechecks the applied versions safely.

Submit a job and inspect its state:

```sh
curl -X POST http://localhost:3000/jobs \
  -H 'content-type: application/json' \
  -d '{"type":"log","payload":{"message":"hello from Compose"},"idempotencyKey":"compose-demo"}'
curl http://localhost:3000/jobs/JOB_ID
docker compose logs -f worker
```

Replace `JOB_ID` with the ID returned by the POST. To restart the stack while
keeping queued and completed jobs, stop and start the services without removing
the named volume:

```sh
docker compose down
docker compose up -d
```

`docker compose down -v` removes the database volume and permanently deletes
the stored jobs. Use it only when you intend to discard the data.

Stop the containers gracefully with `docker compose stop` or `docker compose
down`. Compose sends `SIGTERM`; the API closes its HTTP server and database,
while the worker finishes its current handler before closing its database
connection. The worker has a 45-second grace period; work that outlives that
period may be terminated and later recovered by its lease.

## Run locally

```sh
npm install
cp .env.example .env
npm run dev
```

The API listens on port `3000` by default. `GET /health` checks that the API can
query its database. `DATABASE_PATH` defaults to `./data/jobs.sqlite`; its parent
directory is created automatically.

Run the API and worker in separate terminals:

```sh
npm run dev
npm run worker
```

Submit a job with `POST /jobs` using a JSON body such as
`{"type":"log","payload":{"message":"hello"},"idempotencyKey":"request-42"}`.
The `log` handler writes the message to the worker's stdout. An optional
`maxAttempts` field defaults to `5`. Reusing an idempotency key returns the
original job. `GET /jobs/:id` returns one job, while `GET /jobs?status=dead`
lists terminal jobs in the Dead Letter Queue (up to 100).

Worker claims have a 30-second lease, renewed every 10 seconds while an
asynchronous handler runs. Expired claims are recovered and retried while
attempts remain. Retry delays use capped exponential full jitter, with a
1-second base and 60-second cap. Jobs that exhaust their attempt limit enter
the `dead` state with their last error and attempt details available through
the API.

Processing is **at-least-once**, not exactly-once: failed or expired attempts
are delivered again while retries remain, so a handler may run more than once.
A handler can perform an external side effect and then lose its lease, or the
worker can crash before recording success; a later attempt may repeat that
effect. Because retries are capped, a job can also reach `dead` without a
successful execution (for example, repeated crashes immediately after claim).
The submission idempotency key prevents duplicate job creation, but does not
make handler side effects exactly-once. Handlers should be idempotent or use
the downstream service's idempotency support where possible.

## Verify

```sh
npm test
npm run typecheck
npm run build
```

Migrations are tracked in `schema_migrations`. New schema changes should be
added as a new, incrementing migration rather than editing an already-applied
migration. SQLite serializes writers, so this design is intended for a small
number of worker processes sharing one local database file, not a multi-host
queue.
