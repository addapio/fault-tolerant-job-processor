import { loadEnvironment } from "../config/env.ts";
import { openDatabase } from "../db/database.ts";
import { jobHandlers } from "./handlers.ts";
import { processNextJob } from "./processor.ts";

const environment = loadEnvironment();
const database = openDatabase(environment.DATABASE_PATH);
let stopping = false;

process.on("SIGINT", () => {
  stopping = true;
});
process.on("SIGTERM", () => {
  stopping = true;
});

try {
  while (!stopping) {
    const processed = await processNextJob(database, jobHandlers);
    if (!processed) {
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
} finally {
  database.close();
}
