import { HostError, isRevision, windowLimit } from "./brain.js";
import { archiveBuildBytes, capture } from "./build.js";
import { canonical, parseCanonical } from "./canonical.js";
import { pinOf, verifyEntry, verifyHeader } from "./evidence.js";
import { applyVerifiedPatch, byteLength, corrupt, orderedRows, sameRevision, sha256, snapshotLimit } from "./history.js";
import type { Commit, CommitPin, Ctx, Entry, Kit, Revision, Row, Tx } from "./types.js";

export type ExecutableSlice<S> = {
  schema: "mayotray.slice/1";
  anchor: { state: S; commit: Commit };
  tail: (Entry & { commit: Commit })[];
  end: CommitPin;
};
export type SealedSlice<S> = {
  slice: ExecutableSlice<S>;
  builds: Record<string, Uint8Array<ArrayBuffer>>;
};
export interface SliceArchive<S> {
  put(key: string, value: SealedSlice<S>): Promise<void>;
  get(key: string): Promise<SealedSlice<S> | null>;
}
export type ReplayGrade = "restore" | "re-execute" | "re-decide";
export type SliceBounds = { start: CommitPin; end: CommitPin };
type Codec<S> = { toRows(state: S): Row[]; fromRows(rows: Row[]): S };
type Runtime<S, E, D> = Pick<Kit<S, E, D>, "validate" | "apply" | "transition" | "fromRows" | "toRows">;
export type ResolveKit<S, E, D> = (buildDigest: string) => Runtime<S, E, D>;

function revision({ header: { stateDigest: digest, engine, tx } }: Commit): Revision {
  return { digest, engine, tx };
}

function matches(actual: unknown, expected: unknown) {
  if (canonical(actual) !== canonical(expected)) corrupt();
}

async function checkState<S>(codec: Codec<S>, state: S, commit: Commit, rows?: Row[]) {
  const text = canonical(state);
  if (byteLength(text) > snapshotLimit || await sha256(text) !== commit.header.stateDigest) corrupt();
  const projected = orderedRows(codec.toRows(structuredClone(state)));
  if (rows) matches(projected, rows);
  else matches(codec.fromRows(structuredClone(projected)), state);
  return { projected, text };
}

async function checkedCall<T>(digest: string, call: () => T, builds?: SealedSlice<unknown>["builds"]) {
  const { result, build } = capture(call);
  if (!build || await build.digest !== digest) throw new HostError("BuildMismatch");
  if (builds) builds[digest] ??= await archiveBuildBytes(build, digest);
  return result;
}

async function replay<S, E, D>(source: ExecutableSlice<S>, trusted: CommitPin | SliceBounds, codec: Codec<S>,
  resolve?: ResolveKit<S, E, D>, builds?: SealedSlice<S>["builds"]) {
  const bounds = structuredClone(trusted);
  const pin = "end" in bounds ? bounds.end : bounds;
  if (source?.schema !== "mayotray.slice/1" || !Array.isArray(source.tail) || source.tail.length > windowLimit) corrupt();
  const { anchor, tail, end } = structuredClone(source);
  matches(end, pin);
  let { state, commit } = anchor;
  let current = revision(commit);
  if (!isRevision(current)) corrupt();
  await verifyHeader(commit, pin.doc, current);
  const start = pinOf(commit);
  if ("start" in bounds) matches(start, bounds.start);
  let { projected: rows } = await checkState(codec, state, commit);
  if (resolve) {
    const kit = resolve(start.buildDigest);
    const result = await checkedCall(start.buildDigest, () => kit.validate({ state: structuredClone(state) }), builds);
    if (result.tx !== start.tx) corrupt();
  }
  for (const entry of tail) {
    if (!isRevision(entry.base) || !sameRevision(current, entry.base) || !isRevision(entry.revision) ||
        entry.revision.engine !== current.engine || BigInt(entry.revision.tx) !== BigInt(current.tx) + 1n) corrupt();
    await verifyEntry(pin.doc, entry, commit);
    const { buildDigest } = pinOf(entry.commit);
    rows = applyVerifiedPatch(rows, entry.patch);
    const next = codec.fromRows(structuredClone(rows));
    const { text } = await checkState(codec, next, entry.commit, rows);
    if (resolve) {
      const kit = resolve(buildDigest);
      const input = { state, ctx: parseCanonical(entry.context) as Ctx, baseTx: current.tx };
      const op = parseCanonical(entry.operation) as { op: string; edits: E[] };
      const result = await checkedCall(buildDigest, () => {
        if (op.op === "apply" && Array.isArray(op.edits)) return kit.apply({ ...input, edits: op.edits });
        if (op.op === "transition" && entry.targetState) {
          return kit.transition({ ...input, target: parseCanonical(entry.targetState) as S });
        }
        return corrupt();
      }, builds);
      if (canonical(result.state) !== text || canonical(result.diff) !== entry.diff) {
        throw new HostError("ReplayMismatch", { tx: entry.revision.tx });
      }
    }
    state = next;
    current = entry.revision;
    commit = entry.commit;
  }
  matches(pinOf(commit), pin);
  return { revision: current, state };
}

export async function restoreSlice<S>(slice: ExecutableSlice<S>, trusted: CommitPin | SliceBounds, codec: Codec<S>) {
  return { grade: "restore" as const, ...await replay(slice, trusted, codec) };
}

export async function reexecuteSlice<S, E, D>(slice: ExecutableSlice<S>, trusted: CommitPin | SliceBounds, resolve: ResolveKit<S, E, D>) {
  const codec = resolve(pinOf(slice.anchor.commit).buildDigest);
  return { grade: "re-execute" as const, ...await replay(slice, trusted, codec, resolve) };
}

export async function sealSlice<S, E, D>(
  archive: SliceArchive<S>, slice: ExecutableSlice<S>, resolve: ResolveKit<S, E, D>, liveCodec: Codec<S>,
) {
  const builds: SealedSlice<S>["builds"] = {};
  const start = pinOf(slice.anchor.commit);
  const bounds = { start, end: slice.end };
  const codec = resolve(start.buildDigest);
  if (codec.toRows !== liveCodec.toRows || codec.fromRows !== liveCodec.fromRows) await restoreSlice(slice, bounds, liveCodec);
  const verified = await replay(slice, bounds, codec, resolve, builds);
  const key = sealKey(start, slice.end);
  await archive.put(key, structuredClone({ slice, builds }));
  const saved = await archive.get(key);
  if (!saved) throw new HostError("NotSealed");
  const { slice: stored, builds: storedBuilds } = structuredClone(saved);
  matches(stored, slice);
  await verifyBuilds(storedBuilds, Object.keys(builds));
  return { key, ...verified };
}

function sealKey(start: CommitPin, end: CommitPin) {
  return `mayotray.slice/1/${start.commitDigest}/${end.commitDigest}`;
}

async function verifyBuilds(builds: SealedSlice<unknown>["builds"], digests: Iterable<string>) {
  for (const digest of digests) {
    const bytes = builds?.[digest];
    if (!(bytes instanceof Uint8Array) || await sha256(bytes) !== digest) throw new HostError("BuildMismatch");
  }
}

export async function readSeal<S>(archive: SliceArchive<S>, start: CommitPin, end: CommitPin, codec: Codec<S>) {
  const sealed = await archive.get(sealKey(start, end));
  if (!sealed) throw new HostError("NotSealed");
  const { slice, builds } = structuredClone(sealed);
  const digests = new Set([start.buildDigest, ...slice.tail.map(entry => pinOf(entry.commit).buildDigest)]);
  await verifyBuilds(builds, digests);
  return restoreSlice(slice, { start, end }, codec);
}

export class BacktestRunner<S, E, D> {
  readonly #slice: ExecutableSlice<S>;
  readonly #resolve: ResolveKit<S, E, D>;

  private constructor(slice: ExecutableSlice<S>, resolve: ResolveKit<S, E, D>) {
    this.#slice = slice;
    this.#resolve = resolve;
  }

  static async open<S, E, D>(source: ExecutableSlice<S>, trusted: CommitPin | SliceBounds, resolve: ResolveKit<S, E, D>) {
    const slice = structuredClone(source);
    await restoreSlice(slice, trusted, resolve(pinOf(slice.anchor.commit).buildDigest));
    return new BacktestRunner(slice, resolve);
  }

  opening() {
    return structuredClone(this.#slice.anchor.state);
  }

  async run(decide: (state: S) => E[] | Promise<E[]>) {
    let state = this.opening();
    let tx: Tx = this.#slice.anchor.commit.header.tx;
    for (const entry of this.#slice.tail) {
      if (entry.commit.header.txMeta.cause !== "event") continue;
      const op = parseCanonical(entry.operation) as { op: string; edits: E[] };
      if (op.op !== "apply" || !Array.isArray(op.edits)) throw new HostError("UnsupportedEvent");
      const { buildDigest } = pinOf(entry.commit);
      const kit = this.#resolve(buildDigest);
      const apply = async (edits: E[]) => {
        const ctx = parseCanonical(entry.context) as Ctx;
        const result = await checkedCall(buildDigest, () => kit.apply({ state, baseTx: tx, ctx, edits }));
        tx = String(BigInt(tx) + 1n);
        state = result.state;
        if (kit.validate({ state }).tx !== tx) corrupt();
      };
      await apply(op.edits);
      const edits = structuredClone(await decide(structuredClone(state)));
      if (!Array.isArray(edits)) throw new HostError("InvalidRequest");
      if (edits.length) await apply(edits);
    }
    return { grade: "re-decide" as const, state, tx };
  }
}
