import { HostError, isDigest, isRevision, isTx } from "./brain.js";
import { canonical, parseCanonical } from "./canonical.js";
import { receiptPruneCutoff, receiptPruneLimit } from "./compaction.js";
import { legacyCommitDigest, pinOf } from "./evidence.js";
import { corrupt, orderedRows, patchRows, sameRevision, sha256 } from "./history.js";
import type { ExecutableSlice, SealedSlice, SliceArchive } from "./slice.js";
import { checkProposal, searchTime, timeWindow, validReceipt } from "./storage.js";
import type { Checkpoint, Decision, Entry, Receipt, Revision, Row, StorageAdapter } from "./types.js";

// Structural ports keep Host independent of any particular KV implementation.
type Key = readonly string[];
type Value = { value: Uint8Array; version: string };
type Write = { key: Key; value: Uint8Array } | { key: Key; delete: true };
type Reader = {
  get(key: Key): Value | null;
  scan(prefix: Key, options?: { after?: Key; limit?: number; reverse?: boolean }): [Key, Value][];
};
export interface TransactionalStore {
  read<T>(fn: (reader: Reader) => T): Promise<T>;
  commit(checks: readonly { key: Key; version: string | null }[], writes: readonly Write[]): Promise<"committed" | "conflict">;
}
export interface ImmutableStore {
  get(key: Key): Promise<{ value: Uint8Array } | null>;
  putIfAbsent(key: Key, value: Uint8Array): Promise<{ value: Uint8Array }>;
}
type Meta = { head: Revision; floor: string; digest: string | null; incarnation?: string };
const encode = new TextEncoder();
const decode = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const slot = (tx: string) => tx.padStart(20, "0");
const put = (key: Key, data: unknown): Write => ({ key, value: encode.encode(canonical(data)) });
const remove = (key: Key): Write => ({ key, delete: true });
function unpack<T>(value: Pick<Value, "value"> | null): T {
  if (!value) corrupt();
  try { return parseCanonical(decode.decode(value.value), value.value.byteLength) as T; }
  catch { return corrupt(); }
}

/** Preserve replay windows separately from the live log. Share Wasm bytes by digest in one namespace. */
export function createKvSliceArchive<S>(kv: ImmutableStore, namespace: string): SliceArchive<S> {
  if (typeof namespace !== "string" || !namespace || !namespace.isWellFormed() ||
      typeof kv?.putIfAbsent !== "function" || typeof kv.get !== "function") throw new HostError("InvalidRequest");
  const key = (kind: string, id: string) => ["mayotray.archive/1", namespace, kind, id];
  function required(slice: ExecutableSlice<S>) {
    if (slice?.schema !== "mayotray.slice/1" || !Array.isArray(slice.tail)) corrupt();
    return new Set([pinOf(slice.anchor.commit).buildDigest, ...slice.tail.map(e => pinOf(e.commit).buildDigest)]);
  }
  async function verified(bytes: Uint8Array | undefined, id: string) {
    if (!bytes) throw new HostError("BuildUnavailable");
    const copy = new Uint8Array(bytes);
    if (await sha256(copy) !== id) throw new HostError("BuildMismatch");
    return copy;
  }
  return {
    async put(id, sealed) {
      const { slice, builds } = structuredClone(sealed);
      const text = canonical(slice);
      for (const digest of required(slice)) {
        const bytes = await verified(builds[digest], digest);
        const winner = await kv.putIfAbsent(key("build", digest), bytes);
        await verified(winner.value, digest);
      }
      const winner = await kv.putIfAbsent(key("slice", id), encode.encode(text));
      if (decode.decode(winner.value) !== text) throw new HostError("ArchiveConflict");
    },
    async get(id) {
      const data = await kv.get(key("slice", id));
      if (!data) return null;
      const slice = parseCanonical(decode.decode(data.value), data.value.byteLength) as ExecutableSlice<S>;
      const builds: SealedSlice<S>["builds"] = {};
      for (const digest of required(slice)) {
        builds[digest] = await verified((await kv.get(key("build", digest)))?.value, digest);
      }
      return { slice, builds };
    },
  };
}

function metadata(raw: Pick<Value, "value"> | null) {
  if (!raw) return null;
  const meta = unpack<Meta>(raw);
  if (!isRevision(meta?.head) || (meta.digest !== null && !isDigest(meta.digest)) ||
      !isTx(meta.floor) || BigInt(meta.floor) > BigInt(meta.head.tx) ||
      (meta.incarnation !== undefined && (typeof meta.incarnation !== "string" || !meta.incarnation))) corrupt();
  return meta;
}

export async function kvHistoryIdentity(kv: ImmutableStore, namespace: string, doc: string) {
  const meta = metadata(await kv.get(["mayotray.host/1", namespace, doc, "meta"]));
  if (!meta?.incarnation) throw new HostError("Forbidden");
  return canonical([namespace, doc, meta.incarnation]);
}

function bounds(meta: Meta, after: string, through: string) {
  if (!isTx(after) || !isTx(through) || BigInt(after) > BigInt(through) ||
      BigInt(through) > BigInt(meta.head.tx)) throw new HostError("InvalidRequest");
  if (BigInt(after) < BigInt(meta.floor)) throw new HostError("BelowFloor", { floor: meta.floor });
}

export function createKvStorage(kv: TransactionalStore, namespace: string): StorageAdapter {
  if (typeof namespace !== "string" || !namespace || !namespace.isWellFormed() ||
      typeof kv?.read !== "function" || typeof kv.commit !== "function") throw new HostError("InvalidRequest");
  const key = (doc: string, ...path: string[]) => ["mayotray.host/1", namespace, doc, ...path];
  const metaAt = (r: Reader, doc: string) => metadata(r.get(key(doc, "meta")));
  function entryAt(r: Reader, doc: string, tx: string) {
    const entry = unpack<Entry>(r.get(key(doc, "entry", slot(tx))));
    if (!isRevision(entry?.revision) || entry.revision.tx !== tx) corrupt();
    return entry;
  }
  function entries(r: Reader, doc: string, after: string, through: string) {
    const tail: Entry[] = [];
    for (let i = BigInt(after) + 1n; i <= BigInt(through); i++) tail.push(entryAt(r, doc, String(i)));
    return tail;
  }
  function checkpointAt(r: Reader, doc: string, tx: string, floor: string) {
    const prefix = key(doc, "checkpoint");
    let after: Key = [...prefix, slot(tx), ""];
    for (;;) {
      const found = r.scan(prefix, { after, reverse: true, limit: 1 })[0];
      if (!found) corrupt();
      after = found[0];
      if (after.length !== prefix.length + 1) continue;
      const id = after.at(-1)!;
      if (id < slot(floor)) corrupt();
      let checkpoint: Checkpoint;
      try {
        checkpoint = unpack<Checkpoint>(found[1]);
      } catch (error) {
        if (!(error instanceof HostError) || error.code !== "CorruptHistory") throw error;
        continue;
      }
      if (!isRevision(checkpoint?.revision) || slot(checkpoint.revision.tx) !== id || !Array.isArray(checkpoint.rows)) continue;
      const anchorEntry = entryAt(r, doc, checkpoint.revision.tx);
      if (sameRevision(anchorEntry.revision, checkpoint.revision)) return { checkpoint, anchorEntry };
    }
  }
  function receiptAt(r: Reader, doc: string, id: string) {
    const raw = r.get(key(doc, "receipt", id));
    if (!raw) return null;
    const value = unpack<Receipt>(raw);
    if (!validReceipt(value) || value.requestId !== id) corrupt();
    return value;
  }

  return {
    supportsReceiptPruning: true,
    async historyIdentity(doc) {
      const id = key(doc, "meta");
      for (;;) {
        const raw = await kv.read(r => r.get(id));
        const meta = metadata(raw);
        if (!meta || !raw) throw new HostError("SourceUnavailable", { doc });
        if (meta.incarnation) return canonical([namespace, doc, meta.incarnation]);
        const incarnation = crypto.randomUUID();
        if (await kv.commit([{ key: id, version: raw.version }], [put(id, { ...meta, incarnation })]) === "committed") {
          return canonical([namespace, doc, incarnation]);
        }
      }
    },
    head: doc => kv.read(r => metaAt(r, doc)?.head ?? null),
    floor: doc => kv.read(r => metaAt(r, doc)?.floor ?? "0"),
    headCommitDigest: doc => kv.read(r => metaAt(r, doc)?.digest ?? null),
    receipt: (doc, id) => kv.read(r => receiptAt(r, doc, id)),
    range: (doc, after, through) => kv.read(r => {
      bounds(metaAt(r, doc) ?? corrupt(), after, through);
      return entries(r, doc, after, through);
    }),
    timeWindow: (doc, floor, through, cutoff) => kv.read(r => {
      const meta = metaAt(r, doc) ?? corrupt();
      bounds(meta, floor, through);
      if (!isTx(cutoff)) throw new HostError("InvalidRequest");
      const at = (tx: string) => {
        const entry = entryAt(r, doc, tx);
        if (tx === meta.head.tx && (!sameRevision(entry.revision, meta.head) ||
            (entry.commit?.commitDigest ?? null) !== meta.digest)) corrupt();
        return entry;
      };
      return timeWindow(floor, through, at, () => searchTime(floor, through, cutoff, at));
    }),
    load: (doc, at) => kv.read(r => {
      const meta = metaAt(r, doc);
      if (!meta) return null;
      const tx = at ?? meta.head.tx;
      bounds(meta, tx, tx);
      const { checkpoint, anchorEntry } = checkpointAt(r, doc, tx, meta.floor);
      const tail = entries(r, doc, checkpoint.revision.tx, tx);
      const last = tail.at(-1) ?? anchorEntry;
      if (tx === meta.head.tx && (!sameRevision(last.revision, meta.head) ||
          (last.commit?.commitDigest ?? null) !== meta.digest)) corrupt();
      return { checkpoint, tail, at: last.revision, ...(anchorEntry.commit && { anchorEntry }) };
    }),
    async commit(doc, proposal): Promise<Decision> {
      const staged = structuredClone(proposal);
      const { entry, checkpoint, receipt } = staged;
      const metaKey = key(doc, "meta");
      const receiptKey = key(doc, "receipt", receipt.requestId);
      if (entry.base !== null && !isRevision(entry.base)) corrupt();
      const legacy = entry.commit && entry.base ? await legacyCommitDigest(doc, entry.base) : null;
      for (;;) {
        const attempt = await kv.read((r): Decision | { version: string | null; writes: Write[] } => {
          const prior = receiptAt(r, doc, receipt.requestId);
          if (prior) return prior.fingerprint === receipt.fingerprint
            ? { kind: "duplicate", receipt: prior } : { kind: "mismatch" };
          if (r.get(key(doc, "pruned", receipt.requestId))) return { kind: "mismatch" };
          const raw = r.get(metaKey), meta = metadata(raw), head = meta?.head ?? null;
          if (!sameRevision(head, entry.base) || (entry.commit &&
              entry.commit.header.parentCommitDigest !== (meta?.digest ?? legacy))) return { kind: "conflict", head };
          if (!entry.commit && meta?.digest) corrupt();
          checkProposal(head, staged);
          const tx = slot(entry.revision.tx);
          if (r.get(key(doc, "entry", tx))) corrupt();
          const writes = [
            put(metaKey, { head: entry.revision, floor: meta?.floor ?? "0", digest: entry.commit?.commitDigest ?? null,
              incarnation: meta?.incarnation ?? crypto.randomUUID() }),
            put(key(doc, "entry", tx), entry), put(receiptKey, receipt),
            put(key(doc, "issued", tx, receipt.requestId), true),
          ];
          // Validate full row equality at checkpoints. Other commits only need touched before-images.
          const rowKey = (row: Pick<Row, "relation" | "key">) => key(doc, "row", row.relation, row.key);
          const before = checkpoint ? r.scan(key(doc, "row")).map(([, v]) => unpack<Row>(v))
            : entry.patch.flatMap(change => {
              const raw = r.get(rowKey(change));
              return raw ? [unpack<Row>(raw)] : [];
            });
          const rows = patchRows(before, entry.patch);
          if (checkpoint) {
            if (!isRevision(checkpoint.revision) || !sameRevision(entry.revision, checkpoint.revision) ||
                canonical(orderedRows(checkpoint.rows)) !== canonical(rows)) corrupt();
            writes.push(put(key(doc, "checkpoint", tx), { revision: entry.revision, rows }));
          }
          for (const change of entry.patch) {
            const { relation, key: id, after } = change;
            writes.push(after === null ? remove(rowKey(change)) : put(rowKey(change), { relation, key: id, body: after }));
          }
          return { version: raw?.version ?? null, writes };
        });
        if ("kind" in attempt) return attempt;
        const result = await kv.commit([{ key: metaKey, version: attempt.version }, { key: receiptKey, version: null }],
          attempt.writes);
        if (result === "committed") return { kind: "committed", receipt };
        // A concurrent writer won. Resolve a duplicate receipt before reporting a stale base.
      }
    },
    async compact(doc, floor, checkpoint, commitDigest, options) {
      const tx = checkpoint.revision.tx, cutoff = receiptPruneCutoff(tx, options);
      const metaKey = key(doc, "meta");
      for (;;) {
        const { version, writes } = await kv.read(r => {
          const raw = r.get(metaKey), meta = metadata(raw);
          if (!raw || !meta || meta.floor !== floor || !isTx(tx) || BigInt(tx) <= BigInt(floor) ||
              BigInt(tx) > BigInt(meta.head.tx)) throw new HostError("Conflict");
          const entry = entryAt(r, doc, tx);
          if (entry.commit?.commitDigest !== commitDigest || !sameRevision(entry.revision, checkpoint.revision)) {
            throw new HostError("Conflict");
          }
          const writes = [put(metaKey, { ...meta, floor: tx }),
            put(key(doc, "checkpoint", slot(tx)), { ...checkpoint, rows: orderedRows(checkpoint.rows) })];
          // Delete only the retired interval. Avoid loading retained patch and checkpoint bodies.
          for (let i = BigInt(floor); i < BigInt(tx); i++) {
            const id = slot(String(i));
            writes.push(remove(key(doc, "entry", id)), remove(key(doc, "checkpoint", id)));
          }
          if (cutoff !== undefined) {
            for (const [k] of r.scan(key(doc, "issued"), { limit: receiptPruneLimit })) {
              if (k[4]! >= slot(cutoff)) break;
              writes.push(remove(k), remove(key(doc, "receipt", k[5]!)), put(key(doc, "pruned", k[5]!), true));
            }
          }
          return { version: raw.version, writes };
        });
        if (await kv.commit([{ key: metaKey, version }], writes) === "committed") return;
      }
    },
  };
}
