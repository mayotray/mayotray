import type { SelectionVersion } from "./selections.js";
import { canonical, parseCanonical } from "@mayotray/host";
import { createSqliteStore, type SqliteStore } from "@mayotray/host/sqlite";
import type { LinkRegistry } from "@mayotray/link";
import { TrayError } from "./error.js";
import { openTray, type Tray, type TrayOptions } from "./runtime.js";
import { coordinatorStore, kindsMatch, type CoordinatorSnapshot, type PendingSetup, type TrayCoordinator } from "./store.js";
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
    state TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 0,
    incarnations TEXT NOT NULL DEFAULT '[]'
  ) STRICT;
  CREATE TABLE IF NOT EXISTS mayotray_tray_documents (
    doc TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    setup TEXT
  ) STRICT;
  CREATE TABLE IF NOT EXISTS mayotray_tray_outbox (
    request_id TEXT PRIMARY KEY,
    source_tx TEXT NOT NULL,
    envelope TEXT NOT NULL,
    receipt TEXT
  ) STRICT;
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

  transaction("BEGIN IMMEDIATE", () => {
    database.exec(schema);
    if (!database.prepare("PRAGMA table_info(mayotray_tray_registry)").all().some(row => row.name === "version")) {
      database.exec(`
        ALTER TABLE mayotray_tray_registry ADD COLUMN version INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE mayotray_tray_registry ADD COLUMN incarnations TEXT NOT NULL DEFAULT '[]';
        ALTER TABLE mayotray_tray_documents ADD COLUMN setup TEXT;
        DELETE FROM mayotray_tray_outbox WHERE receipt IS NOT NULL;
      `);
      const prior = database.prepare("SELECT state FROM mayotray_tray_registry WHERE id = 1").get();
      if (prior) {
        const links = decode<LinkRegistry>(prior.state).links;
        database.prepare("UPDATE mayotray_tray_registry SET incarnations = ? WHERE id = 1")
          .run(canonical(links.map(({ id }) => [id, crypto.randomUUID()])));
      }
    }
    database.prepare("INSERT OR IGNORE INTO mayotray_tray_registry (id, state) VALUES (1, ?)")
      .run(canonical({ schema: 1, links: [], cursors: [] }));
  });

  const select = database.prepare("SELECT state, version, incarnations FROM mayotray_tray_registry WHERE id = 1");
  const version = database.prepare("SELECT version FROM mayotray_tray_registry WHERE id = 1");
  const save = database.prepare(`UPDATE mayotray_tray_registry SET state = ?, incarnations = ?, version = version + 1
    WHERE id = 1 AND version = ?`);
  const docs = database.prepare("SELECT doc, kind, setup FROM mayotray_tray_documents ORDER BY doc");
  const upsertDoc = database.prepare(`INSERT INTO mayotray_tray_documents(doc, kind, setup) VALUES (?, ?, ?)
    ON CONFLICT(doc) DO UPDATE SET setup = excluded.setup WHERE kind = excluded.kind`);
  const deleteDoc = database.prepare("DELETE FROM mayotray_tray_documents WHERE doc = ? AND setup IS NOT NULL");
  const pending = database.prepare("SELECT envelope FROM mayotray_tray_outbox WHERE receipt IS NULL ORDER BY source_tx, request_id");
  const insert = database.prepare("INSERT INTO mayotray_tray_outbox(request_id, source_tx, envelope) VALUES (?, ?, ?)");
  const remove = database.prepare("DELETE FROM mayotray_tray_outbox WHERE request_id = ?");
  const failures = database.prepare("SELECT failure FROM mayotray_tray_failures ORDER BY link_id");
  const fail = database.prepare("INSERT INTO mayotray_tray_failures(link_id, failure) VALUES (?, ?)");
  const clear = database.prepare("DELETE FROM mayotray_tray_failures WHERE link_id = ?");

  function read(): CoordinatorSnapshot {
    return transaction("BEGIN", () => {
      const row = select.get()!;
      const snapshot: CoordinatorSnapshot = {
        version: Number(row.version), registry: decode(row.state),
        incarnations: new Map(decode<[string, string][]>(row.incarnations)),
        pending: pending.all().map(item => decode<StagedDelivery>(item.envelope)),
        failures: failures.all().map(item => decode<DeliveryFailure>(item.failure)),
        documents: [], initializing: [],
      };
      for (const { doc, kind, setup } of docs.all()) {
        if (typeof doc !== "string" || typeof kind !== "string" || !kindsMatch(kind)) throw new TrayError("CorruptCoordinator");
        if (setup === null) snapshot.documents.push({ doc, kind });
        else snapshot.initializing.push(decode<PendingSetup>(setup));
      }
      return snapshot;
    });
  }

  const scopes = database.prepare("SELECT DISTINCT scope FROM mayotray_tray_selections ORDER BY scope");
  const latest = database.prepare("SELECT tx, body FROM mayotray_tray_selections WHERE scope = ? ORDER BY seq DESC LIMIT 1");
  const pinned = database.prepare("SELECT tx, body FROM mayotray_tray_selections WHERE scope = ? AND tx = ?");
  const append = database.prepare("INSERT INTO mayotray_tray_selections(scope, tx, body) VALUES (?, ?, ?)");

  const coordinator = coordinatorStore(read, () => Number(version.get()!.version), (before, after) => {
    transaction("BEGIN IMMEDIATE", () => {
      if (save.run(canonical(after.registry), canonical([...after.incarnations]), before.version).changes !== 1) {
        throw new TrayError("CoordinatorConflict");
      }
      for (const item of before.initializing) if (!after.initializing.includes(item)) deleteDoc.run(item.doc);
      for (const item of after.initializing) {
        if (!before.initializing.includes(item)) upsertDoc.run(item.doc, item.kind, canonical(item));
      }
      for (const item of after.documents) if (!before.documents.includes(item)) upsertDoc.run(item.doc, item.kind, null);
      for (const item of before.pending) if (!after.pending.includes(item)) remove.run(item.requestId);
      for (const item of after.pending) {
        if (!before.pending.includes(item)) insert.run(item.requestId, item.sourceRev.tx.padStart(20, "0"), canonical(item));
      }
      for (const item of before.failures) if (!after.failures.includes(item)) clear.run(item.linkId);
      for (const item of after.failures) if (!before.failures.includes(item)) fail.run(item.linkId, canonical(item));
    });
  });
  return {
    ...coordinator,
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
        transaction("BEGIN IMMEDIATE", () => {
          if ((latest.get(scope)?.tx ?? null) !== expected) throw new TrayError("SelectionConflict");
          append.run(scope, entry.revision.tx, canonical(entry));
        });
      },
    },
  };
}

export type SqliteTrayOptions = Omit<TrayOptions, "storage" | "coordinator"> & {
  path: string;
  busyTimeoutMs?: number;
};

export async function openSqliteTray(options: SqliteTrayOptions): Promise<Tray & Disposable & { close(): void }> {
  const { path, busyTimeoutMs, ...rest } = options;
  const storage = createSqliteStore({
    path, ...(busyTimeoutMs === undefined ? {} : { busyTimeoutMs }),
  });
  try {
    const tray = await openTray({ ...rest, storage, coordinator: createSqliteCoordinator(storage) });
    const dispose = tray.close;
    const close = () => {
      dispose();
      storage.close();
    };
    return Object.assign(tray, { close, [Symbol.dispose]: close });
  } catch (error) {
    storage.close();
    throw error;
  }
}
