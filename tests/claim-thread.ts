import { parentPort, workerData } from "node:worker_threads";
import { openDatabase } from "../src/db/database.ts";
import { claimNextJob } from "../src/jobs/repository.ts";

const { databasePath } = workerData as { databasePath: string };
const database = openDatabase(databasePath);

try {
  const job = claimNextJob(database);
  parentPort?.postMessage(job?.id ?? null);
} finally {
  database.close();
}
