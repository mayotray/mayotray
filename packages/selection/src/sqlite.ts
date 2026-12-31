import { canonical, HostError, parseCanonical } from "@mayotray/host";
import type { SqliteStore } from "@mayotray/host/sqlite";
import type { SelectionLog, SelectionVersion } from "./index.js";

function decode<T>(text: unknown): T {
  if (typeof text !== "string") throw new HostError("CorruptCoordinator");
  try {
    return parseCanonical(text) as T;
  } catch (cause) {
    throw new HostError("CorruptCoordinator", {}, { cause });
  }
}

/** Share the host connection. Keep the original Tray table names for existing files. */
export function createSqliteSelectionLog<Ref>({ database }: SqliteStore): SelectionLog<Ref> {
  database.exec(`
    CREATE TABLE IF NOT EXISTS mayotray_tray_selections (
      seq INTEGER PRIMARY KEY,
      scope TEXT NOT NULL,
      tx TEXT NOT NULL,
      body TEXT NOT NULL,
      UNIQUE(scope, tx)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS mayotray_tray_selection_head ON mayotray_tray_selections(scope, seq);
  `);
  const scopes = database.prepare("SELECT DISTINCT scope FROM mayotray_tray_selections ORDER BY scope");
  const latest = database.prepare("SELECT tx, body FROM mayotray_tray_selections WHERE scope = ? ORDER BY seq DESC LIMIT 1");
  const pinned = database.prepare("SELECT tx, body FROM mayotray_tray_selections WHERE scope = ? AND tx = ?");
  const append = database.prepare("INSERT INTO mayotray_tray_selections(scope, tx, body) VALUES (?, ?, ?)");

  return {
    keys(actor) {
      const keys = [];
      for (const row of scopes.all()) {
        const [owner, doc, name] = decode<string[]>(row.scope);
        if (owner === actor && doc && name) keys.push({ doc, name });
      }
      return keys;
    },
    get(scope, at) {
      const row = at === undefined ? latest.get(scope) : pinned.get(scope, at);
      if (!row) return undefined;
      const entry = decode<SelectionVersion<Ref>>(row.body);
      if (entry.revision.tx !== row.tx) throw new HostError("CorruptCoordinator");
      return entry;
    },
    append(scope, expected, entry) {
      database.exec("BEGIN IMMEDIATE");
      try {
        if ((latest.get(scope)?.tx ?? null) !== expected) throw new HostError("SelectionConflict");
        append.run(scope, entry.revision.tx, canonical(entry));
        database.exec("COMMIT");
      } catch (error) {
        if (database.isTransaction) database.exec("ROLLBACK");
        throw error;
      }
    },
  };
}
