import { appendFileSync } from "node:fs";
import { z } from "zod";
import { openDatabase } from "../../src/db/database.ts";
import { defaultJobRuntime } from "../../src/jobs/runtime.ts";
import type { JobHandler } from "../../src/worker/handlers.ts";
import { processNextJob } from "../../src/worker/processor.ts";

const databasePath = process.env.TEST_DATABASE_PATH;
if (!databasePath) {
  throw new Error("TEST_DATABASE_PATH is required");
}

const leaseDurationMs = Number(process.env.TEST_LEASE_MS ?? 300);
const configuredNow = process.env.TEST_NOW;
let manualNow = configuredNow === undefined ? 0 : Number(configuredNow);
const runtime = {
  ...defaultJobRuntime,
  now: () => (configuredNow === undefined ? Date.now() : manualNow),
  random: () => Number(process.env.TEST_RANDOM ?? 0),
  leaseDurationMs,
};
const mode = process.argv[2];
const payloadSchema = z.object({
  effectsPath: z.string(),
  marker: z.string(),
  delayMs: z.number().int().nonnegative().optional(),
});

let releaseHandler: () => void = () => undefined;
const handlerGate = new Promise<void>((resolve) => {
  releaseHandler = resolve;
});

process.on("message", (message: unknown) => {
  if (typeof message !== "object" || message === null || !("event" in message)) {
    return;
  }

  if (
    message.event === "advance-clock" &&
    "now" in message &&
    typeof message.now === "number"
  ) {
    manualNow = message.now;
  } else if (message.event === "release-handler") {
    releaseHandler();
  }
});

function notify(event: string, detail: Record<string, string | number | boolean> = {}): void {
  process.send?.({ event, ...detail });
}

const handler: JobHandler = async (payload) => {
  const parsed = payloadSchema.parse(payload);
  notify("handler-started", { marker: parsed.marker });

  if (mode === "crash") {
    await new Promise<void>(() => undefined);
  } else if (mode === "gated-effect") {
    await handlerGate;
  } else if (mode === "delayed-effect") {
    await new Promise((resolve) => setTimeout(resolve, parsed.delayMs ?? 0));
  } else if (mode === "fail") {
    throw new Error("intentional integration-test failure");
  }

  const marker = process.env.TEST_MARKER ?? parsed.marker;
  appendFileSync(parsed.effectsPath, `${marker}\n`);
};

const database = openDatabase(databasePath);
try {
  const processed = await processNextJob(
    database,
    new Map([["external", handler]]),
    (jobId, error) => notify("worker-error", { jobId, error }),
    runtime,
  );
  notify("done", { processed });
} finally {
  database.close();
  process.disconnect?.();
}
