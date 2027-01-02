import { fields, HostError, isRevision, isTx } from "./brain.js";
import { canonical, parseCanonical } from "./canonical.js";
import { receiptPruneCutoff, receiptPruneLimit } from "./compaction.js";
import { legacyCommitDigest } from "./evidence.js";
import { compareText, corrupt, orderedRows, patchRows, sameRevision } from "./history.js";
import { checkProposal, searchTime, timeWindow, validReceipt, validRequestId } from "./storage.js";
import type {
  Checkpoint, CommitGuard, CompactOptions, Decision, Doc, Entry, Proposal, Receipt, Revision, Row, StorageAdapter, Tx,
} from "./types.js";

type Document = {
  floor: Tx;
  head: Revision;
  rows: Row[];
  entries: Map<Tx, Entry>;
  checkpoints: Map<Tx, Checkpoint>;
  receipts: Map<string, Receipt>;
  prunedRequestIds: Set<string>;
};

type StoredDocument = {
  floor?: Tx;
  doc: Doc;
  head: Revision;
  rows: Row[];
  entries: Entry[];
  checkpoints: Checkpoint[];
  receipts: Receipt[];
  prunedRequestIds?: string[];
};

function entriesBetween(document: Document, after: Tx, through: Tx): Entry[] {
  const entries: Entry[] = [];
  const end = BigInt(through);
  for (let tx = BigInt(after) + 1n; tx <= end; tx++) {
    const entry = document.entries.get(String(tx));
    if (!entry) corrupt();
    entries.push(entry);
  }
  return entries;
}

function distinct<K, V>(values: V[], keyOf: (value: V) => K): Map<K, V> {
  const result = new Map<K, V>();
  for (const value of values) {
    const key = keyOf(value);
    if (result.has(key)) corrupt();
    result.set(key, value);
  }
  return result;
}

function compareTx(a: Tx, b: Tx): number {
  return a.length - b.length || compareText(a, b);
}

export class MemoryStorage implements StorageAdapter {
  readonly supportsReceiptPruning = true;
  readonly supportsCommitGuard = true;
  #documents = new Map<Doc, Document>();
  #staging = false;
  #generation = 0;

  get generation(): number {
    return this.#generation;
  }

  async head(doc: Doc): Promise<Revision | null> {
    return structuredClone(this.#documents.get(doc)?.head ?? null);
  }

  headCommitDigest(doc: Doc): string | null {
    const document = this.#documents.get(doc);
    return document?.entries.get(document.head.tx)?.commit?.commitDigest ?? null;
  }

  async floor(doc: Doc): Promise<Tx> {
    return this.#documents.get(doc)?.floor ?? "0";
  }

  async receipt(doc: Doc, requestId: string): Promise<Receipt | null> {
    return structuredClone(this.#documents.get(doc)?.receipts.get(requestId) ?? null);
  }

  async load(doc: Doc, at?: Tx): ReturnType<StorageAdapter["load"]> {
    const document = this.#documents.get(doc);
    if (!document) return null;
    const tx = at ?? document.head.tx;
    if (!isTx(tx) || compareTx(tx, document.head.tx) > 0) throw new HostError("InvalidRequest");
    if (compareTx(tx, document.floor) < 0) throw new HostError("BelowFloor", { floor: document.floor });
    const revision = document.entries.get(tx)?.revision;
    if (!revision || (tx === document.head.tx && !sameRevision(revision, document.head))) corrupt();
    let checkpoint: Checkpoint | undefined;
    for (const [candidate, value] of document.checkpoints) {
      if (compareTx(candidate, tx) <= 0 && (!checkpoint || compareTx(candidate, checkpoint.revision.tx) > 0)) {
        checkpoint = value;
      }
    }
    if (!checkpoint) corrupt();
    const anchorEntry = document.entries.get(checkpoint.revision.tx);
    if (!anchorEntry) corrupt();
    return structuredClone({ checkpoint, tail: entriesBetween(document, checkpoint.revision.tx, tx), at: revision,
      ...(anchorEntry.commit && { anchorEntry }) });
  }

  async range(doc: Doc, after: Tx, through: Tx): Promise<Entry[]> {
    const document = this.#documents.get(doc);
    if (!document) corrupt();
    if (!isTx(after) || !isTx(through) || compareTx(after, through) > 0 ||
        compareTx(through, document.head.tx) > 0) {
      throw new HostError("InvalidRequest");
    }
    if (compareTx(after, document.floor) < 0) throw new HostError("BelowFloor", { floor: document.floor });
    return structuredClone(entriesBetween(document, after, through));
  }

  async timeWindow(doc: Doc, floor: Tx, through: Tx, cutoff: string) {
    const document = this.#documents.get(doc);
    if (!document) corrupt();
    if (!isTx(floor) || !isTx(through) || !isTx(cutoff) || compareTx(floor, through) > 0 ||
        compareTx(through, document.head.tx) > 0) throw new HostError("InvalidRequest");
    if (compareTx(floor, document.floor) < 0) throw new HostError("BelowFloor", { floor: document.floor });
    const entryAt = (tx: Tx) => document.entries.get(tx) ?? corrupt();
    return structuredClone(timeWindow(floor, through, entryAt, () => searchTime(floor, through, cutoff, entryAt)));
  }

  async compact(doc: Doc, floor: Tx, checkpoint: Checkpoint, commitDigest: string, options?: CompactOptions) {
    const document = this.#documents.get(doc);
    const tx = checkpoint.revision.tx;
    const cutoff = receiptPruneCutoff(tx, options);
    if (this.#staging || !document || floor !== document.floor || compareTx(tx, floor) <= 0 ||
        document.entries.get(tx)?.commit?.commitDigest !== commitDigest) throw new HostError("Conflict");
    const checkpoints = new Map(document.checkpoints).set(tx, structuredClone(checkpoint));
    const entries = new Map(document.entries);
    for (const key of checkpoints.keys()) if (compareTx(key, tx) < 0) checkpoints.delete(key);
    for (const key of entries.keys()) if (compareTx(key, tx) < 0) entries.delete(key);
    let { receipts, prunedRequestIds } = document;
    if (cutoff !== undefined) {
      receipts = new Map(receipts);
      prunedRequestIds = new Set(prunedRequestIds);
      for (const [id, receipt] of receipts) {
        if (compareTx(receipt.tx, cutoff) >= 0 || document.receipts.size - receipts.size >= receiptPruneLimit) break;
        receipts.delete(id);
        prunedRequestIds.add(id);
      }
    }
    this.#documents.set(doc, { ...document, entries, checkpoints, floor: tx, receipts, prunedRequestIds });
  }

  protected beforePublish(): void {}

  async commit(doc: Doc, proposal: Proposal, guard?: CommitGuard): Promise<Decision> {
    if (this.#staging) throw new Error("Reentrant memory commit");
    const staged = structuredClone(proposal);
    const { entry, receipt, checkpoint } = staged;
    const before = this.#documents.get(doc)?.head;
    const legacy = before && entry.commit && this.headCommitDigest(doc) === null
      ? await legacyCommitDigest(doc, before) : null;
    const document = this.#documents.get(doc);
    if (document?.prunedRequestIds.has(receipt.requestId)) return { kind: "mismatch" };
    const prior = document?.receipts.get(receipt.requestId);
    if (prior) {
      return prior.fingerprint === receipt.fingerprint
        ? { kind: "duplicate", receipt: structuredClone(prior) }
        : { kind: "mismatch" };
    }
    const head = document?.head ?? null;
    if (entry.base !== null && !isRevision(entry.base)) corrupt();
    if (!sameRevision(head, entry.base)) return { kind: "conflict", head: structuredClone(head) };
    const digest = this.headCommitDigest(doc);
    if (entry.commit) {
      const parent = head ? digest ?? (sameRevision(head, before ?? null) ? legacy : null) : null;
      if ((head && parent === null) || entry.commit.header.parentCommitDigest !== parent) {
        return { kind: "conflict", head: structuredClone(head) };
      }
    } else if (digest !== null) corrupt();
    checkProposal(head, staged);
    if (document?.entries.has(entry.revision.tx)) corrupt();
    const rows = patchRows(document?.rows ?? [], entry.patch);
    const entries = new Map(document?.entries).set(entry.revision.tx, entry);
    const checkpoints = new Map(document?.checkpoints);
    const receipts = new Map(document?.receipts);
    this.#staging = true;
    try {
      this.beforePublish();
      if (checkpoint) {
        if (!isRevision(checkpoint.revision) || !sameRevision(checkpoint.revision, entry.revision) ||
            canonical(orderedRows(checkpoint.rows)) !== canonical(rows)) corrupt();
        checkpoints.set(entry.revision.tx, { revision: entry.revision, rows });
      }
      receipts.set(receipt.requestId, receipt);
      if (guard && guard(key => structuredClone(this.#documents.get(key)?.head ?? null)) !== true) {
        return { kind: "conflict", head: structuredClone(head) };
      }
      this.#documents.set(doc, { head: entry.revision, rows, entries, checkpoints, receipts, floor: document?.floor ?? "0",
        prunedRequestIds: document?.prunedRequestIds ?? new Set() });
      return { kind: "committed", receipt: structuredClone(receipt) };
    } finally {
      this.#staging = false;
    }
  }

  exportBytes(): Uint8Array {
    const documents: StoredDocument[] = [...this.#documents].sort(([a], [b]) => compareText(a, b))
      .map(([doc, state]) => ({
        doc,
        ...(state.floor !== "0" && { floor: state.floor }),
        head: state.head,
        rows: state.rows,
        entries: [...state.entries.values()].sort((a, b) => compareTx(a.revision.tx, b.revision.tx)),
        checkpoints: [...state.checkpoints.values()].sort((a, b) => compareTx(a.revision.tx, b.revision.tx)),
        receipts: [...state.receipts.values()].sort((a, b) => compareText(a.requestId, b.requestId)),
        ...(state.prunedRequestIds.size && { prunedRequestIds: [...state.prunedRequestIds].sort(compareText) }),
      }));
    return new TextEncoder().encode(canonical({ v: 1, documents }));
  }

  importBytes(bytes: Uint8Array): void {
    if (this.#staging) throw new Error("Cannot import during a memory commit");
    const data = parseCanonical(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes));
    if (!fields(data, "v", "documents") || data.v !== 1 || !Array.isArray(data.documents)) corrupt();
    const documents = new Map<Doc, Document>();
    for (const value of data.documents as StoredDocument[]) {
      const keys = ["doc", "head", "rows", "entries", "checkpoints", "receipts"];
      if (value?.prunedRequestIds !== undefined) keys.push("prunedRequestIds");
      if ((!fields(value, ...keys) && !fields(value, ...keys, "floor")) ||
          typeof value.doc !== "string" || documents.has(value.doc) || !isRevision(value.head) ||
          !Array.isArray(value.entries) || !Array.isArray(value.checkpoints) || !Array.isArray(value.receipts)) corrupt();
      const rows = orderedRows(value.rows);
      const entries = distinct(value.entries, entry => {
        if (!isRevision(entry?.revision)) corrupt();
        return entry.revision.tx;
      });
      const checkpoints = distinct(value.checkpoints, checkpoint => {
        if (!isRevision(checkpoint?.revision)) corrupt();
        return checkpoint.revision.tx;
      });
      if (!value.receipts.every(validReceipt)) corrupt();
      const receipts = distinct(value.receipts.sort((a, b) => compareTx(a.tx, b.tx)), receipt => receipt.requestId);
      const floor = value.floor ?? "0";
      if (!isTx(floor) || compareTx(floor, value.head.tx) > 0) corrupt();
      const { prunedRequestIds: ids = [] } = value;
      if (!Array.isArray(ids) || BigInt(ids.length) > BigInt(floor) ||
          ids.some(id => !validRequestId(id) || receipts.has(id))) corrupt();
      const prunedRequestIds = new Set(ids);
      if (prunedRequestIds.size !== ids.length) corrupt();
      documents.set(value.doc, { head: value.head, rows, entries, checkpoints, receipts, prunedRequestIds, floor });
    }
    this.#documents = documents;
    this.#generation++;
  }

  static importBytes(bytes: Uint8Array): MemoryStorage {
    const storage = new MemoryStorage();
    storage.importBytes(bytes);
    return storage;
  }
}
