import { canonical, HostError } from "@mayotray/host";
import type { SqliteStore } from "@mayotray/host/sqlite";
import { catalogLimit, checkAppend, compareKeys, corrupt, decode, isTx, parseScope } from "./log.js";
import type { SelectionLog, SelectionVersion } from "./types.js";

export function createSqliteSelectionLog<Ref>({ database }: SqliteStore): SelectionLog<Ref> {
  database.exec(`
    CREATE TABLE IF NOT EXISTS mayotray_selections (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      scope TEXT NOT NULL,
      tx TEXT NOT NULL,
      body TEXT NOT NULL,
      UNIQUE (scope, tx)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS mayotray_selection_heads (
      actor TEXT NOT NULL,
      scope TEXT NOT NULL,
      tx TEXT NOT NULL,
      PRIMARY KEY (actor, scope),
      FOREIGN KEY (scope, tx) REFERENCES mayotray_selections (scope, tx)
    ) STRICT, WITHOUT ROWID;
  `);
  const sequence = database.prepare("SELECT CAST(COALESCE(MAX(seq), 0) AS TEXT) AS epoch FROM mayotray_selections");
  const heads = database.prepare("SELECT scope, tx FROM mayotray_selection_heads WHERE actor = ? LIMIT ?");
  const limitReached = database.prepare("SELECT 1 FROM mayotray_selection_heads WHERE actor = ? LIMIT 1 OFFSET ?");
  const head = database.prepare("SELECT tx FROM mayotray_selection_heads WHERE actor = ? AND scope = ?");
  const pinned = database.prepare("SELECT body FROM mayotray_selections WHERE scope = ? AND tx = ?");
  const insert = database.prepare("INSERT INTO mayotray_selections (scope, tx, body) VALUES (?, ?, ?)");
  const advance = database.prepare(`INSERT INTO mayotray_selection_heads (actor, scope, tx) VALUES (?, ?, ?)
    ON CONFLICT (actor, scope) DO UPDATE SET tx = excluded.tx`);

  const epoch = () => {
    const value = sequence.get()?.epoch;
    return typeof value === "string" && isTx(value) ? value : corrupt();
  };

  function transaction<T>(begin: "BEGIN" | "BEGIN IMMEDIATE", run: () => T): T {
    database.exec(begin);
    try {
      const result = run();
      database.exec("COMMIT");
      return result;
    } catch (error) {
      if (database.isTransaction) database.exec("ROLLBACK");
      throw error;
    }
  }

  return {
    epoch,
    snapshot(actor) {
      return transaction("BEGIN", () => {
        const version = epoch();
        const rows = heads.all(actor, catalogLimit + 1);
        if (rows.length > catalogLimit) corrupt();
        const catalog = rows.map(({ scope, tx }) => {
          const parsed = parseScope(scope);
          if (parsed.actor !== actor || !isTx(tx)) return corrupt();
          return { key: parsed.key, tx };
        }).sort((a, b) => compareKeys(a.key, b.key));
        return { epoch: version, heads: catalog };
      });
    },
    get(scope, at) {
      const { actor } = parseScope(scope);
      const current = at ?? head.get(actor, scope)?.tx;
      if (current === undefined) return;
      if (!isTx(current)) return corrupt();
      const row = pinned.get(scope, current);
      if (!row) {
        if (at === undefined) return corrupt();
        return;
      }
      const entry = decode<SelectionVersion<Ref>>(row.body, 512 * 1024);
      if (entry?.revision?.tx !== current) return corrupt();
      return entry;
    },
    append(scope, expected, entry, guard) {
      const { actor } = parseScope(scope);
      const body = canonical(entry);
      transaction("BEGIN IMMEDIATE", () => {
        const current = head.get(actor, scope)?.tx ?? null;
        if (current !== null && !isTx(current)) return corrupt();
        checkAppend(current, expected, entry);
        if (current === null && limitReached.get(actor, catalogLimit - 1)) throw new HostError("SelectionCatalogLimit");
        const tx = entry.revision.tx;
        if (guard && guard() !== true) throw new HostError("SelectionConflict");
        insert.run(scope, tx, body);
        advance.run(actor, scope, tx);
      });
    },
  };
}
