import { affected, bindStore, contextOf, createAuthorizer, editOpsOf } from "./authorization.js";
import { fields, HostError, isDigest, isRevision, isTx, windowLimit } from "./brain.js";
import { canonical, parseCanonical } from "./canonical.js";
import { receiptPruneCutoff } from "./compaction.js";
import { diffCodec, total } from "./diff.js";
import { capture } from "./build.js";
import { createCommit, legacyCommitDigest, pinOf, recordingTime, validMeta, verifyEntry, verifyHeader } from "./evidence.js";
import { notifyCommit, revisionFeed, type RevisionChange } from "./revisions.js";
import { validRequestId } from "./storage.js";
import type { MemoryStorage } from "./memory.js";
import {
  readSeal, reexecuteSlice, restoreSlice, sealSlice,
  type ExecutableSlice, type ResolveKit, type SliceArchive, type SliceBounds,
} from "./slice.js";
import {
  byteLength, codeOf, corrupt, createHistory, responseLimit, sameRevision, sha256, snapshotLimit, stagePatch, stageRows,
  verifyEntries, type Recovered,
} from "./history.js";
import type {
  Authorization, AuthorizationContext, OperationAuthorization, BaseDiff, BrainPort, Commit, CommitPin,
  CompactOptions, Ctx, Doc, Entry, JsonText, Kit, Plan, PlanRequest, Proposal, Receipt, Revision, StorageAdapter, Tx, TxMeta,
} from "./types.js";
import { EngineError } from "./wasm.js";

export type Continuation<S, E, D> = {
  anchor: Revision;
  revision: Revision;
  state: S;
  diff: D | null;
  withEdits(input: { edits: E[]; ctx: Ctx }): Promise<Continuation<S, E, D>>;
};

const storageIds = new WeakMap<StorageAdapter, string>();

function localHistoryIdentity(storage: StorageAdapter, doc: Doc) {
  if (!storageIds.has(storage)) storageIds.set(storage, crypto.randomUUID());
  return canonical([storageIds.get(storage), doc, storage.generation ?? 0]);
}

export type DurableHostOptions<S, E, D extends BaseDiff, N = unknown> = {
  doc: Doc;
  actor: string;
  brain: BrainPort;
  kit: Kit<S, E, D, N>;
  storage: StorageAdapter;
  engine: string;
  build: string;
  requireBuild?: boolean;
  archive?: SliceArchive<S>;
  resolveKit?: ResolveKit<S, E, D>;
  tier: string;
  /** Supply `authorize`, `authorizeOperation` or both. With both, each must return exactly `true`. */
  authorize?(input: Authorization): boolean | Promise<boolean>;
  /** Check a request before it queues, then again against the evaluated commit or stored receipt. */
  authorizeOperation?: (input: OperationAuthorization) => boolean | Promise<boolean>;
  /** Trusted attribution for every operation on this handle. */
  authorizationContext?: AuthorizationContext;
  sampleContext(): Ctx | Promise<Ctx>;
  /** Canonical unsigned Unix milliseconds from the recording host. Independent of ctx.clockMs. */
  sampleRecordedAtMs?(): string | Promise<string>;
};

type Request = { requestId: string; txMeta?: Partial<TxMeta> };
type Create<N> = Request & { names?: N[]; ctx?: Ctx };
type Apply<E> = Request & { baseTx: Tx; edits: E[]; diffLimit?: number; ctx?: Ctx };
type Revert = Request & { baseTx: Tx; tx: Tx; ctx?: Ctx };
type Fork = Request & { at: Tx; target: Doc };
type Mutation<E, N> =
  | { method: "create"; input: Create<N> }
  | { method: "apply"; input: Apply<E> }
  | { method: "revertTo"; input: Revert }
  | { method: "fork"; input: Fork };

type Access = { editOps: string[]; call: AuthorizationContext };

const commitPin = (commit?: Commit) => commit?.header.buildDigest ? pinOf(commit) : null;

/** A receipt can outlive its journal. Return null once compaction has removed the revision. */
async function retained<T>(read: () => Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch (error) {
    if (codeOf(error) !== "BelowFloor") throw error;
    return null;
  }
}

function invalid(): never {
  throw new HostError("InvalidRequest");
}

function conflict(head: Revision | null): never {
  throw new HostError("Conflict", { headTx: head?.tx ?? null });
}

function userCopy<T>(input: T): T {
  try {
    return parseCanonical(canonical(input)) as T;
  } catch {
    return invalid();
  }
}

function receiptBytes(codec: ReturnType<typeof diffCodec>, engine: string, receipt: Receipt, requestId: string, fingerprint: string, tx?: Tx): string {
  if (receipt?.requestId !== requestId || receipt.fingerprint !== fingerprint ||
      !isTx(receipt.tx) || (tx !== undefined && receipt.tx !== tx) || typeof receipt.result !== "string") corrupt();
  let response: unknown;
  try {
    response = parseCanonical(receipt.result);
  } catch {
    corrupt();
  }
  if (!fields(response, "ok", "value") || response.ok !== true) corrupt();
  const { value } = response;
  const keys = ["tx", "digest", "engine", "changes", "counts", "truncated"];
  if ((!fields(value, ...keys) && !fields(value, ...keys, "sourceTx")) || value.tx !== receipt.tx ||
      !isDigest(value.digest) || value.engine !== engine ||
      !codec.validCounts(value.counts) || typeof value.truncated !== "boolean" ||
      (Object.hasOwn(value, "sourceTx") && (value.tx !== "0" || !isTx(value.sourceTx)))) corrupt();
  if (value.tx === "0") {
    if (value.changes !== null || value.truncated || canonical(value.counts) !== canonical(codec.empty)) corrupt();
  } else if (value.truncated) {
    if (value.changes !== null || total(value.counts) === 0) corrupt();
  } else {
    const counts = codec.measure(value.changes, String(BigInt(receipt.tx) - 1n), receipt.tx);
    if (!counts || canonical(counts) !== canonical(value.counts)) corrupt();
  }
  return receipt.result;
}

export function createDurableHost<S, E, D extends BaseDiff, N>(options: DurableHostOptions<S, E, D, N>) {
  return openHost(bindStore(options));
}

function openHost<S, E, D extends BaseDiff, N>(options: DurableHostOptions<S, E, D, N>,
  archived?: { state: S; revision: Revision; pin: CommitPin }) {
  const { doc, actor, brain, kit, storage, engine, tier, build, sampleContext } = options;
  if (typeof brain?.plan !== "function" || typeof brain?.verify !== "function" || typeof brain?.window !== "function") {
    throw new HostError("InvalidRequest", { field: "store.brain", expected: "BrainPort" });
  }
  const resolveKit: ResolveKit<S, E, D> = options.resolveKit ?? (() => kit);
  const history = createHistory(storage, brain, kit, engine);
  const codec = diffCodec(kit, engine);
  const pending = new Map<Doc, Promise<void>>();
  if (!doc || !actor || !engine || !tier || !build) invalid();

  const authorize = createAuthorizer(options);

  async function authorizeFork(target: Doc, call?: AuthorizationContext) {
    await authorize("fork", doc, { relatedDocs: [{ doc: target }] }, call);
    if (target !== doc) await authorize("fork", target, { relatedDocs: [{ doc }] }, call);
  }

  async function current(): Promise<Revision> {
    const revision = await storage.head(doc);
    if (!revision) conflict(null);
    history.checkEngine(revision);
    return revision;
  }

  async function recoverAt<T>(at: Tx | undefined, recover: (doc: Doc, tx: Tx, head: Revision) => Promise<T>) {
    await authorize("read");
    const head = await current();
    if (at !== undefined && (!isTx(at) || BigInt(at) > BigInt(head.tx))) invalid();
    try {
      return await recover(doc, at ?? head.tx, head);
    } catch (error) {
      if (at !== undefined || codeOf(error) !== "BelowFloor") throw error;
      const latest = await current();
      if (BigInt(latest.tx) <= BigInt(head.tx)) throw error;
      return recover(doc, latest.tx, latest);
    }
  }

  async function recoverAtTime(cutoff: string, head: Revision, floor: Tx) {
    if (storage.timeWindow) {
      const entry = await history.timeMatch(doc, floor, head, cutoff);
      if (!entry) return;
      const match = await history.recover(doc, entry.revision.tx, head, floor);
      if (!sameRevision(match.revision, entry.revision) || match.commit?.commitDigest !== entry.commit?.commitDigest) corrupt();
      return match;
    }
    let low = BigInt(floor);
    let high = BigInt(head.tx) + 1n;
    let match: Recovered<S> | undefined;
    const limit = BigInt(cutoff);
    while (low < high) {
      const mid = (low + high) / 2n;
      const candidate = await history.recover(doc, String(mid), head, floor);
      const time = candidate.commit?.header.recordedAtMs;
      if (time === undefined || BigInt(time) <= limit) {
        match = candidate;
        low = mid + 1n;
      } else high = mid;
    }
    return match;
  }

  async function resolvedCommit(target: Doc, proposal: Proposal, error: unknown): Promise<Receipt> {
    history.forget(target);
    const { receipt: proposed } = proposal;
    let winner: Receipt | null;
    try {
      winner = await storage.receipt(target, proposed.requestId);
    } catch {
      throw new HostError("CommitUnknown", { requestId: proposed.requestId }, { cause: error });
    }
    if (!winner) throw new HostError("CommitUnknown", { requestId: proposed.requestId }, { cause: error });
    if (winner.fingerprint !== proposed.fingerprint) throw new HostError("RequestMismatch");
    return winner;
  }

  async function evaluate(
    previous: Recovered<S> | null, plan: Extract<Plan, { action: "stage" }>, state: S, diff: D | null,
  ) {
    const base = previous?.revision ?? null;
    const counts = base ? codec.measure(diff, base.tx, plan.tx) : codec.empty;
    if (!counts) throw new EngineError("EngineProtocol");
    try {
      const text = canonical(state);
      if (byteLength(text) > snapshotLimit) throw new HostError("LimitExceeded");
      if (kit.validate({ state }).tx !== plan.tx || canonical(state) !== text) throw new EngineError("EngineProtocol");
      const projected = previous && diff !== null && !plan.checkpoint
        ? kit.projectPatch?.({ before: previous.state, state, diff })
        : undefined;
      const { rows, patch } = projected === undefined
        ? stageRows(previous?.rows ?? [], kit.toRows(state)) : stagePatch(previous!.rows, projected);
      if (canonical(kit.fromRows(rows.map(row => ({ ...row })))) !== text) throw new EngineError("EngineProtocol");
      const revision = { tx: plan.tx, engine, digest: await sha256(text) };
      return { revision, text, rows, patch, counts, diffText: diff === null ? null : canonical(diff) };
    } catch (error) {
      if (error instanceof EngineError || codeOf(error) === "LimitExceeded" || codeOf(error) === "CapabilityNotInstalled") {
        throw error;
      }
      throw new EngineError("EngineProtocol");
    }
  }

  /** Recheck at the write boundary. Permissions can change while a request waits or runs. */
  async function authorizeCommit(method: PlanRequest["method"], target: Doc, { editOps, call }: Access,
    { base, sourceBase, patch, ...receipt }: {
      base: CommitPin | null; sourceBase: CommitPin | null; patch: Entry["patch"] | undefined; receiptDigest?: string;
    }) {
    const fork = method === "fork";
    if (fork) {
      await authorize(method, doc, { phase: "commit", base: sourceBase, relatedDocs: [{ doc: target }], ...receipt }, call);
    }
    await authorize(method, target, {
      phase: "commit", base, editOps, ...affected(target, patch), ...(fork && { relatedDocs: [{ doc }] }), ...receipt,
    }, call);
  }

  async function authorizeReceipt(mutation: Mutation<E, N>, target: Doc, access: Access, receipt: Receipt) {
    if (!options.authorizeOperation) return;
    const { tx } = receipt;
    const saved = await retained(async () => {
      const head = await storage.head(target);
      if (!head) corrupt();
      if (tx === "0") {
        const { rows } = await history.recover(target, tx, head);
        return { base: null, patch: stageRows([], [...rows]).patch };
      }
      const parent = await history.recover(target, String(BigInt(tx) - 1n), head);
      const [entry] = await history.range(target, parent.revision.tx, tx, parent.commit);
      if (!entry || entry.revision?.tx !== tx || !sameRevision(entry.base, parent.revision)) corrupt();
      await verifyEntry(target, entry, parent.commit);
      return { base: commitPin(parent.commit), patch: entry.patch };
    });
    let sourceBase = archived?.pin ?? null;
    if (mutation.method === "fork" && !archived) {
      const { at } = mutation.input;
      const head = await storage.head(doc);
      const source = head && await retained(() => history.recover(doc, at, head));
      sourceBase = commitPin(source?.commit);
    }
    await authorizeCommit(mutation.method, target, access, {
      base: saved?.base ?? null, sourceBase, patch: saved?.patch, receiptDigest: await sha256(receipt.result),
    });
  }

  async function stage(target: Doc, mutation: Mutation<E, N>, access: Access): Promise<JsonText> {
    const { method, input } = mutation;
    const cause = method === "revertTo" ? "revert" : "decision";
    const txMeta: TxMeta = { actor, cause, ...input.txMeta };
    if (!validMeta(txMeta) || txMeta.actor !== actor || (txMeta.cause === "revert") !== (method === "revertTo")) invalid();
    const { requestId, ...intent } = input;
    const baseTx = "baseTx" in input ? input.baseTx : null;
    const at = "at" in input ? input.at : "tx" in input ? input.tx : null;
    const request = {
      doc: target, actor, method,
      input: method === "fork" ? { ...intent, source: doc } : intent,
    };
    const fingerprint = await sha256(canonical({ ...request, engine }));
    const head = await storage.head(target);
    const prior = await storage.receipt(target, requestId);
    const sourceHead = method === "fork" ? archived?.revision ?? await storage.head(doc) : null;
    if ((head !== null && !isRevision(head)) || (sourceHead !== null && !isRevision(sourceHead)) ||
        (prior && (!isDigest(prior.fingerprint) || !isTx(prior.tx)))) corrupt();
    const retryFingerprint = prior && head?.engine === engine && prior.fingerprint !== fingerprint &&
      prior.fingerprint === await sha256(canonical(request)) ? prior.fingerprint : fingerprint;
    async function reuse(receipt: Receipt, expectedTx?: Tx) {
      const bytes = await verifyReceipt(receipt, expectedTx);
      await authorizeReceipt(mutation, target, access, receipt);
      return bytes;
    }
    async function verifyReceipt(receipt: Receipt, expectedTx?: Tx) {
      const bytes = receiptBytes(codec, engine, receipt, requestId, retryFingerprint, expectedTx);
      if (!kit.receiptState || mutation.method !== "apply") return bytes;
      const { value } = parseCanonical(bytes) as { value: Revision & { changes: D | null } };
      const { baseTx, edits, diffLimit } = mutation.input;
      if (!isTx(baseTx) || BigInt(baseTx) + 1n !== BigInt(value.tx)) corrupt();
      const floor = await storage.floor?.(target) ?? "0";
      if (!isTx(floor)) corrupt();
      const kept = BigInt(value.tx) < BigInt(floor) ? null
        : await retained(async () => history.recover(target, value.tx, await current(), floor));
      const commit = kept ? kept.commit : receipt.commit;
      if (!commit) corrupt();
      await verifyHeader(commit, target, value);
      if (commit.header.opDigest !== await sha256(canonical({ op: "apply", edits }))) corrupt();
      if (value.changes === null) {
        if (diffLimit === undefined) corrupt();
      } else if (await sha256(canonical(kit.receiptState(value.changes))) !== value.digest ||
          await sha256(canonical(value.changes)) !== commit.header.diffDigest) corrupt();
      return bytes;
    }
    const plan = brain.plan({
      method, head, baseTx, at, sourceHead: sourceHead?.tx ?? null, fingerprint: retryFingerprint,
      prior: prior && { fingerprint: prior.fingerprint, tx: prior.tx },
    });
    if (plan.action === "reuse") {
      if (!prior) corrupt();
      return reuse(prior, plan.tx);
    }
    if (plan.baseTx !== baseTx || plan.at !== at || !isTx(plan.tx) ||
        (head === null ? plan.tx !== "0" || !plan.checkpoint : head.tx !== baseTx)) {
      throw new EngineError("EngineProtocol");
    }

    let previous: Recovered<S> | null = null;
    try {
      if (head) previous = await history.recover(target, head.tx, head);
    } catch (error) {
      if (codeOf(error) !== "BelowFloor" || sameRevision(head, await storage.head(target))) throw error;
      return stage(target, mutation, access);
    }
    const ctx = mutation.method === "fork" ? null : userCopy(mutation.input.ctx ?? await sampleContext());
    let state: S;
    let diff: D | null = null;
    let operation: unknown;
    let targetState: string | undefined;
    let measured: ReturnType<typeof capture>["build"];
    function execute<T>(call: () => T) {
      const observed = capture(call);
      measured = observed.build;
      return observed.result;
    }
    let sourceTx: Tx | undefined;
    let sourceBase: CommitPin | null = null;
    let diffLimit: number | undefined;
    switch (mutation.method) {
      case "create": {
        const names = mutation.input.names ?? [];
        if (!Array.isArray(names)) invalid();
        operation = { op: "init", names };
        ({ state } = execute(() => kit.init({ names: userCopy(names), ctx: userCopy(ctx!) })));
        break;
      }
      case "apply": {
        const { edits } = mutation.input;
        diffLimit = mutation.input.diffLimit;
        if (!Array.isArray(edits) || (diffLimit !== undefined && (!Number.isSafeInteger(diffLimit) || diffLimit < 0))) invalid();
        operation = { op: "apply", edits };
        ({ state, diff } = execute(() => kit.apply({
          state: previous!.state, baseTx: plan.baseTx!, ctx: userCopy(ctx!), edits: userCopy(edits),
        })));
        break;
      }
      case "revertTo": {
        const historical = await history.recover(doc, plan.at!, head!);
        operation = { op: "transition", target: historical.revision };
        targetState = canonical(historical.state);
        ({ state, diff } = execute(() => kit.transition({
          state: previous!.state, baseTx: plan.baseTx!, ctx: userCopy(ctx!), target: historical.state,
        })));
        break;
      }
      case "fork": {
        if (target === doc) invalid();
        const source = archived ?? await history.recover(doc, plan.at!, sourceHead!);
        if (source.revision.tx !== plan.at) invalid();
        sourceBase = "pin" in source ? source.pin : commitPin(source.commit);
        sourceTx = source.revision.tx;
        operation = { op: "fork", source: doc, revision: source.revision };
        ({ state } = execute(() => kit.forkTo
          ? kit.forkTo({ state: source.state, target })
          : kit.fork({ state: source.state })));
        break;
      }
    }

    const { revision, text, rows, patch, counts, diffText } = await evaluate(previous, plan, state, diff);
    const truncated = diffLimit !== undefined && total(counts) > diffLimit;
    const entry: Entry = {
      base: head, revision, build, tier, operation: canonical(operation), context: canonical(ctx),
      patch, diff: diffText, ...(targetState && { targetState }),
    };
    const buildDigest = await measured?.digest ?? null;
    if (!buildDigest && (options.requireBuild || previous?.commit?.header.buildDigest)) throw new HostError("BuildUnavailable");
    const parent = previous?.commit?.commitDigest ?? (head && await legacyCommitDigest(target, head));
    const observed = options.sampleRecordedAtMs ? await options.sampleRecordedAtMs() : String(Date.now());
    const time = recordingTime(observed, previous?.commit);
    entry.commit = await createCommit(target, entry, parent, buildDigest, txMeta, time);
    if (head) verifyEntries(brain, head, [entry], revision, undefined, previous?.commit);
    else verifyEntries(brain, revision, [], revision, undefined, entry.commit);
    const result = canonical({
      ok: true, value: {
        ...revision, changes: truncated ? null : diff, counts, truncated,
        ...(sourceTx === undefined ? {} : { sourceTx }),
      },
    });
    if (byteLength(result) > responseLimit) throw new HostError("LimitExceeded");
    const receipt: Receipt = { requestId, fingerprint, tx: revision.tx, result,
      ...(kit.receiptState && method === "apply" && { commit: entry.commit }) };
    const proposal: Proposal = { entry, receipt, ...(plan.checkpoint ? { checkpoint: { revision, rows } } : {}) };

    await authorizeCommit(method, target, access, { base: commitPin(previous?.commit), sourceBase, patch });
    const generation = storage.generation;
    let decision;
    try {
      decision = await storage.commit(target, structuredClone(proposal));
      if (decision.kind === "committed") {
        if (receiptBytes(codec, engine, decision.receipt, requestId, fingerprint, revision.tx) !== result) corrupt();
        history.remember(target, revision, rows, text, entry.commit, generation, entry.context);
        return result;
      }
      if (decision.kind === "duplicate") return reuse(decision.receipt);
      if (decision.kind !== "conflict" && decision.kind !== "mismatch") corrupt();
    } catch (error) {
      return reuse(await resolvedCommit(target, proposal, error));
    } finally {
      if (!decision || decision.kind === "committed") notifyCommit(storage, target);
    }
    if (decision.kind === "conflict") conflict(decision.head);
    throw new HostError("RequestMismatch");
  }

  async function mutate(raw: Mutation<E, N>, attribution?: AuthorizationContext) {
    const requestId = raw.input?.requestId;
    if (!validRequestId(requestId)) {
      throw new HostError("InvalidRequest", {
        field: "requestId", expected: "1–128 ASCII letters, digits, underscores or hyphens", actual: requestId ?? null,
      });
    }
    const mutation = userCopy(raw);
    const target = mutation.method === "fork" ? mutation.input.target : doc;
    if (typeof target !== "string" || !target.length) invalid();
    const call = contextOf(attribution);
    const editOps = mutation.method === "apply" ? editOpsOf(kit, mutation.input.edits) : [];
    if (mutation.method === "fork") await authorizeFork(target, call);
    else await authorize(mutation.method, doc, { editOps }, call);

    const job = (pending.get(target) ?? Promise.resolve()).then(() => stage(target, mutation, { editOps, call }));
    const settled = job.then(() => {}, () => {});
    pending.set(target, settled);
    try {
      return await job;
    } finally {
      if (pending.get(target) === settled) pending.delete(target);
    }
  }

  function continuation(anchor: Revision, basis: Recovered<S>, diff: D | null): Continuation<S, E, D> {
    const head = basis.revision;
    return {
      anchor: { ...anchor }, revision: { ...head }, state: structuredClone(basis.state), diff,
      async withEdits(raw) {
        const input = userCopy(raw);
        if (!fields(input, "edits", "ctx") || !Array.isArray(input.edits) || !input.ctx) invalid();
        const plan = brain.plan({
          method: "apply", head, baseTx: head.tx, at: null, sourceHead: null, prior: null,
          fingerprint: await sha256(canonical(input)),
        });
        if (plan.action !== "stage" || plan.baseTx !== head.tx || plan.at !== null || !isTx(plan.tx)) {
          throw new EngineError("EngineProtocol");
        }
        const previous = { ...basis, state: structuredClone(basis.state) };
        const next = kit.apply({ ...input, state: previous.state, baseTx: head.tx });
        const { revision, rows, text } = await evaluate(previous, plan, next.state, next.diff);
        if (brain.verify({ start: head, links: [{ base: head, revision }], end: revision }).tx !== revision.tx) corrupt();
        return continuation(anchor, { revision, rows, state: JSON.parse(text) as S }, next.diff);
      },
    };
  }

  async function gatherSlice(fromTx: Tx, toTx?: Tx): Promise<ExecutableSlice<S>> {
    await authorize("read");
    const head = await current();
    const through = toTx ?? head.tx;
    if (!isTx(fromTx) || !isTx(through) || BigInt(through) > BigInt(head.tx) || BigInt(fromTx) > BigInt(through)) invalid();
    const floor = await history.checkRead(doc, fromTx, head.tx);
    const { count } = brain.window({ after: fromTx, through });
    const start = await history.recover(doc, fromTx, head, floor);
    if (!start.commit) throw new HostError("BuildUnavailable");
    const entries = await history.range(doc, fromTx, through, start.commit);
    if (entries.length !== count) corrupt();
    const tail = entries.map(entry => {
      if (!entry.commit) corrupt();
      return { ...entry, commit: entry.commit };
    });
    const last = tail.at(-1);
    const end = pinOf(last?.commit ?? start.commit);
    const final = last?.revision ?? start.revision;
    if (final.tx !== through || (through === head.tx && !sameRevision(final, head))) corrupt();
    verifyEntries(brain, start.revision, tail, final, undefined, start.commit);
    return {
      schema: "mayotray.slice/1", anchor: { state: start.state, commit: start.commit }, tail, end,
    };
  }

  async function slice(fromTx: Tx, toTx?: Tx, trustedEnd?: CommitPin): Promise<ExecutableSlice<S>> {
    const pin = trustedEnd && userCopy(trustedEnd);
    const result = await gatherSlice(fromTx, toTx);
    await restoreSlice(result, pin ?? result.end, kit);
    return structuredClone(result);
  }

  async function changes(tx: Tx, head: Revision, through: Tx, observedFloor?: Tx): Promise<RevisionChange<D>[]> {
    const floor = await history.checkRead(doc, tx, head.tx, observedFloor);
    let window;
    try {
      window = brain.window({ after: tx, through });
    } catch (error) {
      if (codeOf(error) !== "ChangesUnavailable") throw error;
      throw new HostError("ChangesUnavailable", { headTx: head.tx, reason: "gap" });
    }
    if (window.count === 0) return [];
    const start = await history.recover(doc, window.after, head, floor);
    let entries: Entry[];
    try {
      entries = await history.range(doc, window.after, window.through, start.commit);
    } catch (error) {
      if (codeOf(error) === "BelowFloor") throw error;
      corrupt();
    }
    const end = entries.at(-1)?.revision;
    if (entries.length !== window.count || end?.tx !== through) corrupt();
    verifyEntries(brain, start.revision, entries, through === head.tx ? head : end, undefined, start.commit);
    let parent = start.commit;
    const events: RevisionChange<D>[] = [];
    for (const entry of entries) {
      await verifyEntry(doc, entry, parent);
      parent = entry.commit;
      let diff: unknown;
      try {
        diff = entry.diff === null ? null : parseCanonical(entry.diff);
      } catch {
        corrupt();
      }
      if (!entry.base || !codec.measure(diff, entry.base.tx, entry.revision.tx)) corrupt();
      events.push({
        type: "revision", docId: doc, baseRevision: entry.base, revision: entry.revision,
        tx: entry.revision.tx, diff: diff as D, ...(parent && { actor: parent.header.txMeta.actor }),
        ...(entry.receiptId && { receiptId: entry.receiptId }),
      });
    }
    return events;
  }

  async function changePage(after: Tx, through?: Tx) {
    await authorize("changesSince");
    const head = await current();
    const tx = through ?? head.tx;
    if (!isTx(tx) || BigInt(tx) > BigInt(head.tx)) invalid();
    const events = await changes(after, head, tx);
    const result = { tx, changes: events.map(({ tx, diff }) => ({ tx, diff: diff! })) };
    if (byteLength(canonical(result)) > responseLimit) {
      throw new HostError("ChangesUnavailable", { headTx: head.tx, reason: "response" });
    }
    return result;
  }

  async function compactTo(target: Tx, archive: SliceArchive<S> | undefined, mode: "sealed" | "sealWindows",
    retention?: CompactOptions) {
    const cutoff = receiptPruneCutoff(target, retention);
    await authorize("compact");
    if (!archive) throw new HostError("ArchiveRequired");
    if (!storage.compact || !storage.floor || typeof brain.checkRead !== "function" ||
        typeof brain.verifyRetained !== "function") throw new HostError("CapabilityNotInstalled");
    if (cutoff !== undefined && storage.supportsReceiptPruning !== true) throw new HostError("CapabilityNotInstalled");
    let floor = await storage.floor(doc);
    if (!isTx(floor)) corrupt();
    if (!isTx(target) || BigInt(target) <= BigInt(floor)) invalid();
    if (mode === "sealWindows") {
      await authorize("seal");
      await authorize("read");
      if (BigInt(target) > BigInt((await current()).tx)) invalid();
    }
    for (;;) {
      const limit = BigInt(floor) + BigInt(windowLimit);
      const through = mode === "sealWindows" && limit < BigInt(target) ? String(limit) : target;
      const prefix = mode === "sealWindows" ? await gatherSlice(floor, through) : await slice(floor, through);
      const last = prefix.tail.at(-1)!;
      const header = { base: last.base, revision: last.revision };
      if (brain.checkRead({ floor: through, at: through, head: through }).tx !== through) corrupt();
      verifyEntries(brain, last.revision, [], last.revision, header, last.commit);
      const { state, revision } = mode === "sealWindows"
        ? await sealSlice(archive, prefix, resolveKit, kit)
        : await readSeal(archive, pinOf(prefix.anchor.commit), prefix.end, kit);
      const checkpoint = { revision, rows: kit.toRows(state), header };
      if (options.authorizeOperation) await authorize("compact", doc, { phase: "commit", base: pinOf(prefix.anchor.commit) });
      await storage.compact(doc, floor, checkpoint,
        prefix.end.commitDigest, cutoff === undefined ? undefined : { pruneReceiptsBeforeTx: cutoff });
      history.forget(doc);
      notifyCommit(storage, doc);
      if (through === target) return prefix.end;
      floor = through;
      await authorize("compact");
      await authorize("seal");
    }
  }

  return {
    subscribe: revisionFeed<D>({
      doc, storage, requireAccess: () => authorize("changesSince"), checkEngine: history.checkEngine, changes,
      recover: (tx, head) => history.recover(doc, tx, head),
    }),
    slice,
    async captureSlice(at: Tx): Promise<ExecutableSlice<S>> {
      if (at === undefined) invalid();
      const { state, commit } = await recoverAt(at, history.recover);
      if (!commit) throw new HostError("BuildUnavailable");
      return { schema: "mayotray.slice/1", anchor: { state, commit: structuredClone(commit) }, tail: [], end: pinOf(commit) };
    },
    reexecute(slice: ExecutableSlice<S>, bounds: SliceBounds) {
      return reexecuteSlice(slice, bounds, resolveKit);
    },
    async seal(toTx?: Tx, archive = options.archive) {
      await authorize("seal");
      if (!archive) throw new HostError("ArchiveRequired");
      const floor = await storage.floor?.(doc) ?? "0";
      const prefix = await gatherSlice(floor, toTx);
      const { key } = await sealSlice(archive, prefix, resolveKit, kit);
      return { key, start: pinOf(prefix.anchor.commit), end: prefix.end };
    },
    compact(newFloor: Tx, archive = options.archive, retention?: CompactOptions) {
      return compactTo(newFloor, archive, "sealed", retention);
    },
    sealAndCompactThrough(newFloor: Tx, archive = options.archive) {
      return compactTo(newFloor, archive, "sealWindows");
    },
    async pin(at?: Tx) {
      return pinOf((await recoverAt(at, history.recoverSnapshot)).commit);
    },
    async historyAccess(target?: Doc) {
      await authorize("read");
      await current();
      const identity = storage.historyIdentity ? await storage.historyIdentity(doc) : localHistoryIdentity(storage, doc);
      if (target !== undefined) await authorizeFork(target);
      await authorize("read");
      return { doc, engine, identity };
    },
    async historyBounds() {
      await authorize("read");
      for (let head = await storage.head(doc); ;) {
        if (!head) throw new HostError("SourceUnavailable", { doc });
        history.checkEngine(head);
        try {
          return { doc, head, floor: await history.checkRead(doc, head.tx, head.tx) };
        } catch (error) {
          if (codeOf(error) !== "BelowFloor") throw error;
          const latest = await storage.head(doc);
          if (!latest || BigInt(latest.tx) <= BigInt(head.tx)) throw error;
          head = latest;
        }
      }
    },
    async revisionAt(at?: Tx) {
      const { state, revision, context, commit } = await recoverAt(at, history.recover);
      // An unannotated fork has no execution time, even if its copied state contains an older context.
      const ctx = commit && context ? parseCanonical(context) as Ctx | null : null;
      const header = commit?.header;
      return {
        state, revision, doc, clockMs: ctx?.clockMs ?? null,
        recordedAtMs: header?.recordedAtMs ?? null,
        observedAtMs: header?.observedAtMs ?? header?.recordedAtMs ?? null,
        txMeta: structuredClone(header?.txMeta ?? null),
        bytes: byteLength(canonical(state)),
      };
    },
    async recording(at?: Tx) {
      const { revision, commit } = await recoverAt(at, history.recoverSnapshot);
      const { recordedAtMs, observedAtMs } = commit?.header ?? {};
      return { revision, recordedAtMs: recordedAtMs ?? null, observedAtMs: observedAtMs ?? recordedAtMs ?? null };
    },
    async readAtTime(cutoffMs: string) {
      await authorize("read");
      if (!isTx(cutoffMs)) invalid();
      for (let head = await current(); ;) {
        let floor: Tx | undefined;
        let match: Recovered<S> | undefined;
        try {
          floor = await history.checkRead(doc, head.tx, head.tx);
          match = await recoverAtTime(cutoffMs, head, floor);
        } catch (error) {
          if (codeOf(error) !== "BelowFloor" || !storage.floor) throw error;
          const latest = await current();
          if (floor === undefined) {
            if (BigInt(latest.tx) <= BigInt(head.tx)) throw error;
          } else {
            const advanced = await storage.floor(doc);
            if (!isTx(advanced)) corrupt();
            if (BigInt(advanced) <= BigInt(floor)) throw error;
          }
          head = latest;
          continue;
        }
        if (!match) {
          if (floor !== "0") throw new HostError("BelowFloor", { floor });
          return null;
        }
        const recordedAtMs = match.commit?.header.recordedAtMs;
        if (recordedAtMs === undefined) throw new HostError("TimeUnavailable");
        return { revision: match.revision, state: match.state, recordedAtMs };
      }
    },
    async branchAt(revision: Revision) {
      const anchor = userCopy(revision);
      await authorize("read");
      const head = await current();
      if (!isRevision(anchor) || BigInt(anchor.tx) > BigInt(head.tx)) invalid();
      const basis = await history.recover(doc, anchor.tx, head);
      if (!sameRevision(basis.revision, anchor)) conflict(head);
      return continuation(anchor, basis, null);
    },
    async head() {
      await authorize("head");
      return current();
    },
    async read(input: { at?: Tx } = {}): Promise<{ revision: Revision; state: S }> {
      const recovered = await recoverAt(input.at, history.recover);
      return { revision: recovered.revision, state: recovered.state };
    },
    async changesSince({ tx }: { tx: Tx }) {
      return changePage(tx);
    },
    async changesRange({ after, through }: { after: Tx; through: Tx }) {
      if (!isTx(after) || !isTx(through) || BigInt(after) > BigInt(through)) invalid();
      return changePage(after, through);
    },
    create: (input: Create<N>, attribution?: AuthorizationContext) => mutate({ method: "create", input }, attribution),
    apply: (input: Apply<E>, attribution?: AuthorizationContext) => mutate({ method: "apply", input }, attribution),
    revertTo: (input: Revert, attribution?: AuthorizationContext) => mutate({ method: "revertTo", input }, attribution),
    async undo(input: Omit<Revert, "tx">, attribution?: AuthorizationContext) {
      if (!isTx(input.baseTx) || input.baseTx === "0") invalid();
      return mutate({ method: "revertTo", input: { ...input, tx: String(BigInt(input.baseTx) - 1n) } }, attribution);
    },
    fork: (input: Fork, attribution?: AuthorizationContext) => mutate({ method: "fork", input }, attribution),
    /** Restore a trusted archived pin into a private workspace, even after source compaction. */
    async stageFork(slice: ExecutableSlice<S>, trusted: CommitPin, target: Doc, destination: MemoryStorage): Promise<void> {
      const pin = userCopy(trusted);
      if (destination === storage || pin.doc !== doc || pin.engine !== engine || doc === target) invalid();
      await authorize("read");
      const source = await restoreSlice(slice, pin, kit);
      const staging = openHost({ ...options, storage: destination, requireBuild: true }, { ...source, pin });
      // The ordinary fork path checks both permissions, records lineage and samples a fresh recording time.
      await staging.fork({ requestId: "fork-" + pin.commitDigest, at: pin.tx, target,
        txMeta: { evidenceRefs: [pin.commitDigest] } });
    },
  };
}
