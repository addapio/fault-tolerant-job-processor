import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { runMigrations } from "./migrations.ts";

export function openDatabase(databasePath: string): DatabaseSync {
  const resolvedPath = databasePath === ":memory:" ? databasePath : resolve(databasePath);

  if (resolvedPath !== ":memory:") {
    mkdirSync(dirname(resolvedPath), { recursive: true });
  }

  const database = new DatabaseSync(resolvedPath);

  try {
    database.exec("PRAGMA foreign_keys = ON");
    database.exec("PRAGMA busy_timeout = 5000");

    if (resolvedPath !== ":memory:") {
      database.exec("PRAGMA journal_mode = WAL");
    }

    runMigrations(database);
    return database;
  } catch (error) {
    database.close();
    throw error;
  }
}
