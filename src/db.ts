import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

/** SQLite store, WAL mode. Slice 0a: one smoke table proves the path. */
export function openDb(path = process.env.SIMPUL_DB ?? "data/simpul.db"): Database {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path, { create: true });
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec(`CREATE TABLE IF NOT EXISTS smoke_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL,
    payload TEXT NOT NULL,
    at INTEGER NOT NULL
  )`);
  return db;
}

export function recordSmoke(db: Database, kind: string, payload: unknown): number {
  const row = db
    .query("INSERT INTO smoke_events (kind, payload, at) VALUES (?, ?, ?) RETURNING id")
    .get(kind, JSON.stringify(payload), Date.now()) as { id: number };
  return row.id;
}

export function journalMode(db: Database): string {
  const row = db.query("PRAGMA journal_mode").get() as { journal_mode: string };
  return row.journal_mode;
}
