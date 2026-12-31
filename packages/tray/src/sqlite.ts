import type { SelectionVersion } from "./selections.js";
import { canonical, parseCanonical } from "@mayotray/host";
import { createSqliteStore, type SqliteStore } from "@mayotray/host/sqlite";
import type { LinkRegistry } from "@mayotray/link";
import { TrayError } from "./error.js";
import { openTray, type Tray, type TrayOptions } from "./runtime.js";
import { kindsMatch, type DocumentRecord, type TrayCoordinator } from "./store.js";
import type { DeliveryFailure, StagedDelivery } from "./types.js";

const schema = `
  CREATE TABLE IF NOT EXISTS mayotray_tray_selections (
    seq INTEGER PRIMARY KEY,
    scope TEXT NOT NULL,
    tx TEXT NOT NULL,
    body TEXT NOT NULL,
    UNIQUE(scope, tx)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS mayotray_tray_selection_head ON mayotray_tray_selections(scope, seq);
  CREATE TABLE IF NOT EXISTS mayotray_tray_registry (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    state TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS mayotray_tray_documents (
    doc TEXT PRIMARY KEY,
    kind TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS mayotray_tray_outbox (
    request_id TEXT PRIMARY KEY,
    source_tx TEXT NOT NULL,
    envelope TEXT NOT NULL,
    receipt TEXT
  ) STRICT;
  CREATE INDEX IF NOT EXISTS mayotray_tray_pending
    ON mayotray_tray_outbox (source_tx, request_id) WHERE receipt IS NULL;
  CREATE TABLE IF NOT EXISTS mayotray_tray_failures (
    link_id TEXT PRIMARY KEY,
    failure TEXT NOT NULL
  ) STRICT;
`;

function decode<T>(text: unknown): T {
  if (typeof text !== "string") throw new TrayError("CorruptCoordinator");
  try {
    return parseCanonical(text) as T;
  } catch (cause) {
    throw new TrayError("CorruptCoordinator", {}, { cause });
  }
}

export function createSqliteCoordinator(storage: SqliteStore): TrayCoordinator {
  const { database } = storage;
  database.exec(schema);

  function transaction<T>(run: () => T): T {
    database.exec("BEGIN IMMEDIATE");
    try {
      const result = run();
      database.exec("COMMIT");
      return result;
    } catch (error) {
      if (database.isTransaction) database.exec("ROLLBACK");
      throw error;
    }
  }

  const selectRegistry = database.prepare("SELECT state FROM mayotray_tray_registry WHERE id = 1");
  const saveRegistry = database.prepare(`INSERT INTO mayotray_tray_registry (id, state) VALUES (1, ?)
    ON CONFLICT (id) DO UPDATE SET state = excluded.state`);
  const selectDocs = database.prepare("SELECT doc, kind FROM mayotray_tray_documents ORDER BY doc");
  const selectDoc = database.prepare("SELECT kind FROM mayotray_tray_documents WHERE doc = ?");
  const insertDoc = database.prepare("INSERT INTO mayotray_tray_documents (doc, kind) VALUES (?, ?)");
  const selectOutbox = database.prepare("SELECT envelope, receipt FROM mayotray_tray_outbox WHERE request_id = ?");
  const upsertOutbox = database.prepare(`INSERT INTO mayotray_tray_outbox (request_id, source_tx, envelope, receipt)
    VALUES (?, ?, ?, NULL)
    ON CONFLICT (request_id) DO UPDATE SET source_tx = excluded.source_tx, envelope = excluded.envelope
    WHERE mayotray_tray_outbox.receipt IS NULL`);
  const pendingRows = database.prepare(`SELECT envelope FROM mayotray_tray_outbox
    WHERE receipt IS NULL ORDER BY source_tx, request_id`);
  const ackOutbox = database.prepare("UPDATE mayotray_tray_outbox SET receipt = ? WHERE request_id = ? AND receipt IS NULL");
  const deletePending = database.prepare("DELETE FROM mayotray_tray_outbox WHERE request_id = ? AND receipt IS NULL");
  const selectFailures = database.prepare("SELECT failure FROM mayotray_tray_failures ORDER BY link_id");
  const upsertFailure = database.prepare(`INSERT INTO mayotray_tray_failures (link_id, failure) VALUES (?, ?)
    ON CONFLICT (link_id) DO UPDATE SET failure = excluded.failure`);
  const deleteFailure = database.prepare("DELETE FROM mayotray_tray_failures WHERE link_id = ?");

  const scopes = database.prepare("SELECT DISTINCT scope FROM mayotray_tray_selections ORDER BY scope");
  const latest = database.prepare("SELECT tx, body FROM mayotray_tray_selections WHERE scope = ? ORDER BY seq DESC LIMIT 1");
  const pinned = database.prepare("SELECT tx, body FROM mayotray_tray_selections WHERE scope = ? AND tx = ?");
  const append = database.prepare("INSERT INTO mayotray_tray_selections(scope, tx, body) VALUES (?, ?, ?)");

  return {
    selections: {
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
        const entry = decode<SelectionVersion>(row.body);
        if (entry.revision.tx !== row.tx) throw new TrayError("CorruptCoordinator");
        return entry;
      },
      append(scope, expected, entry) {
        transaction(() => {
          if ((latest.get(scope)?.tx ?? null) !== expected) throw new TrayError("SelectionConflict");
          append.run(scope, entry.revision.tx, canonical(entry));
        });
      },
    },
    registry() {
      const row = selectRegistry.get();
      return row ? decode<LinkRegistry>(row.state) : { schema: 1, links: [], cursors: [] };
    },
    saveRegistry(state) {
      transaction(() => saveRegistry.run(canonical(state)));
    },
    documents() {
      return [...selectDocs.all()].map(row => {
        if (typeof row.doc !== "string" || typeof row.kind !== "string" || !kindsMatch(row.kind)) {
          throw new TrayError("CorruptCoordinator", { row });
        }
        return { doc: row.doc, kind: row.kind };
      });
    },
    registerDocument({ doc, kind }: DocumentRecord) {
      transaction(() => {
        const prior = selectDoc.get(doc);
        if (prior) {
          if (prior.kind !== kind) throw new TrayError("EngineMismatch", { doc, expected: prior.kind, actual: kind });
          return;
        }
        insertDoc.run(doc, kind);
      });
    },
    stage(delivery) {
      transaction(() => {
        const saved = selectOutbox.get(delivery.requestId);
        if (saved?.receipt) {
          if (saved.envelope !== canonical(delivery)) {
            throw new TrayError("DeliveryMismatch", { requestId: delivery.requestId });
          }
          return;
        }
        upsertOutbox.run(delivery.requestId, delivery.sourceRev.tx.padStart(20, "0"), canonical(delivery));
      });
    },
    pending() {
      return [...pendingRows.all()].map(row => decode<StagedDelivery>(row.envelope));
    },
    staged(requestId) {
      const row = selectOutbox.get(requestId);
      return row ? decode<StagedDelivery>(row.envelope) : undefined;
    },
    acknowledge(requestId) {
      transaction(() => ackOutbox.run("acked", requestId));
    },
    dropPending(linkId) {
      transaction(() => {
        for (const row of pendingRows.all()) {
          const delivery = decode<StagedDelivery>(row.envelope);
          if (delivery.linkId === linkId) deletePending.run(delivery.requestId);
        }
      });
    },
    failures() {
      return [...selectFailures.all()].map(row => decode<DeliveryFailure>(row.failure));
    },
    recordFailure(failure) {
      transaction(() => upsertFailure.run(failure.linkId, canonical(failure)));
    },
    clearFailure(linkId) {
      transaction(() => deleteFailure.run(linkId));
    },
  };
}

export type SqliteTrayOptions = Omit<TrayOptions, "storage" | "coordinator"> & {
  path: string;
  busyTimeoutMs?: number;
};

export async function openSqliteTray(options: SqliteTrayOptions): Promise<Tray & Disposable> {
  const { path, busyTimeoutMs, ...rest } = options;
  const storage = createSqliteStore({
    path, ...(busyTimeoutMs === undefined ? {} : { busyTimeoutMs }),
  });
  try {
    const tray = await openTray({ ...rest, storage, coordinator: createSqliteCoordinator(storage) });
    const close = () => storage.close();
    return Object.assign(tray, { close, [Symbol.dispose]: close });
  } catch (error) {
    storage.close();
    throw error;
  }
}
