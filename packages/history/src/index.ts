import {
  canonical, CutCatalog, HostError, isCommitPin, kvHistoryIdentity, loadEngine, MemoryStorage, parseCanonical, restoreSlice,
} from "@mayotray/host";
import type { CommitPin, Cut, ExecutableSlice, ImmutableStore, Revision, Row, SliceBounds, TxMeta } from "@mayotray/host";

export const historyWasmUrl = (() => {
  try { return new URL("./wasm/mayotray_history.wasm", import.meta.url); } catch { return undefined; }
})();
type Bounds = { doc: string; head: Revision; floor: string };
export type Point<S> = {
  doc: string; revision: Revision; state: S; txMeta: TxMeta | null; bytes: number;
  recordedAtMs: string | null; observedAtMs: string | null; clockMs: string | null;
};
export interface Source<S> {
  historyBounds(): Promise<Bounds>;
  recording(tx: string): Promise<{ recordedAtMs: string | null; revision?: Revision }>;
  revisionAt(tx: string): Promise<Point<S>>;
}
type Access = { doc: string; engine: string; identity: string };
interface Member {
  historyAccess(target?: string): Promise<Access>;
}
export interface Recoverable<S> extends Source<S>, Member {
  pin(tx: string): Promise<CommitPin>;
  slice(from: string, to: string, end: CommitPin): Promise<ExecutableSlice<S>>;
  /** Capture an authorized, verified zero-tail slice at the exact retained transaction. */
  captureSlice?(tx: string): Promise<ExecutableSlice<S>>;
  kit: {
    toRows(state: S): Row[];
    fromRows(rows: Row[]): S;
    fork(input: { state: S }): { state: S };
    forkTo?(input: { state: S; target: string }): { state: S };
  };
}
export type Selector = { head: true } | { tx: string } | { recordedAtMs: string } | {
  clockId: string; runId: string; segmentId?: string; clockMs: string; recordedAtMs: string;
};
type Miss = { status: "NotYetCreated" | "TimeUnavailable" | "BelowFloor" | "SourceUnavailable" | "NoMatch" }
  | { status: "Ambiguous"; segments: string[] };
export type Selection<S> = Bounds & (Miss | { status: "Found"; point: Point<S> });
type Unavailable = { status: "SourceUnavailable"; doc: string; head: null; floor: null };
export type Window = { startMs: string; endMs: string };
type Change<S> = { before: Point<S> | null; after: Point<S> };
type ArchivedSlice = ExecutableSlice<unknown> & { sourceId: string };
const sliceKey = (commit: string, sourceId: string) => canonical([commit, sourceId]);
export type Archive = {
  put(scope: string, key: string, value: ArchivedSlice): Promise<void>;
  get(scope: string, key: string): Promise<ArchivedSlice | undefined>;
};

/** Publish immutable member slices before exposing the tag name. The caller owns the KV lifetime. */
export function createKvHistory({ wasm, kv, namespace, link, workspace }: {
  wasm: WebAssembly.Module | BufferSource;
  kv: ImmutableStore;
  namespace: string;
  workspace?(doc: string): Promise<string>;
  link?: NonNullable<ConstructorParameters<typeof CutCatalog>[0]>["link"];
}) {
  if (typeof namespace !== "string" || !namespace || !namespace.isWellFormed() ||
      typeof kv?.putIfAbsent !== "function" || typeof kv.get !== "function") throw new HostError("InvalidRequest");
  const encode = new TextEncoder();
  const decode = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const key = (scope: string, kind: string, id: string) => ["mayotray.history/1", namespace, scope, kind, id];
  async function write(id: string[], value: string) {
    return decode.decode((await kv.putIfAbsent(id, encode.encode(value))).value);
  }
  async function read(id: string[]) {
    const stored = await kv.get(id);
    return stored ? decode.decode(stored.value) : null;
  }
  const catalog = new CutCatalog({ ...(link && { link }), storage: {
    createOrGet: (scope, name, manifest) => write(key(scope, "tag", name), manifest),
    get: (scope, name) => read(key(scope, "tag", name)),
  } });
  return createHistory({ wasm, catalog, workspace: workspace ?? (doc => kvHistoryIdentity(kv, namespace, doc)), archive: {
    async put(scope, id, slice) {
      const text = canonical(slice);
      if (await write(key(scope, "slice", id), text) !== text) throw new HostError("ArchiveConflict");
    },
    async get(scope, id) {
      const text = await read(key(scope, "slice", id));
      return text === null ? undefined : parseCanonical(text) as ArchivedSlice;
    },
  } });
}

function memoryArchive(): Archive {
  const data = new Map<string, ArchivedSlice>();
  return {
    async put(scope, key, value) {
      const id = canonical([scope, key]);
      if (!data.has(id)) data.set(id, structuredClone(value));
      else if (canonical(data.get(id)) !== canonical(value)) throw new HostError("ArchiveConflict");
    },
    async get(scope, key) { return structuredClone(data.get(canonical([scope, key]))); },
  };
}

function natural(value: string) {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]{0,19})$/.test(value) ||
      BigInt(value) > 18446744073709551615n) throw new HostError("InvalidRequest");
  return BigInt(value);
}

function selector(input: Selector): Selector {
  const query = structuredClone(input);
  if (!query || typeof query !== "object") throw new HostError("InvalidRequest");
  const count = Object.keys(query).length;
  if ("head" in query) {
    if (count !== 1 || query.head !== true) throw new HostError("InvalidRequest");
  } else if ("tx" in query) {
    if (count !== 1) throw new HostError("InvalidRequest");
    natural(query.tx);
  } else {
    natural(query.recordedAtMs);
    if ("clockMs" in query) {
      if (count !== ("segmentId" in query ? 5 : 4) ||
          typeof query.clockId !== "string" || !query.clockId || typeof query.runId !== "string" || !query.runId ||
          ("segmentId" in query && (typeof query.segmentId !== "string" || !query.segmentId)) ||
          typeof query.clockMs !== "string" || !/^(0|-?[1-9][0-9]{0,18})$/.test(query.clockMs) ||
          BigInt.asIntN(64, BigInt(query.clockMs)) !== BigInt(query.clockMs)) throw new HostError("InvalidRequest");
    } else if (count !== 1) throw new HostError("InvalidRequest");
  }
  return query;
}

// The head is fixed before each search. Later commits at the same millisecond cannot enter.
async function upper<S>(source: Source<S>, bounds: Bounds, cutoff: bigint) {
  let low = BigInt(bounds.floor), high = BigInt(bounds.head.tx) + 1n;
  let match: Awaited<ReturnType<Source<S>["recording"]>> | undefined;
  while (low < high) {
    const mid = (low + high) / 2n;
    const candidate = await source.recording(String(mid));
    const { recordedAtMs: time } = candidate;
    if (time === null || BigInt(time) <= cutoff) {
      low = mid + 1n;
      match = candidate;
    } else high = mid;
  }
  return { end: low, match };
}

export function diff<T>(before: ReadonlyMap<string, T>, after: ReadonlyMap<string, T>) {
  const changes: { id: string; kind: "added" | "removed" | "changed"; before?: T; after?: T }[] = [];
  for (const id of [...new Set([...before.keys(), ...after.keys()])].sort()) {
    if (!before.has(id)) changes.push({ id, kind: "added", after: after.get(id)! });
    else if (!after.has(id)) changes.push({ id, kind: "removed", before: before.get(id)! });
    else if (canonical(before.get(id)) !== canonical(after.get(id))) {
      changes.push({ id, kind: "changed", before: before.get(id)!, after: after.get(id)! });
    }
  }
  return changes;
}

async function retryRetained<S, T>(source: Source<S>, bounds: Bounds, followLiveHead: boolean,
  read: (bounds: Bounds) => Promise<T>): Promise<T> {
  for (;;) {
    try {
      return await read(bounds);
    } catch (error) {
      if (!(error instanceof HostError) || error.code !== "BelowFloor" ||
          BigInt(bounds.floor) > BigInt(bounds.head.tx)) throw error;
      const latest = await source.historyBounds();
      if (BigInt(latest.floor) <= BigInt(bounds.floor)) throw error;
      if (latest.doc !== bounds.doc || latest.head.engine !== bounds.head.engine ||
          BigInt(latest.head.tx) < BigInt(bounds.head.tx) ||
          (latest.head.tx === bounds.head.tx && latest.head.digest !== bounds.head.digest)) throw new HostError("Conflict");
      bounds = followLiveHead && BigInt(latest.floor) > BigInt(bounds.head.tx)
        ? latest : { ...bounds, floor: latest.floor };
    }
  }
}

async function readPoint<S>(source: Source<S>, bounds: Bounds, tx: string) {
  const point = await source.revisionAt(tx);
  if (point.doc !== bounds.doc || point.revision.tx !== tx || point.revision.engine !== bounds.head.engine ||
      (tx === bounds.head.tx && point.revision.digest !== bounds.head.digest)) throw new HostError("Conflict");
  return point;
}

export function createHistory({ wasm, catalog = new CutCatalog(), archive = memoryArchive(), workspace }: {
  wasm: WebAssembly.Module | BufferSource; catalog?: CutCatalog; archive?: Archive;
  workspace?(doc: string): Promise<string>;
}) {
  const engine = loadEngine(wasm, { kit: "mayotray.history" });
  function select(input: { times: string[]; cutoff: string }) {
    const reply = engine.run({ ...input, v: 1, op: "history.select" });
    if (!reply.ok) throw new HostError(reply.code, reply.details);
    return reply.value as { count: number };
  }

  function resolve<S>(source: Source<S>, bounds: Bounds, query: Selector, followLiveHead = "head" in query): Promise<Selection<S>> {
    return retryRetained(source, bounds, followLiveHead, latest => resolveAt(source, latest, query));
  }

  async function resolveAt<S>(source: Source<S>, bounds: Bounds, query: Selector): Promise<Selection<S>> {
    const miss = (result: Miss) => ({ ...bounds, ...result });
    const found = (point: Point<S>) => ({ ...bounds, status: "Found" as const, point });
    const floor = BigInt(bounds.floor), head = BigInt(bounds.head.tx);
    if ("tx" in query) {
      const tx = natural(query.tx);
      if (tx > head) return miss({ status: "NoMatch" });
      if (tx < floor) return miss({ status: "BelowFloor" });
      return found(await readPoint(source, bounds, query.tx));
    }
    if (floor > head) return miss({ status: "BelowFloor" });
    if ("head" in query) {
      return found(await readPoint(source, bounds, bounds.head.tx));
    }
    const { end } = await upper(source, bounds, natural(query.recordedAtMs));
    if (end === floor) return miss({ status: floor ? "BelowFloor" : "NotYetCreated" });
    const last = await readPoint(source, bounds, String(end - 1n));
    if (last.recordedAtMs === null) return miss({ status: "TimeUnavailable" });
    if (!("clockMs" in query)) return found(last);

    // Repeated instants on different runs or rewind segments are independent.
    const cutoff = query.clockMs;
    const segments = new Map<string, { times: string[]; txs: string[]; match?: string; previous?: bigint }>();
    function flush(segment: { times: string[]; txs: string[]; match?: string }) {
      const { count } = select({ times: segment.times, cutoff });
      if (count) segment.match = segment.txs[count - 1]!;
      segment.times = [];
      segment.txs = [];
    }
    for (let i = floor; i < end; i++) {
      const point = await readPoint(source, bounds, String(i));
      const tags = point.txMeta?.inputTags;
      if (tags?.clockId !== query.clockId || tags.runId !== query.runId) continue;
      const id = tags.segmentId;
      if (id && query.segmentId !== undefined && id !== query.segmentId) continue;
      if (!id || point.clockMs === null || !point.recordedAtMs) return miss({ status: "TimeUnavailable" });
      if (!segments.has(id)) segments.set(id, { times: [], txs: [] });
      const segment = segments.get(id)!;
      const time = BigInt(point.clockMs);
      if (segment.previous !== undefined && segment.previous > time) throw new HostError("InvalidSegment");
      segment.previous = time;
      segment.times.push(point.clockMs);
      segment.txs.push(String(i));
      if (segment.times.length === 4096) flush(segment);
    }
    for (const segment of segments.values()) flush(segment);
    const choices = [...segments].filter(([, s]) => s.match !== undefined);
    if (choices.length > 1) return miss({ status: "Ambiguous", segments: choices.map(([id]) => id) });
    if (floor && (!choices.length || query.segmentId === undefined)) return miss({ status: "BelowFloor" });
    if (!choices.length) return miss({ status: segments.size ? "NoMatch" : "TimeUnavailable" });
    return found(await readPoint(source, bounds, choices[0]![1].match!));
  }

  async function at<S>(source: Source<S>, query: Selector = { head: true }) {
    const requested = selector(query);
    return resolve(source, await source.historyBounds(), requested);
  }

  /** Pin the declaration once. The caller evaluates it against each input without recording matches. */
  async function reapply<D, S, R>(declaration: { source: Source<D>; at: Selector }
    | { source: Recoverable<D>; pin: CommitPin }, target: Source<S>,
    queries: readonly Selector[], evaluate: (definition: D, state: S) => R) {
    const requested = queries.map(selector);
    const definition = "pin" in declaration
      ? { source: declaration.source, pin: structuredClone(declaration.pin) }
      : { source: declaration.source, at: selector(declaration.at) };
    const [definitions, inputs] = await Promise.all([definition.source.historyBounds(), target.historyBounds()]);
    const rule = await resolve(definition.source, definitions, definition.pin ? { tx: definition.pin.tx } : definition.at);
    if (rule.status !== "Found") return rule;
    if (definition.pin && (definition.pin.doc !== rule.doc ||
        definition.pin.stateDigest !== rule.point.revision.digest ||
        canonical(await definition.source.pin(rule.point.revision.tx)) !== canonical(definition.pin))) {
      throw new HostError("Conflict");
    }
    const results: (Miss | { status: "Found"; revision: Revision; value: Awaited<R> })[] = [];
    for (const query of requested) {
      const input = await resolve(target, inputs, query, requested.length === 1 && "head" in query);
      if (input.status !== "Found") {
        results.push(input);
        continue;
      }
      const value = await evaluate(structuredClone(rule.point.state), input.point.state);
      results.push({ status: "Found", revision: input.point.revision, value });
    }
    return { status: "Found" as const, declaration: { doc: rule.doc, revision: rule.point.revision },
      target: inputs.doc, results };
  }
  async function align<const Sources extends readonly Source<unknown>[]>(sources: Sources, query: Selector = { head: true }) {
    type S = Awaited<ReturnType<Sources[number]["revisionAt"]>>["state"];
    const handles = [...sources], requested = selector(query);
    const pinned = await Promise.all(handles.map(async source => {
      try { return { source, bounds: await source.historyBounds() }; }
      catch (error) {
        if (error instanceof HostError && error.code === "Forbidden") return null;
        if (error instanceof HostError && error.code === "SourceUnavailable" && typeof error.details.doc === "string") {
          return { doc: error.details.doc, head: null, floor: null, status: "SourceUnavailable" } as const;
        }
        throw error;
      }
    }));
    const results: (Selection<S> | Unavailable)[] = [];
    for (const item of pinned) {
      if (!item) continue;
      if (item.status === "SourceUnavailable") { results.push(item); continue; }
      try { results.push(await resolve(item.source as Source<S>, item.bounds, requested)); }
      catch (error) {
        if (!(error instanceof HostError) || error.code === "InvalidRequest") throw error;
        if (error.code !== "Forbidden") results.push({ ...item.bounds,
          status: error.code === "BelowFloor" ? "BelowFloor" : "SourceUnavailable" });
      }
    }
    return results;
  }

  // Stream the predecessor and every intermediate revision, including reversed edits.
  async function* between<S>(source: Source<S>, window: Window): AsyncGenerator<Change<S>> {
    const start = natural(window.startMs), end = natural(window.endMs);
    if (start >= end) throw new HostError("InvalidRequest");
    const bounds = await source.historyBounds();
    const { end: first } = await upper(source, bounds, start - 1n);
    const floor = BigInt(bounds.floor);
    if (floor && first === floor) throw new HostError("BelowFloor");
    let before = first === floor ? null : await source.revisionAt(String(first - 1n));
    if (before && before.recordedAtMs === null) throw new HostError("TimeUnavailable");
    for (let i = first; i <= BigInt(bounds.head.tx); i++) {
      const after = await source.revisionAt(String(i));
      if (after.recordedAtMs === null) throw new HostError("TimeUnavailable");
      if (BigInt(after.recordedAtMs) >= end) break;
      yield { before, after };
      before = after;
    }
  }
  async function transitions<S, T>(source: Source<S>, window: Window, project: (state: S) => ReadonlyMap<string, T>) {
    const results = [];
    for await (const { before, after } of between(source, window)) {
      const changes = diff(before ? project(before.state) : new Map<string, T>(), project(after.state));
      if (changes.length) results.push({ revision: after.revision, recordedAtMs: after.recordedAtMs, changes });
    }
    return results;
  }

  async function identify<T extends Member>(source: T) {
    if (typeof source.historyAccess !== "function") throw new HostError("Forbidden");
    const access = await source.historyAccess();
    if (!access.identity || (workspace && access.identity !== await workspace(access.doc))) throw new HostError("Forbidden");
    return { source, access };
  }

  async function recheck(readers: readonly { source: Member; access: Access }[], targets?: ReadonlyMap<string, string>) {
    if (workspace) await Promise.all(readers.map(async ({ access }) => {
      if (access.identity !== await workspace(access.doc)) throw new HostError("Forbidden");
    }));
    await Promise.all(readers.map(async ({ source, access }) => {
      const current = await source.historyAccess(targets?.get(access.doc));
      if (current.doc !== access.doc || current.engine !== access.engine || current.identity !== access.identity) {
        throw new HostError("Forbidden");
      }
    }));
  }

  async function archived(scope: string, pin: CommitPin, access: Access, identities?: Cut["sourceIdentities"]) {
    if (access.doc !== pin.doc || access.engine !== pin.engine) throw new HostError("Forbidden");
    if (identities && (!Object.hasOwn(identities, pin.doc) || identities[pin.doc] !== access.identity)) {
      throw new HostError("Forbidden");
    }
    const copy = await archive.get(scope, identities ? sliceKey(pin.commitDigest, access.identity) : pin.commitDigest);
    if (!copy) throw new HostError("ArchiveRequired");
    if (copy.sourceId !== access.identity) throw new HostError("Forbidden");
    return copy;
  }

  async function readersFor<T extends Member>(sources: readonly T[], members: readonly CommitPin[]) {
    const readers = new Map<string, { source: T; access: Access }>();
    for (const reader of await Promise.all(sources.map(identify))) {
      if (readers.has(reader.access.doc)) throw new HostError("Forbidden");
      readers.set(reader.access.doc, reader);
    }
    return members.map(pin => {
      const reader = readers.get(pin.doc);
      if (!reader) throw new HostError("Forbidden");
      return { ...reader, pin };
    });
  }

  async function captureMember(source: Recoverable<unknown>, bounds: Bounds, query: Selector, access: Access) {
    let tx: string;
    let revision: Revision | undefined;
    let recordedAtMs: string | undefined;
    const capture = source.captureSlice?.bind(source);
    const direct = "head" in query ? bounds.head.tx : "tx" in query ? query.tx : undefined;
    if (BigInt(bounds.floor) > BigInt(bounds.head.tx)) throw new HostError("BelowFloor", { floor: bounds.floor });
    if (capture && direct !== undefined) {
      if (BigInt(direct) < BigInt(bounds.floor)) throw new HostError("BelowFloor", { floor: bounds.floor });
      if (BigInt(direct) > BigInt(bounds.head.tx)) throw new HostError("NoMatch");
      tx = direct;
      revision = tx === bounds.head.tx ? bounds.head : undefined;
    } else if (capture && "recordedAtMs" in query && !("clockMs" in query)) {
      const floor = BigInt(bounds.floor);
      const { end, match } = await upper(source, bounds, natural(query.recordedAtMs));
      if (!match) throw new HostError(floor ? "BelowFloor" : "NotYetCreated");
      tx = String(end - 1n);
      const { recordedAtMs: selectedTime } = match;
      if (selectedTime === null) {
        const last = await readPoint(source, bounds, tx);
        throw new HostError(last.recordedAtMs === null ? "TimeUnavailable" : "Conflict");
      }
      recordedAtMs = selectedTime;
      if (tx === bounds.head.tx) {
        if (match.revision && match.revision.digest !== bounds.head.digest) throw new HostError("Conflict");
        revision = bounds.head;
      } else {
        revision = match.revision;
      }
    } else {
      const result = await resolveAt(source, bounds, query);
      if (result.status !== "Found") throw new HostError(result.status);
      revision = result.point.revision;
      tx = revision.tx;
    }
    function checkPin(pin: CommitPin) {
      if (!isCommitPin(pin) || pin.doc !== bounds.doc || pin.doc !== access.doc || pin.engine !== access.engine ||
          pin.tx !== tx || (revision && (pin.tx !== revision.tx || pin.engine !== revision.engine ||
            pin.stateDigest !== revision.digest))) throw new HostError("Conflict");
    }
    if (capture) {
      const slice = await capture(tx);
      const pin = slice.end;
      checkPin(pin);
      if (!Array.isArray(slice.tail) || slice.tail.length !== 0) throw new HostError("CorruptHistory");
      if (recordedAtMs !== undefined) {
        const time = slice.anchor.commit.header.recordedAtMs;
        if (time === undefined) throw new HostError("TimeUnavailable");
        if (time !== recordedAtMs) throw new HostError("Conflict");
      }
      return { pin, slice };
    }
    const pin = await source.pin(tx);
    checkPin(pin);
    return { pin, slice: await source.slice(tx, tx, pin) };
  }

  async function tag(scope: string, name: string, sources: readonly Recoverable<unknown>[], query: Selector = { head: true },
    assurance: { assurance: "captured" } | { assurance: "settled"; proofDigest: string } = { assurance: "captured" }) {
    const handles = [...sources], requested = selector(query), claim = structuredClone(assurance);
    await Promise.all(handles.map(source => source.historyBounds()));
    const readers = await Promise.all(handles.map(identify));
    const bounds = await Promise.all(handles.map(source => source.historyBounds()));
    const staged = await Promise.all(readers.map(async ({ source, access }, index) => {
      const { pin, slice } = await retryRetained(source, bounds[index]!, "head" in requested,
        latest => captureMember(source, latest, requested, access));
      const key = sliceKey(pin.commitDigest, access.identity);
      await archive.put(scope, key, { ...slice, sourceId: access.identity });
      const copy = await archive.get(scope, key);
      if (!copy) throw new HostError("ArchiveRequired");
      if (copy.sourceId !== access.identity) throw new HostError("Forbidden");
      await restoreSlice(copy, pin, source.kit);
      return { pin, access };
    }));
    const existing = await catalog.resolve(scope, name).catch(error => {
      if (!(error instanceof HostError) || error.code !== "UnknownTag") throw error;
    });
    const legacy = existing && !existing.sourceIdentities;
    if (legacy) {
      await Promise.all(staged.filter(({ pin }) => existing.members.some(old => old.commitDigest === pin.commitDigest))
        .map(({ pin, access }) => archived(scope, pin, access)));
    }
    const sourceIdentities = Object.fromEntries(staged.map(({ access }) => [access.doc, access.identity]));
    return catalog.bind(scope, name, {
      ...claim, members: staged.map(({ pin }) => pin), ...(!legacy && { sourceIdentities }),
    }, () => recheck(readers));
  }

  async function restoreMembers<const Sources extends readonly Recoverable<unknown>[]>(scope: string, name: string, sources: Sources) {
    type S = Awaited<ReturnType<Sources[number]["revisionAt"]>>["state"];
    const handles = [...sources];
    const cut = await catalog.resolve(scope, name);
    const readers = await readersFor(handles, cut.members);
    const results = await Promise.all(readers.map(async ({ pin, source, access }) => {
      const copy = await archived(scope, pin, access, cut.sourceIdentities);
      const result = await restoreSlice(copy, pin, source.kit);
      return { ...result, state: result.state as S, pin, assurance: cut.assurance };
    }));
    return { readers, results };
  }

  async function inspect<const Sources extends readonly Recoverable<unknown>[]>(scope: string, name: string, sources: Sources) {
    const { readers, results } = await restoreMembers(scope, name, sources);
    await recheck(readers);
    return results;
  }

  function destinationMap(members: readonly CommitPin[], destinations: ReadonlyMap<string, string>) {
    const ids = new Map(destinations);
    if (ids.size !== members.length || new Set(ids.values()).size !== ids.size ||
        members.some(pin => !ids.get(pin.doc) || ids.has(ids.get(pin.doc)!))) throw new HostError("InvalidRequest");
    return ids;
  }

  async function fork<S>(scope: string, name: string, sources: readonly Recoverable<S>[],
    destinations: ReadonlyMap<string, string>) {
    const { readers, results: originals } = await restoreMembers(scope, name, sources);
    const ids = destinationMap(originals.map(item => item.pin), destinations);
    const copies = originals.map(({ pin, state }, index) => {
      const doc = ids.get(pin.doc)!, kit = readers[index]!.source.kit;
      const copy = kit.forkTo ? kit.forkTo({ state, target: doc }) : kit.fork({ state });
      return { doc, source: pin, state: copy.state };
    });
    await recheck(readers);
    return copies;
  }

  /** No caller can open a partially restored collection. The copied storage has no live delivery bindings. */
  async function forkWorkspace(scope: string, name: string, sources: readonly (Member & {
    stageFork(slice: ExecutableSlice<unknown>, pin: CommitPin, target: string, destination: MemoryStorage): Promise<void>;
  })[], destinations: ReadonlyMap<string, string>) {
    const handles = [...sources];
    const { members, sourceIdentities } = await catalog.resolve(scope, name);
    const ids = destinationMap(members, destinations);
    const storage = new MemoryStorage();
    const readers = await readersFor(handles, members);
    for (const { pin, source, access } of readers) {
      const copy = await archived(scope, pin, access, sourceIdentities);
      await source.stageFork(copy, pin, ids.get(pin.doc)!, storage);
    }
    await recheck(readers, ids);
    return { storage, ids, members };
  }

  function replay<S>(source: Recoverable<S> & { reexecute(slice: ExecutableSlice<S>, bounds: SliceBounds): Promise<unknown> },
    slice: ExecutableSlice<S>, bounds: SliceBounds, mode: "restore" | "re-execute") {
    return mode === "restore" ? restoreSlice(slice, bounds, source.kit) : source.reexecute(slice, bounds);
  }
  return { select, at, align, reapply, between, diff, transitions, tag, inspect, fork, forkWorkspace, replay };
}
