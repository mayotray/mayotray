import { bindStore, canonical, parseCanonical } from "@mayotray/host";
import { createSqliteStore, type SqliteStore } from "@mayotray/host/sqlite";
import { createSqliteSelectionLog } from "@mayotray/selection/sqlite";
import { TrayError } from "./error.js";
import { own, pack, unpack } from "./evidence.js";
import { freeze } from "./handlers.js";
import { openTray, type Tray, type TrayOptions } from "./runtime.js";
import { emptyOverlay, overlayOf, type DeliveryDecision, type TrayOverlay } from "./overlay.js";
import { coordinatorStore, kindsMatch, type CoordinatorSnapshot, type PendingSetup, type TrayCoordinator } from "./store.js";
import type { DeliveryFailure, LinkRegistry, StagedDelivery } from "./types.js";

/**
 * The parts of the overlay that deliveries do not change. Decisions, cursors and the finding baseline have rows of their
 * own. Without `findings` here and `cursors` in the registry, a build that expects them inline refuses the file.
 */
function settings({ findings: _, ...overlay }: TrayOverlay) {
  return canonical({ ...overlay, decisions: {} });
}

const schema = `
  CREATE TABLE IF NOT EXISTS mayotray_tray_registry (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    state TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 0,
    incarnations TEXT NOT NULL DEFAULT '[]',
    overlay TEXT NOT NULL DEFAULT '${settings(emptyOverlay())}'
  ) STRICT;
  CREATE TABLE IF NOT EXISTS mayotray_tray_cursors (
    link_id TEXT PRIMARY KEY,
    cursor TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS mayotray_tray_decisions (
    link_id TEXT PRIMARY KEY,
    decision TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS mayotray_tray_findings (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    findings TEXT NOT NULL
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

const encode = (value: unknown) => canonical(pack(value));
const sourceKey = (item: StagedDelivery) => item.sourceRev.tx.padStart(20, "0");

/** Orders rows as SQLite compares text, so a saved snapshot equals the one a reload returns. */
function ordered<T>(rows: T[], ...keys: ((row: T) => string)[]): T[] {
  return rows.map(row => ({ row, key: keys.map(key => Buffer.from(key(row))) }))
    .sort((a, b) => a.key.reduce((order, key, i) => order || Buffer.compare(key, b.key[i]!), 0)).map(({ row }) => row);
}

/** Calls `remove` and `put` only for rows that differ between two snapshots. */
function patch<T>(before: Iterable<[string, T]>, after: Iterable<[string, T]>, put: (id: string, row: T) => void,
  remove: (id: string) => void) {
  const prior = new Map(before);
  const next = new Map(after);
  for (const id of prior.keys()) if (!next.has(id)) remove(id);
  for (const [id, row] of next) if (prior.get(id) !== row) put(id, row);
}

const cursorsOf = ({ registry }: CoordinatorSnapshot) => registry.cursors.map(row => [row.linkId, row] as [string, typeof row]);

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
    const columns = database.prepare("PRAGMA table_info(mayotray_tray_registry)").all();
    if (!["version", "incarnations", "overlay"].every(key => columns.some(row => row.name === key))) {
      throw new TrayError("UnsupportedCoordinatorSchema");
    }
    database.prepare("INSERT OR IGNORE INTO mayotray_tray_registry (id, state) VALUES (1, ?)")
      .run(canonical({ schema: 1, links: [] }));
  });

  const registry = database.prepare("SELECT state, version, incarnations, overlay FROM mayotray_tray_registry WHERE id = 1");
  const version = database.prepare("SELECT version FROM mayotray_tray_registry WHERE id = 1");
  const foreign = database.prepare("PRAGMA data_version");
  const advance = database.prepare("UPDATE mayotray_tray_registry SET version = version + 1 WHERE id = 1 AND version = ?");
  const saveState = database.prepare("UPDATE mayotray_tray_registry SET state = ?, incarnations = ? WHERE id = 1");
  const saveOverlay = database.prepare("UPDATE mayotray_tray_registry SET overlay = ? WHERE id = 1");
  const cursors = database.prepare("SELECT link_id, cursor FROM mayotray_tray_cursors ORDER BY link_id");
  const saveCursor = database.prepare(`INSERT INTO mayotray_tray_cursors(link_id, cursor) VALUES (?, ?)
    ON CONFLICT(link_id) DO UPDATE SET cursor = excluded.cursor`);
  const dropCursor = database.prepare("DELETE FROM mayotray_tray_cursors WHERE link_id = ?");
  const decisions = database.prepare("SELECT link_id, decision FROM mayotray_tray_decisions ORDER BY link_id");
  const saveDecision = database.prepare(`INSERT INTO mayotray_tray_decisions(link_id, decision) VALUES (?, ?)
    ON CONFLICT(link_id) DO UPDATE SET decision = excluded.decision`);
  const dropDecision = database.prepare("DELETE FROM mayotray_tray_decisions WHERE link_id = ?");
  const baseline = database.prepare("SELECT findings FROM mayotray_tray_findings WHERE id = 1");
  const saveBaseline = database.prepare(`INSERT INTO mayotray_tray_findings(id, findings) VALUES (1, ?)
    ON CONFLICT(id) DO UPDATE SET findings = excluded.findings`);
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

  /** Moves cursors, decisions and the baseline of an earlier file into rows. */
  transaction("BEGIN IMMEDIATE", () => {
    const row = registry.get()!;
    const state = decode<Partial<LinkRegistry>>(row.state);
    const overlay = decode<Partial<TrayOverlay>>(row.overlay);
    const inline = Array.isArray(overlay.findings);
    if (overlay.schema !== 2 || !state.cursors && !inline) return;
    if (state.cursors) {
      const { cursors: rows, ...rest } = state;
      for (const cursor of rows) saveCursor.run(cursor.linkId, canonical(cursor));
      saveState.run(canonical(rest), String(row.incarnations));
    }
    if (inline) {
      const stored = own(overlayOf(overlay));
      for (const [id, decision] of Object.entries(stored.decisions)) saveDecision.run(id, encode(decision));
      saveBaseline.run(encode({ findings: stored.findings }));
      saveOverlay.run(settings(stored));
    }
    if (Number(row.version) > 0) advance.run(row.version!);
  });

  function load(): CoordinatorSnapshot {
    const row = registry.get()!;
    const state = decode<LinkRegistry>(row.state);
    const overlay = decode<Partial<TrayOverlay>>(row.overlay);
    if (state.cursors || overlay.findings) throw new TrayError("UnsupportedCoordinatorSchema");
    const saved = baseline.get();
    const { findings } = saved ? unpack(decode(saved.findings)) as Pick<TrayOverlay, "findings"> : { findings: [] };
    const snapshot: CoordinatorSnapshot = {
      version: Number(row.version),
      registry: own({ ...state, cursors: cursors.all().map(item => decode<LinkRegistry["cursors"][number]>(item.cursor)) }),
      incarnations: new Map(decode<[string, string][]>(row.incarnations)),
      overlay: own(overlayOf({ ...overlay, findings, decisions: Object.fromEntries(decisions.all().map(item =>
        [String(item.link_id), unpack(decode(item.decision)) as DeliveryDecision])) })),
      pending: pending.all().map(item => unpack(decode(item.envelope)) as StagedDelivery),
      failures: failures.all().map(item => own(decode<DeliveryFailure>(item.failure))),
      documents: [], initializing: [],
    };
    for (const { doc, kind, setup } of docs.all()) {
      if (typeof doc !== "string" || typeof kind !== "string" || !kindsMatch(kind)) throw new TrayError("CorruptCoordinator");
      if (setup === null) snapshot.documents.push({ doc, kind });
      else snapshot.initializing.push(decode<PendingSetup>(setup));
    }
    return freeze(snapshot);
  }

  let current: { snapshot: CoordinatorSnapshot; foreign: unknown } | undefined;

  /** Reuses the last snapshot while its version is current and no other connection has committed to the file. */
  function read(): CoordinatorSnapshot {
    return transaction("BEGIN", () => {
      const head = Number(version.get()!.version);
      const change = foreign.get()!.data_version;
      if (current?.snapshot.version !== head || current.foreign !== change) current = { snapshot: load(), foreign: change };
      return current.snapshot;
    });
  }

  return coordinatorStore(read, () => Number(version.get()!.version), (before, after) => {
    transaction("BEGIN IMMEDIATE", () => {
      if (advance.run(before.version).changes !== 1) throw new TrayError("CoordinatorConflict");
      if (after.registry.links !== before.registry.links || after.incarnations !== before.incarnations) {
        const { cursors: _, ...state } = after.registry;
        saveState.run(canonical(state), canonical([...after.incarnations]));
      }
      if ((["defaults", "documents", "bindings"] as const).some(key => after.overlay[key] !== before.overlay[key])) {
        saveOverlay.run(settings(after.overlay));
      }
      patch(cursorsOf(before), cursorsOf(after), (id, row) => saveCursor.run(id, canonical(row)), id => dropCursor.run(id));
      patch(Object.entries(before.overlay.decisions), Object.entries(after.overlay.decisions),
        (id, row) => saveDecision.run(id, encode(row)), id => dropDecision.run(id));
      const { findings } = after.overlay;
      if (findings !== before.overlay.findings) saveBaseline.run(encode({ findings }));
      for (const item of before.initializing) if (!after.initializing.includes(item)) deleteDoc.run(item.doc);
      for (const item of after.initializing) {
        if (!before.initializing.includes(item)) upsertDoc.run(item.doc, item.kind, canonical(item));
      }
      for (const item of after.documents) if (!before.documents.includes(item)) upsertDoc.run(item.doc, item.kind, null);
      for (const item of before.pending) if (!after.pending.includes(item)) remove.run(item.requestId);
      for (const item of after.pending) {
        if (!before.pending.includes(item)) insert.run(item.requestId, sourceKey(item), encode(item));
      }
      for (const item of before.failures) if (!after.failures.includes(item)) clear.run(item.linkId);
      for (const item of after.failures) if (!before.failures.includes(item)) fail.run(item.linkId, canonical(item));
    });
    if (current?.snapshot === before) {
      current.snapshot = freeze({
        ...after, documents: ordered(after.documents, row => row.doc), initializing: ordered(after.initializing, row => row.doc),
        pending: ordered(after.pending, sourceKey, row => row.requestId), failures: ordered(after.failures, row => row.linkId),
      });
    }
  });
}

export type SqliteTrayOptions = Omit<TrayOptions, "storage" | "coordinator" | "selectionLog" | "guardSelectionInput"> & {
  path: string;
  busyTimeoutMs?: number;
};

export async function openSqliteTray(options: SqliteTrayOptions): Promise<Tray & Disposable & { close(): void }> {
  const { path, busyTimeoutMs, ...rest } = bindStore(options);
  const storage = createSqliteStore({
    path, ...(busyTimeoutMs === undefined ? {} : { busyTimeoutMs }),
  });
  try {
    const tray = await openTray({
      ...rest, storage, coordinator: createSqliteCoordinator(storage), selectionLog: createSqliteSelectionLog(storage),
      guardSelectionInput: (doc, pin) => storage.headCommitDigest(doc) === pin.commitDigest,
    });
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
