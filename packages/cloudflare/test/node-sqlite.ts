import { DatabaseSync } from "node:sqlite";
import type { SqliteBackend } from "../src/index.js";

export function nodeSqlite(path = ":memory:") {
  const db = new DatabaseSync(path);
  const backend: SqliteBackend = {
    sql: {
      exec<T>(query: string, ...bindings: (ArrayBuffer | string | number | null)[]) {
        const args = bindings.map(value => value instanceof ArrayBuffer ? new Uint8Array(value) : value);
        return db.prepare(query).all(...args).map(row =>
          row.body instanceof Uint8Array ? { ...row, body: row.body.slice().buffer } : row) as T[];
      },
    },
    transactionSync<T>(run: () => T) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const result = run();
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  };
  return { db, backend };
}
