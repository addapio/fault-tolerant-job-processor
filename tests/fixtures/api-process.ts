import { createApp } from "../../src/app.ts";
import { openDatabase } from "../../src/db/database.ts";

const databasePath = process.env.TEST_DATABASE_PATH;
if (!databasePath) {
  throw new Error("TEST_DATABASE_PATH is required");
}

const database = openDatabase(databasePath);
const server = createApp(database).listen(0, "127.0.0.1", () => {
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Unable to read the API listening address");
  }
  process.send?.({ event: "listening", port: address.port });
});

process.on("SIGTERM", () => {
  server.close((error) => {
    database.close();
    if (error) {
      console.error("API fixture failed to close", error);
      process.exitCode = 1;
    }
    process.disconnect?.();
  });
});
