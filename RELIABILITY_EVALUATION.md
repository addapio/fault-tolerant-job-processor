# Reliability Evaluation — Milestone 3

## Scope and method

The production implementation was inspected and left unchanged during this
evaluation. The existing worker tests exercise repository and processor
functions, but most previously used in-memory databases and did not terminate a
real worker process. New integration tests use separate Node.js child processes
and temporary file-backed SQLite databases. One test uses an injectable clock
to force lease loss deterministically.

Run the evaluation with:

```sh
npm test
npx vitest run tests/reliability.integration.test.ts
```

The production worker logic under test is `processNextJob` in
`src/worker/processor.ts`. Process-level fixtures are in
`tests/fixtures/reliability-worker.ts` and `tests/fixtures/api-process.ts`.

## Experiments

| Area | Failure scenario and expected behavior | Reproduction | Actual result |
|---|---|---|---|
| Worker crash recovery | Kill a worker after its claim commits and while its handler is active. The row should remain `running` until lease expiry; another worker should recover and process it if attempts remain. | `recovers a job after a worker process is killed during its handler` in `tests/reliability.integration.test.ts`. The test sends `SIGKILL`, waits for the stored expiration, and starts a replacement process. | **Passed.** The row remained `running` after the kill. The replacement recovered it, ran the handler, and marked it `succeeded` on attempt 2. |
| Multiple workers | Two worker processes share a SQLite file containing two different queued jobs; each should claim one. Separately, race two workers for the same single job and expect one claimant. | `lets two separate workers claim distinct jobs against the same SQLite file` in `tests/reliability.integration.test.ts` uses child processes and two jobs. `allows only one concurrent worker to claim a queued job` in `tests/worker.test.ts` races two worker threads for one row. | **Passed within those scopes.** The child processes completed distinct jobs once, and the worker-thread single-row race had one claimant. A same-single-job race between two child processes was not directly tested. |
| Lease expiry and renewal | A handler runs longer than its lease. Renewal should extend the expiration; an unrenewed expired lease should be recovered. | `renews a lease in a real worker process during work longer than the lease` in `tests/reliability.integration.test.ts`; crash recovery also exercises expiration and requeue. | **Passed.** The real child’s expiration advanced while its handler ran longer than the original 300 ms lease, and it completed successfully. An unrenewed claim was recovered after expiry in the crash test. |
| Stale worker after reclamation | Let worker A lose its lease, let worker B reclaim and complete the job, then allow A’s handler to continue. A’s stale token must not authorize a database update; the lease cannot itself prevent an external action. | `shows a reclaimed worker can still perform a late external side effect` in `tests/reliability.integration.test.ts` runs two real child processes and advances an injected clock past A’s lease. B completes before A is released. The handler effect is a local file append, not a call to an external service. | **Side-effect isolation did not hold.** The file contained both `replacement` and `stale`: A continued and appended after lease loss and after B completed. The integration test observes the final row reflecting B’s success; it does not make A attempt a stale completion after noticing lease loss. Separately, `renews leases and rejects stale tokens after a job is reclaimed` in `tests/worker.test.ts` directly verifies that stale-token renew, fail, and complete calls are rejected. |
| Retry and backoff | A failed attempt should persist a future `run_at`, remain unclaimable before then, and use an increasing delay ceiling capped with jitter. | `schedules handler failures with capped exponential backoff and jitter` in `tests/worker.test.ts` injects clock and random values and exercises scheduling/claim timing. `doubles the delay ceiling and caps it before applying full jitter` in `tests/runtime.test.ts` checks the delay calculation with deterministic randomness. Neither is a real-time child-process retry test. | **Passed at unit level.** With a 100 ms base and random value `0.25`, attempt 1 persisted +25 ms and was not claimable early. The pure delay calculation returned 25, 50, 125, and 125 ms for the tested attempts, demonstrating the increasing ceiling and cap. Later retry times were calculated, not observed as elapsed wall-clock process retries. |
| Dead Letter Queue | A job whose attempt limit is exhausted should enter terminal `dead` state and remain inspectable through the API. | `schedules handler failures...` and `moves an expired final attempt to the Dead Letter Queue` in `tests/worker.test.ts`; `moves an exhausted worker failure into the API-visible Dead Letter Queue` in `tests/reliability.integration.test.ts`. | **Passed.** Exhausted handler and expired-lease attempts became `dead`; the API returned the job’s last error, attempt count, and limit from `GET /jobs?status=dead`. |
| Persistence across restart | Submit through an API process, stop it gracefully with `SIGTERM`, restart it against the same database file, and retrieve the original job. | `persists jobs and idempotency across API process restarts` in `tests/reliability.integration.test.ts`. | **Passed for graceful restart.** The job remained available after the API process handled `SIGTERM` and restarted with the same SQLite file. Abrupt API termination was not tested. |
| Duplicate submission/idempotency | Submit a repeated key, including requests sent through different API processes. The existing job should be returned rather than creating a second ID. | The API-restart test submits a duplicate after restart and sends concurrent requests through two API processes using `Promise.all`. `returns an existing job...` in `tests/app.test.ts` covers replay in-process. | **Passed for the tested requests.** Replays returned the original ID; the two-process submissions returned one `201` and one `200` with the same ID. The test does not synchronize the processes at the exact database insert point, so it is not a guaranteed simultaneous-insert interleaving. |

## Key observed limitation: leases do not stop side effects

The lease token protects database state transitions: `completeJob`, `failJob`,
and `renewJobLease` require the current unexpired token. Direct rejection of
stale-token calls is covered by a unit test. The process-level test separately
shows that token validation is not a lock on an external system: it used real
child processes, a controllable clock to trigger lease loss, and local file
appends as the observable side effect. In `src/worker/processor.ts`, lease loss
sets `leaseLost`, but the processor continues awaiting the handler. There is no
cancellation signal or fencing token passed to the handler. The stale handler
therefore appended after the replacement worker had completed.

Therefore this system does **not** provide exactly-once side effects. Lease
validation alone cannot undo or prevent an action already issued by a handler.
Handlers that call external services need their own idempotency key or a
downstream fencing/conditional-write mechanism. Processing attempts may be
repeated while retries remain, but at-least-once attempts do not guarantee
successful completion: a job can reach `dead` after its finite attempt limit,
including after repeated crashes immediately after claim.

## Remaining limitations

- The tests use local child processes and temporary SQLite files. They do not
  simulate machine power loss, disk corruption, or filesystem failure.
- The lease clock is wall-clock time. Large system-clock jumps can alter
  expiration and retry timing; these tests inject time but do not simulate OS
  clock adjustments across machines.
- SQLite serializes writers. The tests verify correctness with a small number
  of local processes, not throughput under sustained contention or multi-host
  deployment. `busy_timeout` is finite, so a sufficiently long write lock can
  still fail an operation.
- Recovery processes at most 100 expired leases per pass. The worker loop will
  make subsequent passes, but a large recovery backlog is not stress-tested.
- Retry timing is verified deterministically with injected clock/random values,
  rather than waiting through production-length backoff periods.
- A stale handler is not cancelled when its lease is lost. This is the most
  important reliability gap exposed by the evaluation.

## Verification result

At evaluation time:

- `npm test`: **23 tests passed** across 6 test files.
- `npm run typecheck`: passed for source and tests.
- `npm run build`: passed.

The evaluation added tests and this report; it did not change production
implementation code.
