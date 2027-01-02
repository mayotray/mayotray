import { HostError, fields, isRevision, isTx } from "./brain.js";
import { canonical, parseCanonical } from "./canonical.js";
import { verifyEntry } from "./evidence.js";
import { corrupt, sha256 } from "./integrity.js";
import type { BrainPort, BrainRevision, Checkpoint, Commit, Doc, Entry, HistoryEntry, Link, Patch, Revision, Row, StorageAdapter, Tx } from "./types.js";
import { EngineError } from "./wasm.js";

const encoder = new TextEncoder();
export const snapshotLimit = 2 * 1024 * 1024;
export const responseLimit = 8 * 1024 * 1024;
const linkPageSize = 128;

export function byteLength(text: string): number {
  return encoder.encode(text).length;
}

export { corrupt, sha256 };

export function codeOf(error: unknown): string | undefined {
  if (error !== null && typeof error === "object" && "code" in error && typeof error.code === "string") {
    return error.code;
  }
}

function stored<T>(decode: () => T): T {
  try {
    return decode();
  } catch (error) {
    if (error instanceof EngineError || codeOf(error) === "EngineMismatch" || codeOf(error) === "CapabilityNotInstalled") {
      throw error;
    }
    corrupt();
  }
}

export function sameRevision(a: Revision | null, b: Revision | null): boolean {
  return a === null || b === null ? a === b : a.tx === b.tx && a.digest === b.digest && a.engine === b.engine;
}

export function compareText(a: string, b: string): number {
  if (a === b) return 0;
  for (let i = 0; i < a.length && i < b.length; i++) {
    const delta = a.codePointAt(i)! - b.codePointAt(i)!;
    if (delta) return delta;
    if (a.codePointAt(i)! > 0xffff) i++;
  }
  return a.length - b.length;
}

type RowId = Pick<Row, "relation" | "key">;

export function compareRows(a: RowId, b: RowId): number {
  return compareText(a.relation, b.relation) || compareText(a.key, b.key);
}

function jsonText(value: unknown): void {
  if (typeof value !== "string") corrupt();
  stored(() => parseCanonical(value));
}

function checkRowId(row: RowId): void {
  if (typeof row.relation !== "string" || !row.relation.length || !row.relation.isWellFormed()) corrupt();
  jsonText(row.key);
}

function rowField(row: object, name: keyof Row): string {
  const field = Object.getOwnPropertyDescriptor(row, name);
  if (!field?.enumerable || typeof field.value !== "string") corrupt();
  return field.value;
}

function sortedRows(rows: Row[]): Row[] {
  if (!Array.isArray(rows)) corrupt();
  const sorted: Row[] = [];
  for (const row of rows) {
    if (row === null || typeof row !== "object" || Array.isArray(row) || Object.keys(row).length !== 3) corrupt();
    sorted.push({ relation: rowField(row, "relation"), key: rowField(row, "key"), body: rowField(row, "body") });
  }
  sorted.sort(compareRows);
  for (let i = 1; i < sorted.length; i++) {
    if (compareRows(sorted[i - 1]!, sorted[i]!) === 0) corrupt();
  }
  return sorted;
}

export function orderedRows(rows: Row[]): Row[] {
  const sorted = sortedRows(rows);
  for (const row of sorted) {
    checkRowId(row);
    jsonText(row.body);
  }
  return sorted;
}

export function stageRows(verifiedBefore: readonly Readonly<Row>[], proposed: Row[]) {
  const rows = sortedRows(proposed);
  const patch: Patch[] = [];
  let cursor = 0;
  for (const row of rows) {
    let before = verifiedBefore[cursor];
    let order = before ? compareRows(before, row) : 1;
    while (before && order < 0) {
      patch.push({ relation: before.relation, key: before.key, before: before.body, after: null });
      before = verifiedBefore[++cursor];
      order = before ? compareRows(before, row) : 1;
    }
    const { relation, key, body } = row;
    if (before && order === 0) {
      cursor++;
      if (before.body === body) continue;
      jsonText(body);
      patch.push({ relation, key, before: before.body, after: body });
    } else {
      checkRowId(row);
      jsonText(body);
      patch.push({ relation, key, before: null, after: body });
    }
  }
  for (; cursor < verifiedBefore.length; cursor++) {
    const { relation, key, body } = verifiedBefore[cursor]!;
    patch.push({ relation, key, before: body, after: null });
  }
  return { rows, patch };
}

export function patchRows(rows: Row[], patch: Patch[]): Row[] {
  return applyVerifiedPatch(orderedRows(rows), patch);
}

export function stagePatch(verifiedBefore: readonly Readonly<Row>[], proposed: Patch[]) {
  const patch = JSON.parse(canonical(proposed)) as Patch[];
  return { rows: applyVerifiedPatch(verifiedBefore, patch), patch };
}

export function applyVerifiedPatch(rows: readonly Readonly<Row>[], patch: Patch[]): Row[] {
  if (!Array.isArray(patch)) corrupt();
  const next: Row[] = [];
  let cursor = 0;
  let last: RowId | undefined;
  for (const change of patch) {
    if (!fields(change, "relation", "key", "before", "after")) corrupt();
    const { relation, key, before, after } = change;
    const id = { relation, key };
    checkRowId(id);
    if (before === after || (last && compareRows(last, id) >= 0)) corrupt();
    let row = rows[cursor];
    while (row && compareRows(row, id) < 0) {
      next.push(row);
      row = rows[++cursor];
    }
    const matched = row !== undefined && compareRows(row, id) === 0;
    if ((matched ? row!.body : null) !== before) corrupt();
    if (matched) cursor++;
    if (after !== null) {
      jsonText(after);
      next.push({ relation, key, body: after });
    }
    last = id;
  }
  for (; cursor < rows.length; cursor++) {
    next.push(rows[cursor]!);
  }
  return next;
}

function stamped(revision: Revision, recordedAtMs?: string): BrainRevision {
  return recordedAtMs === undefined ? revision : { ...revision, recordedAtMs };
}

export function verifyEntries(brain: BrainPort, start: Revision, entries: Entry[], end: Revision,
  header?: HistoryEntry, anchor?: Commit): void {
  if (!Array.isArray(entries) || !isRevision(start) || !isRevision(end)) corrupt();
  let time = anchor?.header?.recordedAtMs;
  let previous = stamped(start, time);
  let links: Link[] = [];
  function verifyPage(through: BrainRevision) {
    if (header !== undefined) {
      if (!brain.verifyRetained) throw new HostError("CapabilityNotInstalled");
      if (!isRevision(header?.revision) || (header.base !== null && !isRevision(header.base))) corrupt();
      const first = { ...header, revision: stamped(header.revision, previous.recordedAtMs) };
      if (brain.verifyRetained({ anchor: previous, entries: [first, ...links], end: through }).tx !== through.tx) corrupt();
      header = undefined;
    } else if (brain.verify({ start: previous, links, end: through }).tx !== through.tx) corrupt();
    previous = through;
    links = [];
  }
  for (const entry of entries) {
    if (!entry || !isRevision(entry.base) || !isRevision(entry.revision)) corrupt();
    const base = stamped(entry.base, time);
    time = entry.commit?.header?.recordedAtMs;
    const revision = stamped(entry.revision, time);
    links.push({ base, revision });
    if (links.length === linkPageSize) verifyPage(revision);
  }
  verifyPage(stamped(end, time));
}

export type Recovered<S> = { revision: Revision; rows: readonly Readonly<Row>[]; state: S; commit?: Commit; context?: string };
type Codec<S> = {
  toRows(state: S): Row[];
  fromRows(rows: Row[]): S;
  validate(input: { state: S }): { tx: Tx };
};

export function createHistory<S>(storage: StorageAdapter, brain: BrainPort, kit: Codec<S>, engine: string) {
  type Snapshot = { revision: Revision; rows: Row[]; text: string; commit?: Commit; context?: string };
  type Cached = Snapshot & { generation: number | undefined };
  const cache = new Map<Doc, Cached>();

  function checkEngine(revision: Revision): void {
    if (!isRevision(revision)) corrupt();
    if (revision.engine !== engine) throw new HostError("EngineMismatch");
  }

  function materialize({ revision, rows, text, commit, context }: Snapshot): Recovered<S> {
    return { revision: { ...revision }, rows, state: JSON.parse(text) as S, ...(commit && { commit }), ...(context && { context }) };
  }

  function remember(doc: Doc, revision: Revision, rows: Row[], text: string, commit: Commit | undefined, generation: number | undefined, context?: string) {
    if (commit && storage.generation === generation) {
      cache.set(doc, { revision: { ...revision }, rows, text, commit, generation, ...(context && { context }) });
    }
  }

  async function verifyRows(revision: Revision, rows: Row[]) {
    checkEngine(revision);
    const text = stored(() => {
      const state = kit.fromRows(rows.map(row => ({ ...row })));
      const projected = sortedRows(kit.toRows(state));
      if (projected.length !== rows.length || projected.some(({ relation, key, body }, i) => {
        const row = rows[i]!;
        return row.relation !== relation || row.key !== key || row.body !== body;
      })) corrupt();
      return canonical(state);
    });
    if (byteLength(text) > snapshotLimit || await sha256(text) !== revision.digest) corrupt();
    return text;
  }

  async function load(doc: Doc, tx: Tx) {
    let view: Awaited<ReturnType<StorageAdapter["load"]>>;
    try {
      view = await storage.load(doc, tx);
    } catch (error) {
      if (codeOf(error) === "BelowFloor") throw error;
      return stored(() => { throw error; });
    }
    if (!view || view.at?.tx !== tx || !view.checkpoint || !Array.isArray(view.tail)) corrupt();
    return view;
  }

  async function checkRead(doc: Doc, at: Tx, head: Tx, observedFloor?: Tx): Promise<Tx> {
    if (!storage.floor) return "0";
    const floor = observedFloor ?? await storage.floor(doc);
    if (!isTx(floor)) corrupt();
    if (BigInt(floor) > BigInt(head)) {
      const latest = await storage.head(doc);
      if (!latest) corrupt();
      checkEngine(latest);
      if (BigInt(floor) > BigInt(latest.tx)) corrupt();
      head = latest.tx;
    }
    if (floor === "0" && !brain.checkRead) return floor;
    if (!brain.checkRead) throw new HostError("CapabilityNotInstalled");
    if (brain.checkRead({ floor, at, head }).tx !== at) corrupt();
    return floor;
  }

  async function range(doc: Doc, after: Tx, through: Tx, parent?: Commit) {
    const entries = await storage.range(doc, after, through, true);
    if (!Array.isArray(entries)) corrupt();
    if (parent && entries.some(entry => !entry.commit)) {
      let view: Awaited<ReturnType<typeof load>> | undefined;
      for (let i = entries.length - 1; i >= 0; i--) {
        const entry = entries[i]!;
        if (entry.commit) continue;
        if (!view || BigInt(entry.revision.tx) < BigInt(view.checkpoint.revision.tx)) view = await load(doc, entry.revision.tx);
        const offset = Number(BigInt(entry.revision.tx) - BigInt(view.checkpoint.revision.tx));
        const full = offset === 0 ? view.anchorEntry : view.tail[offset - 1];
        if (!full?.commit) corrupt();
        entries[i] = { ...entry, commit: full.commit, ...(full.targetState && { targetState: full.targetState }) };
      }
    }
    return entries;
  }

  async function recoverSnapshot(doc: Doc, tx: Tx, head: Revision, checkedFloor?: Tx): Promise<Snapshot> {
    const generation = storage.generation;
    const floor = checkedFloor ?? await checkRead(doc, tx, head.tx);
    const restart = async (error: unknown) => {
      if (codeOf(error) !== "BelowFloor") throw error;
      const latest = await checkRead(doc, tx, head.tx);
      if (BigInt(latest) <= BigInt(floor)) throw error;
      return recoverSnapshot(doc, tx, head, latest);
    };
    const expected = tx === head.tx ? head : undefined;
    const cached = cache.get(doc);
    let view: Awaited<ReturnType<typeof load>> | undefined;
    if (expected && cached?.commit && cached.generation === generation && sameRevision(expected, cached.revision)) {
      let digest: string | undefined | null;
      if (storage.headCommitDigest) {
        digest = await storage.headCommitDigest(doc);
      } else if (BigInt(tx) > BigInt(floor)) {
        const latest = await storage.range(doc, String(BigInt(tx) - 1n), tx, true).catch(() => []);
        const entry = latest?.length === 1 ? latest[0] : undefined;
        if (isRevision(entry?.revision) && sameRevision(entry.revision, expected)) digest = entry.commit?.commitDigest;
      } else {
        view = await load(doc, tx);
        if (sameRevision(view.at, expected)) digest = view.anchorEntry?.commit?.commitDigest;
      }
      if (digest === cached.commit.commitDigest && storage.generation === generation) return cached;
    }
    view ??= await load(doc, tx);
    const { at } = view;
    checkEngine(at);
    if (expected && !sameRevision(expected, at)) corrupt();
    let checkpoint: Checkpoint = view.checkpoint;
    let anchorEntry = view.anchorEntry;
    let rows: Row[];
    let text: string;
    for (;;) {
      const checkpointTx = checkpoint.revision?.tx;
      if (!isTx(checkpointTx) || BigInt(checkpointTx) > BigInt(tx) || BigInt(checkpointTx) < BigInt(floor)) corrupt();
      try {
        rows = stored(() => orderedRows(checkpoint.rows));
        text = await verifyRows(checkpoint.revision, rows);
        break;
      } catch (error) {
        if (codeOf(error) !== "CorruptHistory" || checkpointTx === floor) throw error;
        let older: Awaited<ReturnType<typeof load>>;
        try {
          older = await load(doc, String(BigInt(checkpointTx) - 1n));
        } catch (failure) {
          return restart(failure);
        }
        if (!isTx(older.checkpoint.revision?.tx) || BigInt(older.checkpoint.revision.tx) >= BigInt(checkpointTx)) corrupt();
        checkpoint = older.checkpoint;
        anchorEntry = older.anchorEntry;
      }
    }
    let tail = view.tail;
    if (checkpoint !== view.checkpoint) {
      try {
        tail = await range(doc, checkpoint.revision.tx, tx, anchorEntry?.commit);
      } catch (error) {
        if (codeOf(error) === "BelowFloor") return restart(error);
        return stored(() => { throw error; });
      }
    }
    verifyEntries(brain, checkpoint.revision, tail, at, checkpoint.header, anchorEntry?.commit);
    if (anchorEntry) {
      if (!sameRevision(anchorEntry.revision, checkpoint.revision)) corrupt();
      await verifyEntry(doc, anchorEntry);
    }
    let commit = anchorEntry?.commit;
    for (const entry of tail) {
      await verifyEntry(doc, entry, commit);
      commit = entry.commit;
      rows = applyVerifiedPatch(rows, entry.patch);
      text = await verifyRows(entry.revision, rows);
    }
    const state = JSON.parse(text) as S;
    stored(() => {
      if (kit.validate({ state }).tx !== at.tx || canonical(state) !== text) corrupt();
    });
    const context = (tail.at(-1) ?? anchorEntry)?.context;
    if (expected) remember(doc, at, rows, text, commit, generation, context);
    return { revision: at, rows, text, ...(commit && { commit }), ...(context && { context }) };
  }

  async function recover(doc: Doc, tx: Tx, head: Revision, checkedFloor?: Tx): Promise<Recovered<S>> {
    return materialize(await recoverSnapshot(doc, tx, head, checkedFloor));
  }

  async function timeMatch(doc: Doc, floor: Tx, head: Revision, cutoff: string) {
    const { previous, match, next } = await storage.timeWindow!(doc, floor, head.tx, cutoff);
    const tx = match === null ? floor : match.revision?.tx;
    if (!isTx(tx) || BigInt(tx) < BigInt(floor) || BigInt(tx) > BigInt(head.tx)) corrupt();
    const before = match === null || tx === floor ? null : String(BigInt(tx) - 1n);
    const after = match === null ? floor : tx === head.tx ? null : String(BigInt(tx) + 1n);
    async function verify(entry: Entry | null, expected: Tx | null, parent: Entry | null) {
      if (expected === null) {
        if (entry !== null) corrupt();
        return;
      }
      if (!isRevision(entry?.revision) || entry.revision.tx !== expected || entry.revision.engine !== head.engine ||
          (expected === head.tx && !sameRevision(entry.revision, head)) ||
          (parent && (!isRevision(entry.base) || !sameRevision(entry.base, parent.revision)))) corrupt();
      await verifyEntry(doc, entry, parent?.commit);
      return entry.commit?.header.recordedAtMs;
    }
    await verify(previous, before, null);
    const time = await verify(match, match === null ? null : tx, previous);
    const following = await verify(next, after, match);
    const limit = BigInt(cutoff);
    if ((time !== undefined && BigInt(time) > limit) ||
        (after !== null && (following === undefined || BigInt(following) <= limit))) corrupt();
    return match;
  }

  return { recover, recoverSnapshot, timeMatch, range, remember, checkRead, checkEngine, forget: (doc: Doc) => cache.delete(doc) };
}
