import { createApp } from "./app.ts";
import { loadEnvironment } from "./config/env.ts";
import { openDatabase } from "./db/database.ts";

const environment = loadEnvironment();
const database = openDatabase(environment.DATABASE_PATH);
const server = createApp(database).listen(environment.PORT, () => {
  console.log(`API listening on port ${environment.PORT}`);
});

function shutdown(): void {
  server.close((error) => {
    database.close();
    if (error) {
      console.error("Failed to close the HTTP server cleanly", error);
      process.exitCode = 1;
    }
  });
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
