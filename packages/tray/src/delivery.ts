import { canonical, parseCanonical, type Ctx, type Doc, type Revision, type StorageAdapter, type Tx } from "@mayotray/host";
import type { Change, Delivery, LinkClient, LinkCursor, LinkRegistry, LinkSpec, RetryState } from "@mayotray/link";
import { sanitizeId } from "./endpoints.js";
import { TrayError } from "./error.js";
import { classifyFailure, codeOf, failureCode } from "./failures.js";
import type { fencedStore } from "./host.js";
import { scheduler, type Schedule } from "./schedule.js";
import type { CoordinatorSnapshot, Transition, TrayCoordinator } from "./store.js";
import { mapScalar } from "./transforms.js";
import type { DeliveryFailure, HostApply, OpenedEngine, StagedDelivery, TrayEvent } from "./types.js";

export function revisionOf(receipt: string): Revision {
  const parsed = parseCanonical(receipt) as { ok: boolean; value?: Revision };
  if (!parsed?.ok || !parsed.value) throw new TrayError("InvalidDeliveryReceipt");
  const { tx, digest, engine } = parsed.value;
  if (typeof tx !== "string" || typeof digest !== "string" || typeof engine !== "string") {
    throw new TrayError("InvalidDeliveryReceipt");
  }
  return { tx, digest, engine };
}

const covered = (cursor?: LinkCursor) => cursor?.observedThrough?.tx ?? cursor?.lastApplied?.sourceRev.tx;

function retryFailure(linkId: string, retry: RetryState): DeliveryFailure {
  return { ...retry, linkId, code: retry.reason, class: classifyFailure(retry.reason) };
}

async function projection(source: OpenedEngine, after: Tx | undefined, through: Tx) {
  const revisions: { tx: Tx; changes: Change[] }[] = [];
  const changes: Change[] = [];
  if (after === undefined) return;
  try {
    const journal = await source.host.changesSince({ tx: after });
    let previous = BigInt(after);
    for (const entry of journal.changes) {
      if (BigInt(entry.tx) > BigInt(through)) break;
      if (BigInt(entry.tx) !== ++previous) return;
      const projected = source.projectChanges(entry.diff);
      if (!projected || changes.length + projected.length > 65_536) return;
      revisions.push({ tx: entry.tx, changes: projected });
      changes.push(...projected);
    }
    if (revisions.at(-1)?.tx === through) return { revisions, changes };
  } catch (error) {
    if (!gap(error)) throw error;
  }
}

function gap(error: unknown) {
  return codeOf(error) === "BelowFloor" || codeOf(error) === "ChangesUnavailable";
}

async function plan(link: LinkClient, state: LinkRegistry, spec: LinkSpec, source: OpenedEngine, sourceRev: Revision,
  cursor: LinkCursor | undefined): Promise<{ delivery?: Delivery; observed?: LinkRegistry }> {
  const after = covered(cursor);
  if (after !== undefined && BigInt(sourceRev.tx) <= BigInt(after)) return {};
  const evidence = cursor?.retry ? undefined : await projection(source, after, sourceRev.tx);
  function route(changes: Change[], full: boolean) {
    return link.plan({ state, sourceDoc: source.doc, sourceRev, changes, gap: full })
      .deliveries.find(delivery => delivery.link.id === spec.id);
  }
  const delivery = route(evidence?.changes ?? [], !evidence);
  if (delivery) return { delivery };
  if (!evidence) return {};
  let observed = state;
  try {
    for (const entry of evidence.revisions) {
      const pin = await source.host.pin(entry.tx);
      const revision = { tx: pin.tx, engine: pin.engine, digest: pin.stateDigest };
      observed = link.ackObserved({ state: observed, linkId: spec.id, sourceRev: revision, changes: entry.changes });
    }
  } catch (error) {
    if (!gap(error)) throw error;
    const resync = route([], true);
    return resync ? { delivery: resync } : {};
  }
  return { observed };
}

type DeliveryRuntime = {
  coordinator: TrayCoordinator;
  actor: string;
  link: LinkClient;
  storage: StorageAdapter;
  apply: ReturnType<typeof fencedStore>["apply"];
  sampleContext(): Ctx | Promise<Ctx>;
  engine(doc: Doc): OpenedEngine;
  emit(event: TrayEvent): void;
};

async function prepare(runtime: DeliveryRuntime, delivery: Delivery, incarnation: string, heads: Map<Doc, Revision>,
  cursor: LinkCursor | undefined) {
  const { actor, link, engine } = runtime;
  const spec = delivery.link;
  const source = engine(spec.source.doc);
  const target = engine(spec.target.doc);
  const sourceRev = heads.get(source.doc)!;
  const targetBase = heads.get(target.doc)!;
  const pin = await source.host.pin(sourceRev.tx);
  const scalar = link.validateScalar(await source.readScalar(spec.source.element, sourceRev.tx));
  const sourceHints = await source.targetHints?.(spec.source.element, sourceRev.tx) ?? {};
  const targetHints = await target.targetHints?.(spec.target.element, targetBase.tx) ?? {};
  const rebind = !cursor?.lastApplied && targetHints.sourceDoc === source.doc &&
    targetHints.sourceRev?.tx === sourceRev.tx && targetHints.sourceRev.digest === sourceRev.digest &&
    targetHints.sourceRev.engine === sourceRev.engine;
  const value = mapScalar(scalar, spec.transform, sourceHints, targetHints);
  const requestId = await sanitizeId(`delivery_${incarnation}_${delivery.requestId}`);
  const command: HostApply = {
    requestId, baseTx: targetBase.tx,
    edits: target.writeEdits(spec.target.element, value, source.doc, sourceRev, rebind),
    txMeta: { cause: "derived", evidenceRefs: [pin.commitDigest] },
    ctx: await runtime.sampleContext(),
  };
  return {
    requestId, actor, incarnation, action: delivery.action, linkId: spec.id,
    sourceDoc: source.doc, sourceRev, targetDoc: target.doc, targetBase, command: canonical(command),
  };
}

function obsolete(snapshot: CoordinatorSnapshot, item: StagedDelivery) {
  const spec = snapshot.registry.links.find(link => link.id === item.linkId);
  if (!spec?.enabled || spec.source.doc !== item.sourceDoc || spec.target.doc !== item.targetDoc ||
      !item.incarnation || item.incarnation !== snapshot.incarnations.get(item.linkId)) return true;
  const cursor = snapshot.registry.cursors.find(row => row.linkId === item.linkId);
  const tx = BigInt(item.sourceRev.tx);
  const retry = cursor?.retry;
  return tx <= BigInt(covered(cursor) ?? "-1") || !!retry && (tx < BigInt(retry.sourceRev.tx) ||
    retry.deadLetter && retry.sourceRev.tx === item.sourceRev.tx);
}

export async function deliver(runtime: DeliveryRuntime) {
  const { coordinator, engine, link, actor, emit } = runtime;
  let snapshot = coordinator.read();
  const schedule = scheduler(snapshot.registry.links, engine);
  const skip = new Set<string>();
  function advance() {
    const version = snapshot.version;
    snapshot = coordinator.read();
    if (snapshot.version !== version + 1) throw new TrayError("CoordinatorConflict");
  }
  function save(registry: LinkRegistry, change?: Transition) {
    coordinator.saveRegistry(registry, snapshot.version, change);
    advance();
  }
  function blocked(linkId: string, code: string, sourceRev?: Revision) {
    skip.add(linkId);
    const prior = snapshot.failures.find(row => row.linkId === linkId);
    if (prior?.code === code && prior.sourceRev?.tx === sourceRev?.tx) return;
    const failure: DeliveryFailure = {
      linkId, code, reason: code, class: classifyFailure(code), deadLetter: false, ...(sourceRev && { sourceRev }),
    };
    save(snapshot.registry, { failure });
    emit({ type: "failed", failure });
  }
  function failed(linkId: string, sourceRev: Revision, error: unknown, staged?: StagedDelivery) {
    const code = failureCode(error);
    if (code === "CoordinatorConflict" || code === "WorkerMismatch") throw error;
    const kind = classifyFailure(code);
    const state = link.recordDelivery({
      state: snapshot.registry, linkId, sourceRev,
      outcome: { kind: kind === "transient" ? "deferred" : "deadLetter", reason: code },
    });
    const retry = state.cursors.find(item => item.linkId === linkId)!.retry!;
    const failure = retryFailure(linkId, retry);
    save(state, { failure, ...(retry.deadLetter && staged && { acknowledge: staged.requestId }) });
    skip.add(linkId);
    emit({ type: "failed", failure });
  }
  async function validate() {
    const graph = await schedule();
    link.validate(snapshot.registry, graph.dependencies);
    for (const spec of snapshot.registry.links) {
      const code = graph.blocked.get(spec.id);
      if (code) blocked(spec.id, code, graph.heads.get(spec.source.doc));
      else {
        const failure = snapshot.failures.find(row => row.linkId === spec.id);
        const retry = snapshot.registry.cursors.find(cursor => cursor.linkId === spec.id)?.retry;
        if (retry && !failure?.attempts) save(snapshot.registry, { failure: retryFailure(spec.id, retry) });
        else if (!retry && failure) save(snapshot.registry, { clearFailure: spec.id });
      }
    }
    return graph;
  }
  for (const item of snapshot.pending) {
    if (obsolete(snapshot, item)) save(snapshot.registry, { acknowledge: item.requestId });
    else if (item.actor !== actor) throw new TrayError("WorkerMismatch");
  }

  let graph: Schedule = await validate();
  async function process(spec: LinkSpec): Promise<boolean> {
    const source = engine(spec.source.doc);
    const target = engine(spec.target.doc);
    const linkId = spec.id;
    for (let attempt = 0; ; attempt++) {
      if (skip.has(linkId)) return false;
      const sourceRev = graph.heads.get(source.doc)!;
      const cursor = snapshot.registry.cursors.find(row => row.linkId === linkId);
      let staged = snapshot.pending.find(row => row.linkId === linkId);
      if (staged && staged.sourceRev.tx !== sourceRev.tx && !await runtime.storage.receipt(target.doc, staged.requestId)) {
        save(snapshot.registry, { acknowledge: staged.requestId });
        staged = undefined;
      }
      if (!staged || attempt > 0) {
        let next;
        let prepared;
        try {
          next = await plan(link, snapshot.registry, spec, source, sourceRev, cursor);
          if (next.delivery) prepared = await prepare(runtime, next.delivery, snapshot.incarnations.get(linkId)!, graph.heads, cursor);
        } catch (error) {
          if (gap(error) && attempt < 3) {
            graph = await validate();
            continue;
          }
          failed(linkId, sourceRev, error, staged);
          return false;
        }
        if (next.observed) save(next.observed, { clearFailure: linkId });
        if (!prepared) return false;
        coordinator.stage(prepared, snapshot.version);
        advance();
        staged = prepared;
      }
      if (obsolete(snapshot, staged)) throw new TrayError("CoordinatorConflict");
      if (staged.actor !== actor) throw new TrayError("WorkerMismatch");
      const command = parseCanonical(staged.command) as HostApply;
      let receipt: string;
      try {
        receipt = await runtime.apply(target.host, command, snapshot.version, graph.heads, {
          origin: "tray", relatedDocs: [{ doc: staged.sourceDoc, linkId }], onBehalfOf: actor,
        });
      } catch (error) {
        if (coordinator.version() !== snapshot.version) throw new TrayError("CoordinatorConflict");
        if (codeOf(error) === "Conflict" && attempt < 3) {
          graph = await validate();
          continue;
        }
        failed(linkId, staged.sourceRev, error, staged);
        return false;
      }
      const targetRev = revisionOf(receipt);
      const state = link.recordDelivery({
        state: snapshot.registry, linkId, sourceRev: staged.sourceRev,
        outcome: {
          kind: "applied", targetTx: targetRev.tx, targetRev, requestId: staged.requestId,
          ...(spec.transform && { mappingVersion: spec.transform }),
        },
      });
      save(state, { acknowledge: staged.requestId, clearFailure: linkId });
      emit({ type: "delivery", linkId, sourceRev: staged.sourceRev, targetRev });
      return true;
    }
  }

  for (let pass = 0; pass <= snapshot.registry.links.length + 1; pass++) {
    let progressed = false;
    for (const spec of graph.order) {
      if (await process(spec)) {
        progressed = true;
        graph = await validate();
      }
    }
    if (!progressed) {
      if (coordinator.version() !== snapshot.version) throw new TrayError("CoordinatorConflict");
      return;
    }
  }
  throw new TrayError("DeliveryLoop");
}
