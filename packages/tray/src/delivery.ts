import { canonical, parseCanonical, type CommitPin, type Ctx, type Doc, type Revision, type StorageAdapter, type Tx } from "@mayotray/host";
import { LinkRefusal, type Change, type Delivery, type DeliveryRecord, type LinkClient, type LinkCursor, type LinkRegistry,
  type LinkSpec, type RetryState } from "@mayotray/link";
import { sanitizeId } from "./endpoints.js";
import { TrayError } from "./error.js";
import { evaluate, inputsOf, type AuditCache } from "./evaluate.js";
import { same, validFinding } from "./evidence.js";
import { classifyFailure, codeOf, failureCode } from "./failures.js";
import type { fencedStore } from "./host.js";
import {
  appliedOf, bindingOf, decisionOf, documentPolicy, finalize, mappingVersion, sameDecision, unavailable,
  type DeliveryDecision, type PolicyResult,
} from "./overlay.js";
import { guardEdits } from "./policies.js";
import { scheduler, type Schedule } from "./schedule.js";
import { matchesOutput, retainsGood, retainsPin, revisionOfPin } from "./status.js";
import type { CoordinatorSnapshot, Transition, TrayCoordinator } from "./store.js";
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

const cursorOf = (state: LinkRegistry, linkId: string) => state.cursors.find(row => row.linkId === linkId);
const covered = (cursor?: LinkCursor) => cursor?.observedThrough?.tx ?? cursor?.lastApplied?.sourceRev.tx;

function retryFailure(linkId: string, retry: RetryState): DeliveryFailure {
  return { ...retry, linkId, code: retry.reason, class: classifyFailure(retry.reason) };
}

/** The failure a link's own state implies. A withheld revision that was already applied has no retry in Link. */
function standingFailure(snapshot: CoordinatorSnapshot, linkId: string,
  cursor = cursorOf(snapshot.registry, linkId)): DeliveryFailure | undefined {
  if (cursor?.retry) return retryFailure(linkId, cursor.retry);
  const decision = decisionOf(snapshot.overlay, linkId);
  if (cursor && !cursor.observedThrough && cursor.lastApplied && unavailable(decision)) {
    return retryFailure(linkId, { attempts: 1, deadLetter: true, reason: decision?.failure ?? "PolicyBlocked",
      sourceRev: cursor.lastApplied.sourceRev });
  }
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

type Evidence = Awaited<ReturnType<typeof projection>>;
/** Journal projections and Link plans of one drain. Links that share a source revision share both. */
type Plans = {
  evidence: Map<string, Evidence>;
  routes: Map<string, { state: LinkRegistry; deliveries: Map<string, Delivery> }>;
};

async function plan(link: LinkClient, { evidence: projected, routes }: Plans, state: LinkRegistry, spec: LinkSpec,
  source: OpenedEngine, sourceRev: Revision, cursor: LinkCursor | undefined,
): Promise<{ delivery?: Delivery; observed?: LinkRegistry; resync?(): Delivery | undefined }> {
  const after = covered(cursor);
  if (after !== undefined && BigInt(sourceRev.tx) <= BigInt(after)) return {};
  const range = canonical([source.doc, sourceRev, after ?? null]);
  let evidence = cursor?.retry ? undefined : projected.get(range);
  if (!evidence && !cursor?.retry) {
    evidence = await projection(source, after, sourceRev.tx);
    if (evidence) projected.set(range, evidence);
  }
  function route(changes: Change[], full: boolean) {
    const key = full ? canonical([source.doc, sourceRev]) : range;
    let planned = routes.get(key);
    if (!planned || !same(planned.state.links, state.links) || !same(cursorOf(planned.state, spec.id), cursor)) {
      const { deliveries } = link.plan({ state, sourceDoc: source.doc, sourceRev, changes, gap: full });
      planned = { state, deliveries: new Map(deliveries.map(delivery => [delivery.link.id, delivery])) };
      routes.set(key, planned);
    }
    return planned.deliveries.get(spec.id);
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
  return { observed, resync: () => route([], true) };
}

function pins(cursor: LinkCursor, { source, target }: LinkSpec, doc: Doc, tx: Tx): boolean {
  const { lastApplied, observedThrough, retry } = cursor;
  return source.doc === doc && [lastApplied?.sourceRev, observedThrough, retry?.sourceRev].some(revision => revision?.tx === tx) ||
    target.doc === doc && lastApplied?.targetRev?.tx === tx;
}

/**
 * Records one applied delivery without sending Link the whole registry. Link compares the new revisions with those of other
 * cursors. Those cursors already agree with each other, so one that names each revision stands for the rest.
 */
function recordApplied(link: LinkClient, state: LinkRegistry, spec: LinkSpec, sourceRev: Revision,
  outcome: Extract<DeliveryRecord["outcome"], { kind: "applied" }>): LinkRegistry {
  const specs = new Map(state.links.map(row => [row.id, row]));
  const linkIds = new Set([spec.id]);
  for (const { doc, tx } of [{ doc: spec.source.doc, tx: sourceRev.tx }, { doc: spec.target.doc, tx: outcome.targetTx }]) {
    const witness = state.cursors.find(row => pins(row, specs.get(row.linkId)!, doc, tx));
    if (witness) linkIds.add(witness.linkId);
  }
  const { cursors } = link.recordDelivery({
    state: {
      ...state, links: state.links.filter(row => linkIds.has(row.id)), cursors: state.cursors.filter(row => linkIds.has(row.linkId)),
    }, linkId: spec.id, sourceRev, outcome,
  });
  const next = new Map(state.cursors.map(row => [row.linkId, row])).set(spec.id, cursorOf({ ...state, cursors }, spec.id)!);
  return { ...state, cursors: state.links.flatMap(({ id }) => next.get(id) ?? []) };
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
  onStale?(linkId: string): void;
  reviewed: Map<string, ReturnType<typeof inputsOf>>;
};

/** Freezes the command for one delivery. `compacted` is a committed delivery that it replaces, whose request ID is spent. */
async function prepare(runtime: DeliveryRuntime, spec: LinkSpec, { action, requestId: planned }: Pick<Delivery, "action" | "requestId">,
  sourceRev: Revision, snapshot: CoordinatorSnapshot, graph: Schedule, policyResult: PolicyResult,
  compacted?: StagedDelivery): Promise<StagedDelivery> {
  const { actor, engine } = runtime;
  const incarnation = snapshot.incarnations.get(spec.id)!;
  const source = engine(spec.source.doc);
  const target = engine(spec.target.doc);
  const targetBase = graph.heads.get(target.doc)!;
  const { output, sourcePin, targetHints } = policyResult;
  if (!output) throw new TrayError("InvalidScalar");
  const cursor = snapshot.registry.cursors.find(row => row.linkId === spec.id);
  const rebind = (!cursor?.lastApplied || !!compacted) && targetHints.sourceDoc === source.doc &&
    targetHints.sourceRev?.tx === sourceRev.tx && targetHints.sourceRev.digest === sourceRev.digest &&
    targetHints.sourceRev.engine === sourceRev.engine;
  const requestId = await sanitizeId(`delivery_${incarnation}_${planned}${compacted ? `_${compacted.requestId}` : ""}`);
  const edits = target.writeEdits(spec.target.element, output, source.doc, sourceRev, rebind);
  const ctx = structuredClone(await runtime.sampleContext());
  await guardEdits(target, targetBase, edits, ctx, documentPolicy(snapshot.overlay, target.doc).refuseOnError);
  const command: HostApply = {
    requestId, baseTx: targetBase.tx, edits, ctx, txMeta: { cause: "derived", evidenceRefs: [sourcePin.commitDigest] },
  };
  return {
    requestId, actor, incarnation, action, linkId: spec.id,
    sourceDoc: source.doc, sourceRev, targetDoc: target.doc, targetBase, command: canonical(command), policyResult,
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
  const { coordinator, engine, link, actor, emit, storage } = runtime;
  let snapshot = coordinator.read();
  const schedule = scheduler(snapshot.registry.links, engine);
  const plans: Plans = { evidence: new Map(), routes: new Map() };
  const skip = new Set<string>();
  const unchecked = new Set<string>();
  let interrupted: unknown;
  const cache: AuditCache = new Map();
  function advance() {
    const version = snapshot.version;
    snapshot = coordinator.read();
    if (snapshot.version !== version + 1) throw new TrayError("CoordinatorConflict");
  }
  function save(registry: LinkRegistry, change: Transition) {
    try {
      coordinator.saveRegistry(registry, snapshot.version, change);
      advance();
    } catch (error) {
      if (codeOf(error) !== "LimitExceeded") interrupted = error;
      throw error;
    }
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
  function unfinished(linkId: string, error: unknown, sourceRev: Revision) {
    unchecked.add(linkId);
    blocked(linkId, failureCode(error), sourceRev);
  }
  function report(failure: DeliveryFailure) {
    skip.add(failure.linkId);
    emit({ type: "failed", failure });
  }
  function failed(linkId: string, sourceRev: Revision, error: unknown, staged?: StagedDelivery,
    overlay?: Transition["overlay"], registry = snapshot.registry) {
    const code = failureCode(error);
    if (code === "CoordinatorConflict" || code === "WorkerMismatch" || (interrupted && error === interrupted)) throw error;
    const cursor = registry.cursors.find(item => item.linkId === linkId);
    if (BigInt(covered(cursor) ?? "-1") >= BigInt(sourceRev.tx)) {
      unchecked.add(linkId);
      blocked(linkId, code, sourceRev);
      return;
    }
    const kind = classifyFailure(code);
    const state = link.recordDelivery({
      state: registry, linkId, sourceRev,
      outcome: { kind: kind === "transient" ? "deferred" : "deadLetter", reason: code },
    });
    const retry = state.cursors.find(item => item.linkId === linkId)!.retry!;
    const failure = retryFailure(linkId, retry);
    save(state, {
      failure,
      ...(overlay && { overlay }),
      ...(retry.deadLetter && staged && { acknowledge: staged.requestId }),
    });
    report(failure);
  }
  let validated: { links: LinkSpec[]; dependencies: Schedule["dependencies"] } | undefined;
  /** Given the document a delivery changed, reads only that one again. Link revalidates when its topology changes. */
  async function validate(changed?: Doc) {
    const graph = await schedule(changed);
    const { links } = snapshot.registry;
    if (changed === undefined || graph.dependencies !== validated?.dependencies || !same(links, validated.links)) {
      link.validate(snapshot.registry, graph.dependencies);
      validated = { links, dependencies: graph.dependencies };
    }
    const cursors = new Map(snapshot.registry.cursors.map(row => [row.linkId, row]));
    for (const spec of snapshot.registry.links) {
      const code = graph.blocked.get(spec.id);
      if (code) blocked(spec.id, code, graph.heads.get(spec.source.doc));
      else {
        const failure = snapshot.failures.find(row => row.linkId === spec.id);
        const standing = standingFailure(snapshot, spec.id, cursors.get(spec.id));
        if (standing && !failure?.attempts) save(snapshot.registry, { failure: standing });
        else if (!standing && failure && !unchecked.has(spec.id)) save(snapshot.registry, { clearFailure: spec.id });
      }
    }
    return graph;
  }
  for (const item of snapshot.pending) {
    if (obsolete(snapshot, item)) save(snapshot.registry, { acknowledge: item.requestId });
    else if (item.actor !== actor) throw new TrayError("WorkerMismatch");
  }

  let graph: Schedule = await validate();
  function renew(spec: LinkSpec, result: PolicyResult, registry: LinkRegistry, checkedAt?: DeliveryDecision["checkedAt"]) {
    const previous = decisionOf(snapshot.overlay, spec.id)!;
    const { sourcePin, targetPin, good: _, ...mapped } = appliedOf(previous)!;
    const overlay = finalize(snapshot.overlay, spec.id, { ...result, ...mapped }, targetPin,
      revisionOfPin(result.sourcePin), sourcePin, checkedAt ?? previous.checkedAt);
    save(registry, { clearFailure: spec.id, overlay });
  }

  async function withhold(spec: LinkSpec, result: PolicyResult, targetPin: CommitPin, staged?: StagedDelivery,
    reviewing = false) {
    const linkId = spec.id;
    const target = engine(spec.target.doc);
    const sourceRev = graph.heads.get(spec.source.doc)!;
    const cursor = snapshot.registry.cursors.find(row => row.linkId === linkId);
    const stored = decisionOf(snapshot.overlay, linkId);
    const overlay = finalize(snapshot.overlay, linkId, result, targetPin, sourceRev);
    const decision = decisionOf(overlay, linkId)!;
    if (decision.action === "hold") {
      const applied = appliedOf(stored);
      if (applied?.output && (applied.good || (result.output && canonical(result.output) === canonical(applied.output) &&
          !result.findings.some(item => item.severity === "error")))) {
        decision.lastGood = { scalar: applied.output, hints: applied.targetHints, sourcePin: applied.sourcePin,
          targetPin: applied.targetPin, findings: decision.lastGood?.findings ?? [] };
      }
      if (decision.lastGood && !await retainsGood(spec, target, targetPin, decision.lastGood, cursor)) delete decision.lastGood;
    }
    const reason = result.failure ?? "PolicyBlocked";
    const dead = cursor?.retry?.deadLetter && cursor.retry.sourceRev.tx === sourceRev.tx;
    if (reviewing && stored && sameDecision(stored, result) && !!stored.lastGood === !!decision.lastGood &&
        !buildChanged(stored, result.sourcePin, targetPin) && (!dead || cursor.retry?.reason === reason)) return;
    const acknowledge = staged && { acknowledge: staged.requestId };
    const delivered = cursor?.lastApplied?.sourceRev.tx === sourceRev.tx;
    if (!unavailable(decision)) {
      const prior = dead ? link.reopen({ state: snapshot.registry, linkId, sourceRev }) : snapshot.registry;
      const state = delivered ? prior : link.ackHeld({ state: prior, linkId, sourceRev });
      save(state, { clearFailure: linkId, overlay, ...acknowledge });
    } else if (delivered) {
      const failure = standingFailure({ ...snapshot, overlay }, linkId)!;
      save(snapshot.registry, { failure, overlay, ...acknowledge });
      report(failure);
    } else if (dead && cursor.retry?.reason === reason) {
      save(snapshot.registry, { overlay });
    } else {
      const prior = dead || cursor?.observedThrough?.tx === sourceRev.tx
        ? link.reopen({ state: snapshot.registry, linkId, sourceRev }) : snapshot.registry;
      failed(linkId, sourceRev, new TrayError(reason), staged, overlay, prior);
    }
    if (decision.action === "hold") runtime.onStale?.(linkId);
  }

  function buildChanged(stored: Pick<DeliveryDecision, "sourcePin" | "targetPin" | "checkedAt">, sourcePin: CommitPin,
    targetPin: CommitPin) {
    const checked = stored.checkedAt ?? stored;
    return checked.sourcePin.buildDigest !== sourcePin.buildDigest || checked.targetPin.buildDigest !== targetPin.buildDigest;
  }

  const headPin = (doc: Doc) => engine(doc).host.pin(graph.heads.get(doc)!.tx);

  /** Evaluates a revision Link already settled, whose inherited findings may have changed. Returns whether to plan it again. */
  async function review(spec: LinkSpec, sourceRev: Revision, cursor: LinkCursor, dead: boolean): Promise<boolean> {
    const linkId = spec.id;
    const stored = decisionOf(snapshot.overlay, linkId);
    const reason = cursor.retry?.reason;
    if (dead ? reason !== "PolicyBlocked" && reason !== "ProvenanceLimit" && reason !== "InvalidTransform" : !stored) return false;
    const inputs = inputsOf(snapshot, spec, sourceRev, graph);
    if (same(runtime.reviewed.get(linkId), inputs)) return false;
    const delivered = !dead && !cursor.observedThrough;
    try {
      const [sourcePin, targetPin] = await Promise.all([headPin(spec.source.doc), headPin(spec.target.doc)]);
      const applied = appliedOf(stored);
      const prior = stored?.action === "pass" ? stored : applied ?? stored;
      const rebuilt = !!prior && buildChanged(prior, sourcePin, targetPin);
      const result = await evaluate(runtime, spec, snapshot, graph, cache, {
        sourcePin, mapped: !rebuilt && (delivered || stored?.action === "pass") ? applied : undefined,
      });
      if (result.action !== "pass") {
        await withhold(spec, result, targetPin, undefined, true);
      } else if (!dead && (delivered || stored?.action === "pass" && !rebuilt)) {
        if (rebuilt) {
          const target = engine(spec.target.doc);
          if (applied?.output && canonical(applied.output) === canonical(result.output) &&
              canonical(applied.sourcePin) === canonical(sourcePin) &&
              await retainsPin(target, applied.targetPin, cursor) &&
              await matchesOutput(spec, target, targetPin.tx, applied.output, applied.targetHints,
                revisionOfPin(applied.sourcePin))) {
            renew(spec, result, snapshot.registry, { sourcePin, targetPin });
          }
        } else if (!stored || !sameDecision(stored, result)) renew(spec, result, snapshot.registry);
      } else {
        save(link.reopen({ state: snapshot.registry, linkId, sourceRev }), { clearFailure: linkId });
        return true;
      }
      runtime.reviewed.set(linkId, inputsOf(snapshot, spec, sourceRev, graph));
    } catch (error) {
      if (!dead) failed(linkId, sourceRev, error);
      else if (failureCode(error) === "CoordinatorConflict" || error === interrupted) throw error;
    }
    return false;
  }

  /** Settles a revision that leaves the linked value unchanged. Returns a delivery when a withheld value may now pass. */
  async function observe(spec: LinkSpec, { observed, resync }: Awaited<ReturnType<typeof plan>>) {
    const stored = decisionOf(snapshot.overlay, spec.id);
    if (!observed) return;
    if (!stored) {
      save(observed, { clearFailure: spec.id });
      return;
    }
    const applied = appliedOf(stored);
    const [sourcePin, targetPin] = await Promise.all([headPin(spec.source.doc), headPin(spec.target.doc)]);
    const prior = stored.action === "pass" ? stored : applied ?? stored;
    const rebuilt = buildChanged(prior, sourcePin, targetPin);
    const result = await evaluate(runtime, spec, snapshot, graph, cache, {
      sourcePin, mapped: !rebuilt && stored.action === "pass" ? applied : undefined,
    });
    if (result.action !== "pass") await withhold(spec, result, targetPin);
    else if (rebuilt) return resync?.();
    else if (stored.action === "pass" && sameDecision(stored, result)) save(observed, { clearFailure: spec.id });
    else if (applied && canonical([applied.source, applied.sourceHints]) === canonical([result.source, result.sourceHints])) {
      renew(spec, result, observed);
    } else return resync?.();
  }

  /**
   * Delivers again a good value whose commit was compacted before it was acknowledged, when the source no longer passes.
   * The link can then hold that value. Returns nothing once the target shows something else.
   */
  async function restore(spec: LinkSpec, compacted: StagedDelivery): Promise<StagedDelivery | undefined> {
    const { policyResult, sourceRev } = compacted;
    const target = engine(spec.target.doc);
    const { tx } = graph.heads.get(target.doc)!;
    if (!policyResult?.good || !policyResult.output ||
        !await matchesOutput(spec, target, tx, policyResult.output, policyResult.targetHints, sourceRev)) return;
    return prepare(runtime, spec, compacted, sourceRev, snapshot, graph, policyResult, compacted);
  }

  async function process(spec: LinkSpec): Promise<boolean> {
    const source = engine(spec.source.doc);
    const target = engine(spec.target.doc);
    const linkId = spec.id;
    let compacted: StagedDelivery | undefined;
    for (let attempt = 0; ; attempt++) {
      if (skip.has(linkId)) return false;
      const sourceRev = graph.heads.get(source.doc)!;
      const cursor = snapshot.registry.cursors.find(row => row.linkId === linkId);
      const dead = !!cursor?.retry?.deadLetter && cursor.retry.sourceRev.tx === sourceRev.tx;
      if (cursor && (dead || BigInt(covered(cursor) ?? "-1") >= BigInt(sourceRev.tx))) {
        if (await review(spec, sourceRev, cursor, dead)) continue;
        return false;
      }
      const row = snapshot.pending.find(item => item.linkId === linkId);
      let staged = compacted && row?.requestId === compacted.requestId ? undefined : row;
      let prepared: StagedDelivery | undefined;
      let evaluated = false;
      try {
        let committed = false;
        if (staged) {
          coordinator.stage(staged, snapshot.version);
          advance();
          committed = !!await storage.receipt(target.doc, staged.requestId);
        }
        if (staged && !committed) {
          const { policyResult } = staged;
          const current = staged.sourceRev.tx === sourceRev.tx && policyResult && attempt === 0
            ? await evaluate(runtime, spec, snapshot, graph, cache, { mapped: policyResult }) : undefined;
          if (staged.sourceRev.tx !== sourceRev.tx ||
              current && (current.action !== policyResult!.action || !same(current.findings, policyResult!.findings))) {
            save(snapshot.registry, { acknowledge: staged.requestId });
            staged = undefined;
          }
        }
        if (!staged || !committed && attempt > 0) {
          const next = await plan(link, plans, snapshot.registry, spec, source, sourceRev, cursor);
          const delivery = next.delivery ?? await observe(spec, next);
          if (!delivery) {
            if (compacted && snapshot.pending.some(item => item.requestId === compacted!.requestId)) {
              save(snapshot.registry, { acknowledge: compacted.requestId });
            }
            return false;
          }
          const result = await evaluate(runtime, spec, snapshot, graph, cache);
          evaluated = result.action === "pass";
          if (evaluated) prepared = await prepare(runtime, spec, delivery, sourceRev, snapshot, graph, result, compacted);
          else if (compacted && result.action === "hold") prepared = await restore(spec, compacted);
          if (!prepared) {
            await withhold(spec, result, await headPin(spec.target.doc), row);
            return false;
          }
        }
      } catch (error) {
        if (gap(error) && attempt < 3) {
          graph = await validate();
          continue;
        }
        if (codeOf(error) === "Forbidden") unfinished(linkId, error, sourceRev);
        else failed(linkId, sourceRev, error, staged ?? compacted);
        return false;
      }
      if (prepared) {
        try {
          if (!staged && compacted) {
            coordinator.saveRegistry(snapshot.registry, snapshot.version, { stage: prepared, acknowledge: compacted.requestId });
          } else coordinator.stage(prepared, snapshot.version);
        } catch (error) {
          if (codeOf(error) !== "LimitExceeded") throw error;
          failed(linkId, sourceRev, error, staged ?? compacted);
          return false;
        }
        advance();
        staged = prepared;
      }
      if (!staged || obsolete(snapshot, staged)) throw new TrayError("CoordinatorConflict");
      if (staged.actor !== actor) throw new TrayError("WorkerMismatch");
      const result = staged.policyResult;
      if (result?.schema !== 1 || result.action !== "pass" || !result.output || !result.targetHints ||
          !result.source || !result.sourceHints || result.generation !== staged.incarnation ||
          canonical(revisionOfPin(result.sourcePin)) !== canonical(staged.sourceRev) ||
          result.mappingVersion !== mappingVersion || result.policyVersion !== bindingOf(snapshot.overlay, spec).policyVersion ||
          !Array.isArray(result.findings) || !result.findings.every(validFinding)) throw new TrayError("ExpectationUnchecked");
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
        if (codeOf(error) === "Forbidden" && await storage.receipt(target.doc, staged.requestId)) {
          unfinished(linkId, error, staged.sourceRev);
        } else failed(linkId, staged.sourceRev, error, staged);
        return false;
      }
      const targetRev = revisionOf(receipt);
      let targetPin: CommitPin;
      try {
        targetPin = await target.host.pin(targetRev.tx);
      } catch (error) {
        if (codeOf(error) === "BelowFloor" && attempt < 3) {
          compacted = staged;
          graph = await validate();
          continue;
        }
        unfinished(linkId, error, staged.sourceRev);
        return false;
      }
      let state: LinkRegistry;
      try {
        state = recordApplied(link, snapshot.registry, spec, staged.sourceRev, {
          kind: "applied", targetTx: targetRev.tx, targetRev, requestId: staged.requestId, mappingVersion,
        });
      } catch (error) {
        if (!(error instanceof LinkRefusal)) throw error;
        unchecked.add(linkId);
        blocked(linkId, failureCode(error), staged.sourceRev);
        return false;
      }
      save(state, {
        acknowledge: staged.requestId, clearFailure: linkId,
        overlay: finalize(snapshot.overlay, linkId, result, targetPin, staged.sourceRev),
      });
      for (const { id, target: { doc } } of snapshot.registry.links) {
        const known = runtime.reviewed.get(id);
        if (known && doc === target.doc && same(known.targetRev, staged.targetBase)) runtime.reviewed.set(id, { ...known, targetRev });
      }
      if (evaluated) {
        runtime.reviewed.set(linkId, inputsOf(snapshot, spec, staged.sourceRev, {
          heads: new Map(graph.heads).set(target.doc, targetRev), dependencies: graph.dependencies,
        }));
      }
      emit({ type: "delivery", linkId, sourceRev: staged.sourceRev, targetRev });
      return true;
    }
  }

  for (let pass = 0; pass <= snapshot.registry.links.length + 1; pass++) {
    let progressed = false;
    for (const spec of graph.order) {
      if (await process(spec)) {
        progressed = true;
        graph = await validate(spec.target.doc);
      }
    }
    if (!progressed) {
      if (coordinator.version() !== snapshot.version) throw new TrayError("CoordinatorConflict");
      return;
    }
    graph = await validate();
  }
  if (coordinator.version() !== snapshot.version) throw new TrayError("CoordinatorConflict");
  if (graph.order.some(spec => {
    const cursor = snapshot.registry.cursors.find(row => row.linkId === spec.id);
    const tx = graph.heads.get(spec.source.doc)!.tx;
    return BigInt(covered(cursor) ?? "-1") < BigInt(tx) &&
      !(cursor?.retry?.deadLetter && cursor.retry.sourceRev.tx === tx);
  })) throw new TrayError("DeliveryLoop");
}
