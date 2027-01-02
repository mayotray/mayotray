import { DatabaseSync, type StatementSync } from "node:sqlite";
import { bindStore } from "./authorization.js";
import { HostError, isDigest, isRevision, isTx } from "./brain.js";
import { canonical, parseCanonical } from "./canonical.js";
import * as durable from "./commit.js";
import { receiptPruneCutoff, receiptPruneLimit } from "./compaction.js";
import { legacyCommitDigest } from "./evidence.js";
import { corrupt, orderedRows, patchRows, sameRevision } from "./history.js";
import { checkProposal, timeWindow, validReceipt } from "./storage.js";
import type {
  BaseDiff, Checkpoint, CompactOptions, Decision, Doc, Entry, Proposal, Receipt, Revision, Row, StorageAdapter, Tx,
} from "./types.js";

export type SqliteStoreOptions = { path: string; busyTimeoutMs?: number };

export interface SqliteStore extends StorageAdapter, Disposable {
  readonly database: DatabaseSync;
  readonly supportsReceiptPruning: true;
  close(): void;
  floor(doc: Doc): Promise<Tx>;
  historyIdentity(doc: Doc): Promise<string>;
  headCommitDigest(doc: Doc): string | null;
  compact(doc: Doc, floor: Tx, checkpoint: Checkpoint, commitDigest: string, options?: CompactOptions): Promise<void>;
}

const schema = `
  CREATE TABLE IF NOT EXISTS mayotray_documents (
    doc TEXT PRIMARY KEY, head TEXT NOT NULL, commit_digest TEXT, floor TEXT NOT NULL DEFAULT '0'
  ) STRICT;
  CREATE TABLE IF NOT EXISTS mayotray_history_sources (
    doc TEXT PRIMARY KEY REFERENCES mayotray_documents ON DELETE CASCADE, incarnation TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS mayotray_journal (
    doc TEXT REFERENCES mayotray_documents, tx_key TEXT, entry TEXT NOT NULL, PRIMARY KEY (doc, tx_key)
  ) STRICT, WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS mayotray_rows (
    doc TEXT REFERENCES mayotray_documents, relation TEXT, key TEXT, body TEXT NOT NULL, PRIMARY KEY (doc, relation, key)
  ) STRICT, WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS mayotray_checkpoints (
    doc TEXT REFERENCES mayotray_documents, tx_key TEXT, checkpoint TEXT NOT NULL, PRIMARY KEY (doc, tx_key)
  ) STRICT, WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS mayotray_receipts (
    doc TEXT REFERENCES mayotray_documents, request_id TEXT, tx_key TEXT NOT NULL, receipt TEXT, PRIMARY KEY (doc, request_id)
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS mayotray_receipt_age ON mayotray_receipts(doc, tx_key) WHERE receipt IS NOT NULL;
`;

const timeColumn = `ALTER TABLE mayotray_journal ADD COLUMN recorded_at TEXT GENERATED ALWAYS AS (
  CASE WHEN json_valid(entry) THEN CASE WHEN json_type(entry, '$.commit.header.recordedAtMs') = 'text' THEN
    substr('00000000000000000000' || json_extract(entry, '$.commit.header.recordedAtMs'), -20)
  END END
) VIRTUAL`;

function txKey(tx: Tx) {
  if (!isTx(tx)) throw new HostError("InvalidRequest");
  return tx.padStart(20, "0");
}

function decode<T>(text: unknown): T {
  if (typeof text !== "string") corrupt();
  try {
    return parseCanonical(text) as T;
  } catch {
    return corrupt();
  }
}

function decodeEntry(text: unknown, tx: Tx) {
  const entry = decode<Entry>(text);
  if (!isRevision(entry?.revision) || entry.revision.tx !== tx) corrupt();
  return entry;
}

function enableWal(database: DatabaseSync, busyTimeoutMs: number) {
  const deadline = performance.now() + busyTimeoutMs;
  const journal = database.prepare("PRAGMA journal_mode = WAL");
  for (;;) {
    try {
      return journal.get()?.journal_mode;
    } catch (error) {
      const remaining = deadline - performance.now();
      if (!(error instanceof Error) || !("errcode" in error) || error.errcode !== 5 || remaining <= 0) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(remaining, 5));
    }
  }
}

export function createSqliteStore({ path, busyTimeoutMs = 5000 }: SqliteStoreOptions): SqliteStore {
  if (typeof path !== "string" || !path || path.startsWith("file:") || path.includes("\0")) {
    throw new HostError("InvalidPath");
  }
  if (!Number.isInteger(busyTimeoutMs) || busyTimeoutMs < 0 || busyTimeoutMs > 0x7fffffff) {
    throw new HostError("InvalidRequest");
  }
  try {
    return initializeStore(new DatabaseSync(path), path, busyTimeoutMs);
  } catch (cause) {
    if (cause instanceof HostError) throw cause;
    throw new HostError("SqliteOpenFailed", {}, { cause });
  }
}

function initializeStore(database: DatabaseSync, path: string, busyTimeoutMs: number): SqliteStore {
  const statements = new Map<string, StatementSync>();
  function sql(query: string) {
    let statement = statements.get(query);
    if (!statement) {
      statement = database.prepare(query);
      statements.set(query, statement);
    }
    return statement;
  }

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

  function close() {
    statements.clear();
    if (database.isOpen) database.close();
  }

  try {
    database.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
    const mode = enableWal(database, busyTimeoutMs);
    if (mode !== "wal" && !(path === ":memory:" && mode === "memory")) throw new HostError("WalUnavailable");
    database.exec("PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON");
    transaction("BEGIN IMMEDIATE", () => {
      database.exec(schema);
      if (!sql("PRAGMA table_xinfo(mayotray_journal)").all().some(column => column.name === "recorded_at")) {
        database.exec(timeColumn);
      }
      database.exec("CREATE INDEX IF NOT EXISTS mayotray_journal_time ON mayotray_journal(doc, recorded_at, tx_key)");
    });
  } catch (error) {
    close();
    throw error;
  }

  function document(doc: Doc) {
    const row = sql("SELECT head, commit_digest, floor FROM mayotray_documents WHERE doc = ?").get(doc);
    if (!row) return null;
    const head = decode<Revision>(row.head);
    const { commit_digest: commitDigest, floor } = row;
    if (!isRevision(head) || (commitDigest !== null && !isDigest(commitDigest)) ||
        !isTx(floor) || BigInt(floor) > BigInt(head.tx)) corrupt();
    return { head, commitDigest, floor };
  }

  function receipt(doc: Doc, requestId: string) {
    const row = sql("SELECT tx_key, receipt FROM mayotray_receipts WHERE doc = ? AND request_id = ?").get(doc, requestId);
    if (!row) return undefined;
    if (row.receipt === null) return null;
    const value = decode<Receipt>(row.receipt);
    if (!validReceipt(value) || value.requestId !== requestId || txKey(value.tx) !== row.tx_key) corrupt();
    return value;
  }

  function entries(doc: Doc, after: Tx, through: Tx) {
    const rows = sql(`SELECT tx_key, entry FROM mayotray_journal
      WHERE doc = ? AND tx_key > ? AND tx_key <= ? ORDER BY tx_key`).all(doc, txKey(after), txKey(through));
    if (BigInt(rows.length) !== BigInt(through) - BigInt(after)) corrupt();
    let tx = BigInt(after);
    return rows.map(row => {
      const expected = String(++tx);
      if (row.tx_key !== txKey(expected)) corrupt();
      return decodeEntry(row.entry, expected);
    });
  }

  function checkpointAt(doc: Doc, at: Tx) {
    for (const row of sql(`SELECT tx_key, checkpoint FROM mayotray_checkpoints
      WHERE doc = ? AND tx_key <= ? ORDER BY tx_key DESC`).iterate(doc, txKey(at))) {
      try {
        const checkpoint = decode<Checkpoint>(row.checkpoint);
        if (isRevision(checkpoint?.revision) && txKey(checkpoint.revision.tx) === row.tx_key &&
            Array.isArray(checkpoint.rows)) return checkpoint;
      } catch (error) {
        if (!(error instanceof HostError) || error.code !== "CorruptHistory") throw error;
      }
    }
    return corrupt();
  }

  function checkBounds(after: Tx, through: Tx, head: Revision, floor: Tx) {
    if (txKey(after) > txKey(through) || txKey(through) > txKey(head.tx)) throw new HostError("InvalidRequest");
    if (txKey(after) < txKey(floor)) throw new HostError("BelowFloor", { floor });
  }

  function writeRows(doc: Doc, { entry, checkpoint }: Proposal) {
    const before: Row[] = [];
    for (const { relation, key } of entry.patch) {
      const row = sql("SELECT body FROM mayotray_rows WHERE doc = ? AND relation = ? AND key = ?").get(doc, relation, key);
      if (row) before.push({ relation, key, body: row.body as string });
    }
    patchRows(before, entry.patch);
    for (const { relation, key, after } of entry.patch) {
      if (after === null) {
        sql("DELETE FROM mayotray_rows WHERE doc = ? AND relation = ? AND key = ?").run(doc, relation, key);
      } else {
        sql(`INSERT INTO mayotray_rows VALUES (?, ?, ?, ?)
          ON CONFLICT (doc, relation, key) DO UPDATE SET body = excluded.body`).run(doc, relation, key, after);
      }
    }
    if (checkpoint) {
      if (!isRevision(checkpoint.revision) || !sameRevision(checkpoint.revision, entry.revision)) corrupt();
      const rows = orderedRows(checkpoint.rows);
      const live = sql("SELECT relation, key, body FROM mayotray_rows WHERE doc = ? ORDER BY relation, key").all(doc);
      if (canonical(live) !== canonical(rows)) corrupt();
      sql("INSERT INTO mayotray_checkpoints VALUES (?, ?, ?)").run(doc, txKey(entry.revision.tx),
        canonical({ revision: entry.revision, rows }));
    }
  }

  return {
    database, close, [Symbol.dispose]: close, supportsReceiptPruning: true, supportsCommitGuard: true,
    async historyIdentity(doc) {
      const lookup = sql("SELECT incarnation FROM mayotray_history_sources WHERE doc = ?");
      let row = lookup.get(doc);
      if (!row) {
        sql(`INSERT OR IGNORE INTO mayotray_history_sources SELECT doc, ? FROM mayotray_documents WHERE doc = ?`)
          .run(crypto.randomUUID(), doc);
        row = lookup.get(doc);
      }
      if (!row) throw new HostError("SourceUnavailable", { doc });
      if (typeof row.incarnation !== "string" || !row.incarnation) corrupt();
      return canonical(["sqlite", doc, row.incarnation]);
    },
    async head(doc) { return document(doc)?.head ?? null; },
    headCommitDigest(doc) { return document(doc)?.commitDigest ?? null; },
    async floor(doc) { return document(doc)?.floor ?? "0"; },
    async receipt(doc, requestId) { return receipt(doc, requestId) ?? null; },
    async range(doc, after, through) {
      return transaction("BEGIN", () => {
        const { head, floor } = document(doc) ?? corrupt();
        checkBounds(after, through, head, floor);
        return entries(doc, after, through);
      });
    },
    async timeWindow(doc, floor, through, cutoff) {
      return transaction("BEGIN", () => {
        const current = document(doc) ?? corrupt();
        checkBounds(floor, through, current.head, current.floor);
        const low = txKey(floor), high = txKey(through);
        const at = (tx: Tx) => {
          const row = sql("SELECT entry FROM mayotray_journal WHERE doc = ? AND tx_key = ?").get(doc, txKey(tx));
          const entry = decodeEntry(row?.entry, tx);
          if (tx === current.head.tx && (!sameRevision(entry.revision, current.head) ||
              (entry.commit?.commitDigest ?? null) !== current.commitDigest)) corrupt();
          return entry;
        };
        return timeWindow(floor, through, at, () => {
          const row = sql(`SELECT tx_key FROM mayotray_journal WHERE doc = ? AND recorded_at <= ?
            AND tx_key BETWEEN ? AND ? ORDER BY recorded_at DESC, tx_key DESC LIMIT 1`)
            .get(doc, txKey(cutoff), low, high)
            ?? sql(`SELECT tx_key FROM mayotray_journal WHERE doc = ? AND recorded_at IS NULL
              AND tx_key BETWEEN ? AND ? ORDER BY tx_key DESC LIMIT 1`).get(doc, low, high);
          if (!row) return null;
          if (typeof row.tx_key !== "string" || !/^[0-9]{20}$/.test(row.tx_key)) corrupt();
          return String(BigInt(row.tx_key));
        });
      });
    },
    async load(doc, at) {
      return transaction("BEGIN", () => {
        const current = document(doc);
        if (!current) return null;
        const { head, floor } = current;
        const tx = at ?? head.tx;
        checkBounds(tx, tx, head, floor);
        const checkpoint = checkpointAt(doc, tx);
        const anchor = checkpoint.revision.tx;
        const row = sql("SELECT entry FROM mayotray_journal WHERE doc = ? AND tx_key = ?").get(doc, txKey(anchor));
        const anchorEntry = decodeEntry(row?.entry, anchor);
        const tail = entries(doc, anchor, tx);
        const last = tail.at(-1) ?? anchorEntry;
        if (tx === head.tx && (!sameRevision(last.revision, head) ||
            (last.commit?.commitDigest ?? null) !== current.commitDigest)) corrupt();
        return { checkpoint, tail, at: last.revision, ...(anchorEntry.commit && { anchorEntry }) };
      });
    },
    async commit(doc, proposal, guard): Promise<Decision> {
      const staged = structuredClone(proposal);
      const { entry, receipt: next } = staged;
      const legacy = entry.commit && entry.base && document(doc)?.commitDigest === null
        ? await legacyCommitDigest(doc, entry.base) : null;
      return transaction("BEGIN IMMEDIATE", () => {
        const prior = receipt(doc, next.requestId);
        if (prior !== undefined) {
          return prior && prior.fingerprint === next.fingerprint
            ? { kind: "duplicate", receipt: prior } : { kind: "mismatch" };
        }
        const current = document(doc);
        const head = current?.head ?? null;
        if (entry.base !== null && !isRevision(entry.base)) corrupt();
        if (!sameRevision(head, entry.base) ||
            (entry.commit && entry.commit.header.parentCommitDigest !== (current?.commitDigest ?? legacy))) {
          return { kind: "conflict", head };
        }
        if (current?.commitDigest && !entry.commit) corrupt();
        checkProposal(head, staged);
        if (guard && guard(key => document(key)?.head ?? null) !== true) return { kind: "conflict", head };
        const key = txKey(entry.revision.tx);
        sql(`INSERT INTO mayotray_documents(doc, head, commit_digest) VALUES (?, ?, ?)
          ON CONFLICT (doc) DO UPDATE SET head = excluded.head, commit_digest = excluded.commit_digest`)
          .run(doc, canonical(entry.revision), entry.commit?.commitDigest ?? null);
        writeRows(doc, staged);
        sql("INSERT INTO mayotray_journal VALUES (?, ?, ?)").run(doc, key, canonical({ ...entry, receiptId: next.requestId }));
        sql("INSERT INTO mayotray_receipts VALUES (?, ?, ?, ?)").run(doc, next.requestId, key, canonical(next));
        return { kind: "committed", receipt: next };
      });
    },
    async compact(doc, floor, checkpoint, commitDigest, options) {
      const tx = checkpoint.revision.tx;
      const key = txKey(tx);
      const cutoff = receiptPruneCutoff(tx, options);
      transaction("BEGIN IMMEDIATE", () => {
        if (document(doc)?.floor !== floor || key <= txKey(floor)) throw new HostError("Conflict");
        const row = sql("SELECT entry FROM mayotray_journal WHERE doc = ? AND tx_key = ?").get(doc, key);
        if (!row) throw new HostError("Conflict");
        const entry = decodeEntry(row.entry, tx);
        if (entry.commit?.commitDigest !== commitDigest || !sameRevision(entry.revision, checkpoint.revision)) {
          throw new HostError("Conflict");
        }
        sql("DELETE FROM mayotray_checkpoints WHERE doc = ? AND tx_key <= ?").run(doc, key);
        sql("INSERT INTO mayotray_checkpoints VALUES (?, ?, ?)").run(doc, key,
          canonical({ ...checkpoint, rows: orderedRows(checkpoint.rows) }));
        sql("DELETE FROM mayotray_journal WHERE doc = ? AND tx_key < ?").run(doc, key);
        if (cutoff !== undefined) {
          sql(`UPDATE mayotray_receipts SET receipt = NULL WHERE doc = ? AND request_id IN (
            SELECT request_id FROM mayotray_receipts WHERE doc = ? AND receipt IS NOT NULL AND tx_key < ?
            ORDER BY tx_key LIMIT ?)`).run(doc, doc, txKey(cutoff), receiptPruneLimit);
        }
        sql("UPDATE mayotray_documents SET floor = ? WHERE doc = ?").run(tx, doc);
      });
    },
  };
}

export function openSqliteDurableHost<S, E, D extends BaseDiff, N>(
  options: Omit<durable.DurableHostOptions<S, E, D, N>, "storage"> & SqliteStoreOptions,
) {
  const storage = createSqliteStore(options);
  try {
    const host = durable.createDurableHost({ ...bindStore(options), storage });
    return { ...host, close: storage.close, [Symbol.dispose]: storage.close };
  } catch (error) {
    storage.close();
    throw error;
  }
}
