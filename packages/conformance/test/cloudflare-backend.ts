import type { DatabaseSync } from "node:sqlite";
import type { SqliteBackend } from "@mayotray/cloudflare";

export function cloudflareBackend(db: DatabaseSync): SqliteBackend {
  return {
    sql: {
      exec<T>(query: string, ...bindings: (ArrayBuffer | string | number | null)[]) {
        return db.prepare(query).all(...bindings.map(value => value instanceof ArrayBuffer ? new Uint8Array(value) : value))
          .map(row => row.body instanceof Uint8Array ? { ...row, body: row.body.slice().buffer } : row) as T[];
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
}
