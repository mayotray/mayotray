import { canonical, HostError, parseCanonical, receiptPruneCutoff, receiptPruneLimit } from "@mayotray/host";
import type { Checkpoint, CompactOptions, Decision, Doc, Entry, Patch, Proposal, Receipt, Revision, Row, StorageAdapter, Tx } from "@mayotray/host";
import { checkPart, corrupt, decodeText, split } from "./parts.js";
import type { Part } from "./parts.js";
import { initialize, transaction, writeResult } from "./schema.js";
import type { SqliteBackend } from "./schema.js";
import { sameRevision, validDigest, validRequestId, validRevision, validTx } from "./revision.js";

type JournalPart = Part & { tx_key: string };
type ReceiptPart = Part & { fingerprint: string };
type LivePart = Part & Pick<Row, "relation" | "key">;
type RowId = Pick<Row, "relation" | "key">;

function txKey(tx: Tx): string {
  if (!validTx(tx)) throw new HostError("InvalidRequest");
  return tx.padStart(20, "0");
}

function unpad(key: string): Tx {
  const tx = key.replace(/^0+(?=\d)/, "");
  if (!validTx(tx) || txKey(tx) !== key) corrupt();
  return tx;
}

function checkJson(text: string): void {
  if (typeof text !== "string") corrupt();
  parseCanonical(text);
}

function checkRow(row: RowId): void {
  if (typeof row.relation !== "string" || !row.relation || !row.relation.isWellFormed()) corrupt();
  checkJson(row.key);
}

function compareText(a: string, b: string): number {
  const left = a[Symbol.iterator]();
  const right = b[Symbol.iterator]();
  for (;;) {
    const l = left.next();
    const r = right.next();
    if (l.done || r.done) return Number(!!r.done) - Number(!!l.done);
    const delta = l.value.codePointAt(0)! - r.value.codePointAt(0)!;
    if (delta) return delta;
  }
}

function compareRows(a: RowId, b: RowId): number {
  return compareText(a.relation, b.relation) || compareText(a.key, b.key);
}

function decode<T>(parts: Part[]): T {
  try {
    return parseCanonical(decodeText(parts)) as T;
  } catch {
    return corrupt();
  }
}

function verifyBytes(part: Part, expected: ArrayBuffer[], index: number): void {
  checkPart(part, index, expected.length);
  const bytes = new Uint8Array(part.body);
  const wanted = expected[index];
  if (!wanted || bytes.length !== wanted.byteLength) corrupt();
  const other = new Uint8Array(wanted);
  if (!bytes.every((byte, offset) => byte === other[offset])) corrupt();
}

function prepare({ entry, receipt, checkpoint }: Proposal) {
  if (!validRevision(entry.revision) || (entry.base !== null && !validRevision(entry.base)) ||
      !validRequestId(receipt.requestId) || !validDigest(receipt.fingerprint) || receipt.tx !== entry.revision.tx ||
      !Array.isArray(entry.patch)) corrupt();
  const key = txKey(entry.revision.tx);
  checkJson(entry.operation);
  checkJson(entry.context);
  checkJson(receipt.result);
  if (entry.diff !== null) checkJson(entry.diff);
  let last: Patch | undefined;
  const changes = entry.patch.map(change => {
    checkRow(change);
    if (change.before === change.after || (last && compareRows(last, change) >= 0)) corrupt();
    for (const body of [change.before, change.after]) if (body !== null) checkJson(body);
    last = change;
    return {
      relation: change.relation, key: change.key,
      before: change.before === null ? [] : split(change.before),
      after: change.after === null ? [] : split(change.after),
    };
  });
  let snapshot;
  if (checkpoint) {
    if (!validRevision(checkpoint.revision) || !sameRevision(checkpoint.revision, entry.revision) ||
        !Array.isArray(checkpoint.rows)) corrupt();
    const rows = checkpoint.rows.map(row => {
      checkRow(row);
      checkJson(row.body);
      return { relation: row.relation, key: row.key, parts: split(row.body), body: row.body };
    }).sort(compareRows);
    if (rows.some((row, index) => index > 0 && compareRows(rows[index - 1]!, row) === 0)) corrupt();
    snapshot = { rows, parts: split(canonical({ revision: checkpoint.revision,
      rows: rows.map(({ relation, key: rowKey, body }) => ({ relation, key: rowKey, body })),
    })) };
  }
  return {
    key, changes, snapshot, journal: split(canonical(entry)), receipt: split(canonical(receipt)),
    nextTx: entry.base ? String(BigInt(entry.base.tx) + 1n) : "0",
  };
}

function readReceipt(parts: ReceiptPart[], requestId: string): Receipt {
  const value = decode<Receipt>(parts);
  if (value?.requestId !== requestId || !validRequestId(requestId) || !validDigest(value.fingerprint) ||
      !validTx(value.tx) || typeof value.result !== "string" ||
      parts.some(part => part.fingerprint !== value.fingerprint)) corrupt();
  return value;
}

function readEntry(parts: Part[], key: string): Entry {
  const entry = decode<Entry>(parts);
  if (!validRevision(entry?.revision) || txKey(entry.revision.tx) !== key) corrupt();
  return entry;
}

class Refusal extends Error {
  constructor(readonly decision: Decision) {
    super(decision.kind);
  }
}

class LegacyParent extends HostError {
  constructor(readonly proposal: Proposal) {
    super("CapabilityNotInstalled", { feature: "legacy parent upgrade within a synchronous transaction" });
  }
}

async function legacyParentDigest(doc: Doc, revision: Revision): Promise<string> {
  const bytes = new TextEncoder().encode(canonical({ schema: "mayotray.legacy-state/1", doc, revision }));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("");
}

export type SqliteCommitProjection = (doc: Doc, entry: Entry) => undefined;

export class SqliteStorage implements StorageAdapter {
  readonly supportsReceiptPruning = true;
  #storage: SqliteBackend;
  #project: SqliteCommitProjection | undefined;
  #incrementalVacuum: boolean;

  constructor(storage: SqliteBackend, options?: { project?: SqliteCommitProjection; incrementalVacuum?: boolean }) {
    initialize(storage);
    this.#storage = storage;
    this.#project = options?.project;
    this.#incrementalVacuum = options?.incrementalVacuum === true;
  }

  #head(doc: Doc): Revision | null {
    const [row] = this.#storage.sql.exec<{ tx_key: string; digest: string; engine: string }>(
      "SELECT tx_key, digest, engine FROM head WHERE doc = ?", doc,
    );
    if (!row) return null;
    const revision = { tx: unpad(row.tx_key), digest: row.digest, engine: row.engine };
    if (!validRevision(revision)) corrupt();
    return revision;
  }

  #receiptParts(doc: Doc, requestId: string): ReceiptPart[] {
    return [...this.#storage.sql.exec<ReceiptPart>(
      "SELECT part, part_count, body, fingerprint FROM receipts WHERE doc = ? AND request_id = ? ORDER BY part",
      doc, requestId,
    )];
  }

  async head(doc: Doc): Promise<Revision | null> {
    return this.#head(doc);
  }

  async historyIdentity(doc: Doc): Promise<string> {
    const { sql } = this.#storage;
    const lookup = () => [...sql.exec<{ incarnation: string | null }>(
      "SELECT incarnation FROM head WHERE doc = ?", doc,
    )][0];
    let row = lookup();
    if (row?.incarnation === null) {
      row = transaction(this.#storage, () => {
        sql.exec("UPDATE head SET incarnation = ? WHERE doc = ? AND incarnation IS NULL", crypto.randomUUID(), doc);
        return lookup();
      });
    }
    if (!row) throw new HostError("SourceUnavailable", { doc });
    if (!row.incarnation) corrupt();
    return canonical(["cloudflare-sqlite", doc, row.incarnation]);
  }

  #floor(doc: Doc): Tx {
    const [row] = this.#storage.sql.exec<{ floor_key: string }>("SELECT floor_key FROM retention WHERE doc = ?", doc);
    return row ? unpad(row.floor_key) : "0";
  }

  async floor(doc: Doc) {
    return this.#floor(doc);
  }

  #checkFloor(doc: Doc, key: string) {
    const floor = this.#floor(doc);
    if (key < txKey(floor)) throw new HostError("BelowFloor", { floor });
  }

  #entryParts(doc: Doc, key: string): Part[] {
    return [...this.#storage.sql.exec<Part>(
      "SELECT part, part_count, body FROM journal WHERE doc = ? AND tx_key = ? ORDER BY part", doc, key,
    )];
  }

  #entry(doc: Doc, key: string) {
    return readEntry(this.#entryParts(doc, key), key);
  }

  readHead(doc: Doc): Revision | null {
    return this.#head(doc);
  }

  async receipt(doc: Doc, requestId: string): Promise<Receipt | null> {
    const parts = this.#receiptParts(doc, requestId);
    return parts.length ? readReceipt(parts, requestId) : null;
  }

  readRows(doc: Doc): Row[] {
    const rows: Row[] = [];
    let id: RowId | undefined;
    let parts: Part[] = [];
    const append = (row: RowId) => {
      const body = decodeText(parts);
      checkJson(body);
      rows.push({ ...row, body });
    };
    for (const part of this.#storage.sql.exec<LivePart>(
      "SELECT relation, key, part, part_count, body FROM live WHERE doc = ? ORDER BY relation, key, part", doc,
    )) {
      if (id?.relation !== part.relation || id.key !== part.key) {
        if (id) append(id);
        id = { relation: part.relation, key: part.key };
        checkRow(id);
        parts = [];
      }
      parts.push(part);
    }
    if (id) append(id);
    return rows;
  }

  #range(doc: Doc, after: Tx, through: Tx): Entry[] {
    const entries: Entry[] = [];
    const end = BigInt(through);
    let expected = BigInt(after) + 1n;
    let key: string | undefined;
    let parts: Part[] = [];
    function append(groupKey: string) {
      if (unpad(groupKey) !== String(expected++)) corrupt();
      entries.push(readEntry(parts, groupKey));
    }
    for (const part of this.#storage.sql.exec<JournalPart>(
      "SELECT tx_key, part, part_count, body FROM journal WHERE doc = ? AND tx_key > ? AND tx_key <= ? ORDER BY tx_key, part",
      doc, txKey(after), txKey(through),
    )) {
      if (part.tx_key !== key) {
        if (key !== undefined) append(key);
        key = part.tx_key;
        parts = [];
      }
      parts.push(part);
    }
    if (key !== undefined) append(key);
    if (expected !== end + 1n) corrupt();
    return entries;
  }

  async range(doc: Doc, after: Tx, through: Tx, includeCommit = false): Promise<Entry[]> {
    const head = this.#head(doc);
    if (!head) corrupt();
    const startKey = txKey(after);
    const endKey = txKey(through);
    if (startKey > endKey || endKey > txKey(head.tx)) throw new HostError("InvalidRequest");
    this.#checkFloor(doc, startKey);
    const entries = this.#range(doc, after, through);
    if (!includeCommit) return entries.map(entry => {
      if (entry.commit?.header.buildDigest) return entry;
      const { commit, targetState, ...legacy } = entry;
      return legacy;
    });
    return entries;
  }

  #checkpoint(doc: Doc, at: string): Checkpoint {
    const { sql } = this.#storage;
    let upper = at;
    for (;;) {
      const [row] = sql.exec<{ tx_key: string }>(
        "SELECT tx_key FROM checkpoints WHERE doc = ? AND tx_key <= ? ORDER BY tx_key DESC LIMIT 1", doc, upper,
      );
      if (!row) corrupt();
      const tx = unpad(row.tx_key);
      try {
        const checkpoint = decode<Checkpoint>([...sql.exec<Part>(
          "SELECT part, part_count, body FROM checkpoints WHERE doc = ? AND tx_key = ? ORDER BY part", doc, row.tx_key,
        )]);
        if (!validRevision(checkpoint?.revision) || checkpoint.revision.tx !== tx || !Array.isArray(checkpoint.rows)) corrupt();
        return checkpoint;
      } catch (error) {
        if (!(error instanceof HostError) || error.code !== "CorruptHistory" || tx === "0") throw error;
        upper = txKey(String(BigInt(tx) - 1n));
      }
    }
  }

  async load(doc: Doc, at?: Tx): ReturnType<StorageAdapter["load"]> {
    const head = this.#head(doc);
    if (!head) return null;
    const tx = at ?? head.tx;
    const key = txKey(tx);
    if (key > txKey(head.tx)) throw new HostError("InvalidRequest");
    this.#checkFloor(doc, key);
    const entry = this.#entry(doc, key);
    const { revision } = entry;
    if (tx === head.tx && !sameRevision(head, revision)) corrupt();
    const checkpoint = this.#checkpoint(doc, key);
    const anchorEntry = checkpoint.revision.tx === tx ? entry : this.#entry(doc, txKey(checkpoint.revision.tx));
    return { checkpoint, tail: this.#range(doc, checkpoint.revision.tx, tx), at: revision,
      ...(anchorEntry.commit && { anchorEntry }) };
  }

  #pruneReceipts(doc: Doc, cutoff: string) {
    const { sql } = this.#storage;
    const candidates = [...sql.exec<{ request_id: string; tx_key: string }>(
      `SELECT request_id, tx_key FROM receipts WHERE doc = ? AND part = 0 AND tx_key < ?
       ORDER BY tx_key, request_id LIMIT ?`, doc, cutoff, receiptPruneLimit,
    )];
    for (const { request_id: id, tx_key: indexed } of candidates) {
      const key = txKey(readReceipt(this.#receiptParts(doc, id), id).tx);
      if (indexed !== "" && key !== indexed) corrupt();
      if (key >= cutoff) {
        sql.exec("UPDATE receipts SET tx_key = ? WHERE doc = ? AND request_id = ? AND part = 0", key, doc, id);
        continue;
      }
      sql.exec("INSERT INTO pruned_receipts (doc, request_id) VALUES (?, ?)", doc, id);
      sql.exec("DELETE FROM receipts WHERE doc = ? AND request_id = ?", doc, id);
    }
  }

  compact(doc: Doc, floor: Tx, checkpoint: Checkpoint, commitDigest: string, options?: CompactOptions) {
    return writeResult(this.#storage, () => this.#compact(doc, floor, checkpoint, commitDigest, options));
  }

  #compact(doc: Doc, floor: Tx, checkpoint: Checkpoint, commitDigest: string, options?: CompactOptions) {
    const key = txKey(checkpoint.revision.tx);
    const cutoff = receiptPruneCutoff(checkpoint.revision.tx, options);
    const parts = split(canonical(checkpoint));
    const { sql } = this.#storage;
    transaction(this.#storage, () => {
      if (this.#floor(doc) !== floor || key <= txKey(floor)) throw new HostError("Conflict");
      const entry = this.#entryParts(doc, key);
      if (!entry.length || readEntry(entry, key).commit?.commitDigest !== commitDigest) throw new HostError("Conflict");
      sql.exec("DELETE FROM checkpoints WHERE doc = ? AND tx_key <= ?", doc, key);
      for (const [part, body] of parts.entries()) sql.exec(
        "INSERT INTO checkpoints (doc, tx_key, part, part_count, body) VALUES (?, ?, ?, ?, ?)",
        doc, key, part, parts.length, body,
      );
      sql.exec("DELETE FROM journal WHERE doc = ? AND tx_key < ?", doc, key);
      if (cutoff !== undefined) this.#pruneReceipts(doc, txKey(cutoff));
      sql.exec("INSERT OR REPLACE INTO retention (doc, floor_key) VALUES (?, ?)", doc, key);
      if (this.#incrementalVacuum) {
        const [mode] = sql.exec<{ auto_vacuum: number }>("PRAGMA auto_vacuum");
        if (mode?.auto_vacuum === 2) Array.from(sql.exec("PRAGMA incremental_vacuum(256)"));
      }
    });
  }

  commit(doc: Doc, proposal: Proposal): Promise<Decision> {
    return writeResult(this.#storage, () => this.#commit(doc, proposal)).catch(async error => {
      if (!(error instanceof LegacyParent)) throw error;
      const staged = error.proposal;
      const digest = await legacyParentDigest(doc, staged.entry.base!);
      return this.#commit(doc, staged, digest);
    });
  }

  #commit(doc: Doc, proposal: Proposal, legacy?: string): Decision {
    const { entry, receipt } = proposal;
    let prepared;
    try {
      prepared = prepare(proposal);
    } catch {
      prepared = undefined;
    }
    const { sql } = this.#storage;
    let prior: ReceiptPart[] | undefined;
    try {
      prior = transaction(this.#storage, () => {
        const found = this.#receiptParts(doc, receipt.requestId);
        if (found.length) {
          if (found[0]!.fingerprint !== receipt.fingerprint) throw new Refusal({ kind: "mismatch" });
          return found;
        }
        const [expired] = sql.exec("SELECT 1 FROM pruned_receipts WHERE doc = ? AND request_id = ?", doc, receipt.requestId);
        if (expired) throw new Refusal({ kind: "mismatch" });
        const head = this.#head(doc);
        if (entry.base !== null && !validRevision(entry.base)) corrupt();
        if (!sameRevision(head, entry.base)) throw new Refusal({ kind: "conflict", head });
        if (!prepared || prepared.nextTx !== entry.revision.tx ||
            (head ? entry.revision.engine !== head.engine : !prepared.snapshot)) corrupt();
        const previous = head ? this.#entry(doc, txKey(head.tx)) : undefined;
        if (previous && !sameRevision(head, previous.revision)) corrupt();
        const parent = previous?.commit?.commitDigest ?? null;
        if (previous?.commit && !validDigest(parent)) corrupt();
        if (entry.commit) {
          if (!validDigest(entry.commit.commitDigest) || !entry.commit.header) corrupt();
          if (head && parent === null && legacy === undefined) throw new LegacyParent(structuredClone(proposal));
          if (entry.commit.header.parentCommitDigest !== (parent ?? legacy ?? null)) {
            throw new Refusal({ kind: "conflict", head });
          }
        } else if (parent !== null) corrupt();
        const { key, journal, snapshot, changes } = prepared;
        const [occupied] = sql.exec(`SELECT 1 AS present FROM journal WHERE doc = ? AND tx_key = ?
          UNION ALL SELECT 1 FROM checkpoints WHERE doc = ? AND tx_key = ? LIMIT 1`, doc, key, doc, key);
        if (occupied) corrupt();
        for (const change of changes) {
          let count = 0;
          for (const part of sql.exec<Part>(
            "SELECT part, part_count, body FROM live WHERE doc = ? AND relation = ? AND key = ? ORDER BY part",
            doc, change.relation, change.key,
          )) verifyBytes(part, change.before, count++);
          if (count !== change.before.length) corrupt();
          if (count) sql.exec("DELETE FROM live WHERE doc = ? AND relation = ? AND key = ?", doc, change.relation, change.key);
          for (const [part, body] of change.after.entries()) sql.exec(
            "INSERT INTO live (doc, relation, key, part, part_count, body) VALUES (?, ?, ?, ?, ?, ?)",
            doc, change.relation, change.key, part, change.after.length, body,
          );
        }
        for (const [part, body] of journal.entries()) sql.exec(
          "INSERT INTO journal (doc, tx_key, part, part_count, body) VALUES (?, ?, ?, ?, ?)",
          doc, key, part, journal.length, body,
        );
        if (snapshot) {
          const live = sql.exec<LivePart>(
            "SELECT relation, key, part, part_count, body FROM live WHERE doc = ? ORDER BY relation, key, part", doc,
          )[Symbol.iterator]();
          for (const row of snapshot.rows) {
            for (const [index] of row.parts.entries()) {
              const next = live.next();
              if (next.done || next.value.relation !== row.relation || next.value.key !== row.key) corrupt();
              verifyBytes(next.value, row.parts, index);
            }
          }
          if (!live.next().done) corrupt();
          for (const [part, body] of snapshot.parts.entries()) sql.exec(
            "INSERT INTO checkpoints (doc, tx_key, part, part_count, body) VALUES (?, ?, ?, ?, ?)",
            doc, key, part, snapshot.parts.length, body,
          );
        }
        for (const [part, body] of prepared.receipt.entries()) sql.exec(
          "INSERT INTO receipts (doc, request_id, fingerprint, part, part_count, body, tx_key) VALUES (?, ?, ?, ?, ?, ?, ?)",
          doc, receipt.requestId, receipt.fingerprint, part, prepared.receipt.length, body, key,
        );
        sql.exec(`INSERT INTO head (doc, tx_key, digest, engine, incarnation) VALUES (?, ?, ?, ?, ?)
          ON CONFLICT (doc) DO UPDATE SET tx_key = excluded.tx_key, digest = excluded.digest, engine = excluded.engine`,
        doc, key, entry.revision.digest, entry.revision.engine, head ? null : crypto.randomUUID());
        if (this.#project && this.#project(doc, entry) !== undefined) {
          throw new HostError("InvalidCommitProjection");
        }
      });
    } catch (error) {
      if (error instanceof Refusal) return error.decision;
      throw error;
    }
    return prior ? { kind: "duplicate", receipt: readReceipt(prior, receipt.requestId) } :
      { kind: "committed", receipt: { ...receipt } };
  }
}
