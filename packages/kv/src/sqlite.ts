/// <reference lib="esnext.disposable" preserve="true" />
import { DatabaseSync } from "node:sqlite";
import { connect, type Entry, type TransactionalKV } from "./core.js";

export interface SqliteKV extends TransactionalKV, Disposable {
  close(): void;
}

function enableWal(db: DatabaseSync, busyTimeoutMs: number) {
  const deadline = performance.now() + busyTimeoutMs;
  const wait = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    try {
      db.exec("PRAGMA journal_mode = WAL");
      return;
    } catch (error) {
      const remaining = deadline - performance.now();
      if (!(error instanceof Error) || !("errcode" in error) || error.errcode !== 5 || remaining <= 0) throw error;
      Atomics.wait(wait, 0, 0, Math.min(remaining, 5));
    }
  }
}

export function createSqliteKV({ path, busyTimeoutMs = 5000 }: { path: string; busyTimeoutMs?: number }): SqliteKV {
  if (!path || path.includes("\0") || /^file:/i.test(path) || !Number.isSafeInteger(busyTimeoutMs) ||
      busyTimeoutMs < 0 || busyTimeoutMs > 2147483647) throw new TypeError("InvalidSqliteOptions");
  const db = new DatabaseSync(path);
  try {
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
    enableWal(db, busyTimeoutMs);
    db.exec(`PRAGMA synchronous=FULL;
      BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS mayotray_kv (k TEXT PRIMARY KEY, v BLOB NOT NULL, version TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS mayotray_kv_sequence (id INTEGER PRIMARY KEY, value TEXT NOT NULL) STRICT;
      INSERT OR IGNORE INTO mayotray_kv_sequence VALUES(1, '0');
      COMMIT;`);
    const lookup = db.prepare("SELECT v, version FROM mayotray_kv WHERE k = ?");
    const sequence = db.prepare("SELECT value FROM mayotray_kv_sequence WHERE id = 1");
    const advance = db.prepare("UPDATE mayotray_kv_sequence SET value = ? WHERE id = 1");
    const write = db.prepare("INSERT OR REPLACE INTO mayotray_kv VALUES(?,?,?)");
    const remove = db.prepare("DELETE FROM mayotray_kv WHERE k = ?");
    const range = (reverse: boolean) => db.prepare(`SELECT k,v,version FROM mayotray_kv
      WHERE k >= ? AND k < ? AND k ${reverse ? "<" : ">"} ? ORDER BY k ${reverse ? "DESC" : "ASC"} LIMIT ?`);
    const forward = range(false), backward = range(true);
    const entry = (row: Record<string, unknown>): Entry => ({ value: row.v as Uint8Array, version: row.version as string });
    const kv = connect({
      transaction(write, run) {
        db.exec(write ? "BEGIN IMMEDIATE" : "BEGIN");
        try {
          const result = run();
          db.exec("COMMIT");
          return result;
        } catch (error) {
          if (db.isTransaction) db.exec("ROLLBACK");
          throw error;
        }
      },
      lookup(key) {
        const row = lookup.get(key);
        return row ? entry(row) : null;
      },
      scan(start, after, limit, reverse) {
        const end = start + "g";
        return (reverse ? backward : forward).all(start, end, after ?? (reverse ? end : ""), limit)
          .map(row => [row.k as string, entry(row)]);
      },
      publish(batch) {
        const version = String(BigInt(sequence.get()!.value as string) + 1n);
        advance.run(version);
        for (const [id, value] of batch) {
          if (value === null) remove.run(id);
          else write.run(id, value, version);
        }
        return version;
      },
    });
    const close = () => { if (db.isOpen) db.close(); };
    return { ...kv, close, [Symbol.dispose]: close };
  } catch (error) {
    db.close();
    throw error;
  }
}
