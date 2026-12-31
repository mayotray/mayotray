import { namedSelections, type NamedSelections, type SelectionRunner } from "./selections.js";
import { createBrain } from "@mayotray/brain";
import { canonical, MemoryStorage, parseCanonical } from "@mayotray/host";
import type { Ctx, Doc, Revision, StorageAdapter, Tx } from "@mayotray/host";
import { createLink } from "@mayotray/link";
import type { Change, CutCheck, Dependency, Endpoint, LinkClient, LinkRegistry, LinkSpec, Scalar } from "@mayotray/link";
import { createDocAdapter } from "./adapters/doc.js";
import { createSheetAdapter } from "./adapters/sheet.js";
import { createSlidesAdapter } from "./adapters/slides.js";
import { a1, addrOf, linkId, resolveDecl, sheetCell, slotElement } from "./endpoints.js";
import { TrayError } from "./error.js";
import { classifyFailure, codeOf, cyclePath } from "./failures.js";
import { createMemoryCoordinator, type TrayCoordinator } from "./store.js";
import { applyTransform, parseTransform, transformKind } from "./transforms.js";
import { coerceForExpectation, compatibleTransform } from "./values.js";
import type {
  Authorization, CellRef, CreateInit, DurableEngine, EngineAdapter, EngineHandle, EngineKind, LinkDecl,
  DeliveryFailure, OpenedEngine, Settlement, SheetHandle, SlotHandle, StagedDelivery, TrayEvent, TraySubscription, TrayWasm,
} from "./types.js";

export const defaultTrayContext: Ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const maxPasses = 32;
const maxConflictRetries = 3;

export type TrayOptions = {
  selectionRunner?: SelectionRunner;
  wasm: TrayWasm;
  storage?: StorageAdapter;
  coordinator?: TrayCoordinator;
  actor?: string;
  authorize?: (input: Authorization) => boolean | Promise<boolean>;
  sampleContext?: () => Ctx | Promise<Ctx>;
  adapters?: EngineAdapter[];
  requireBuild?: boolean;
  build?: string;
};

export interface Tray {
  readonly selections: NamedSelections;
  readonly storage: StorageAdapter;
  readonly planner: LinkClient;
  create(kind: "sheet", doc: Doc, init?: CreateInit): Promise<SheetHandle>;
  create(kind: "slides" | "doc", doc: Doc, init?: CreateInit): Promise<SlotHandle>;
  create(kind: EngineKind, doc: Doc, init?: CreateInit): Promise<SheetHandle | SlotHandle>;
  open(doc: Doc): SheetHandle | SlotHandle;
  host(doc: Doc): DurableEngine;
  documents(): readonly { doc: Doc; kind: EngineKind }[];
  link(source: Endpoint, target: Endpoint, options?: { id?: string; transform?: string; enabled?: boolean }): Promise<Settlement>;
  unlink(id: string): Promise<void>;
  install(spec: { links: readonly LinkDecl[] }): Promise<Settlement>;
  settle(): Promise<Settlement>;
  status(): Promise<Settlement>;
  subscribe(listener: (event: TrayEvent) => void | Promise<void>, options?: { signal?: AbortSignal }): TraySubscription;
  registry(): LinkRegistry;
}

export type { CreateInit, EngineHandle, SheetHandle, SlotHandle };

function revisionOf(receipt: string): Revision {
  let parsed: unknown;
  try {
    parsed = parseCanonical(receipt);
  } catch (cause) {
    throw new TrayError("InvalidDeliveryReceipt", {}, { cause });
  }
  if (parsed === null || typeof parsed !== "object" || !("ok" in parsed) || parsed.ok !== true || !("value" in parsed)) {
    throw new TrayError("InvalidDeliveryReceipt");
  }
  const value = parsed.value;
  if (value === null || typeof value !== "object" || !("tx" in value) || !("digest" in value) || !("engine" in value)) {
    throw new TrayError("InvalidDeliveryReceipt");
  }
  const { tx, digest, engine } = value as Revision;
  if (typeof tx !== "string" || typeof digest !== "string" || typeof engine !== "string") {
    throw new TrayError("InvalidDeliveryReceipt");
  }
  return { tx, digest, engine };
}

function emptyCut(): CutCheck {
  return { blockers: [], consistent: true, settled: true };
}

function sameEndpoint(left: Endpoint, right: Endpoint) {
  return canonical(left) === canonical(right);
}

export async function openTray(options: TrayOptions): Promise<Tray> {
  const actor = options.actor ?? "local";
  const storage = options.storage ?? new MemoryStorage();
  const authorize = options.authorize ?? ((input: Authorization) => input.actor === actor);
  const sampleContext = options.sampleContext ?? (() => defaultTrayContext);
  const requireBuild = options.requireBuild ?? true;
  const build = options.build ?? "@mayotray/tray@0.3.0";
  const brain = createBrain({ wasm: options.wasm.brain });
  const link = createLink({ wasm: options.wasm.link });
  const coordinator = options.coordinator ?? createMemoryCoordinator();
  const adapters = new Map<EngineKind, EngineAdapter>();
  for (const adapter of options.adapters ?? [
    ...(options.wasm.sheet ? [createSheetAdapter(options.wasm.sheet)] : []),
    ...(options.wasm.slides ? [createSlidesAdapter(options.wasm.slides)] : []),
    ...(options.wasm.doc ? [createDocAdapter(options.wasm.doc)] : []),
  ]) adapters.set(adapter.kind, adapter);
  const engines = new Map<Doc, OpenedEngine>();
  const feeds = new Map<Doc, ReturnType<DurableEngine["subscribe"]>>();
  const listeners = new Set<(event: TrayEvent) => void | Promise<void>>();
  let busy = Promise.resolve();
  const live = namedSelections({
    actor, brain, authorize, engine, exclusive, emit, log: coordinator.selections, run: options.selectionRunner,
  });
  const skip = new Set<string>();

  const store = {
    storage, actor, brain, requireBuild, build, authorize, sampleContext,
  };

  function emit(event: TrayEvent) {
    for (const listener of listeners) {
      try {
        void Promise.resolve(listener(event)).catch(() => undefined);
      } catch {
        /* a failing subscriber must not break delivery */
      }
    }
  }

  function watch(opened: OpenedEngine) {
    if (feeds.has(opened.doc)) return;
    const feed = opened.host.subscribe(opened.doc, {}, event => {
      if (event !== null && typeof event === "object" && "type" in event && event.type === "revision" && "revision" in event) {
        emit({ type: "revision", doc: opened.doc, revision: event.revision as Revision });
      }
    });
    feeds.set(opened.doc, feed);
  }

  function adapter(kind: EngineKind): EngineAdapter {
    const found = adapters.get(kind);
    if (!found) throw new TrayError("UnknownEngine", { kind });
    return found;
  }

  function mount(opened: OpenedEngine) {
    engines.set(opened.doc, opened);
    watch(opened);
  }

  function engine(doc: Doc): OpenedEngine {
    const opened = engines.get(doc);
    if (!opened) throw new TrayError("UnknownDocument", { doc });
    return opened;
  }

  function kindOf(doc: Doc): EngineKind | undefined {
    return engines.get(doc)?.kind;
  }

  async function exclusive<T>(run: () => Promise<T>): Promise<T> {
    const wait = busy;
    let release!: () => void;
    busy = new Promise(resolve => { release = resolve; });
    await wait;
    try {
      return await run();
    } finally {
      release();
    }
  }

  async function dependencies(): Promise<Dependency[]> {
    const lists = await Promise.all([...engines.values()].map(opened => opened.dependencies()));
    return lists.flat();
  }

  async function cutOf(registry: LinkRegistry): Promise<CutCheck> {
    if (engines.size === 0) return emptyCut();
    const members = [];
    for (const opened of engines.values()) {
      const pin = await opened.host.pin();
      members.push({ doc: pin.doc, tx: pin.tx, digest: pin.stateDigest });
    }
    return link.checkCut({ state: registry, members });
  }

  async function snapshot(): Promise<Settlement> {
    const pending = coordinator.pending();
    const cut = await cutOf(coordinator.registry());
    const stale = await live.reconcile(false);
    return {
      settled: pending.length === 0 && cut.settled && stale.length === 0,
      ...(stale.length ? { staleSelections: stale } : {}),
      pending,
      failed: coordinator.failures(),
      cut,
    };
  }

  async function report(): Promise<Settlement> {
    const status = await snapshot();
    if (status.settled) emit({ type: "settled", status });
    return status;
  }

  function fail(failure: DeliveryFailure) {
    coordinator.recordFailure(failure);
    emit({ type: "failed", failure });
  }

  function mappingOf(linkId: string) {
    const transform = coordinator.registry().links.find(item => item.id === linkId)?.transform;
    return transform ? { mappingVersion: transform } : {};
  }

  function record(state: LinkRegistry, linkId: string, sourceRev: Revision, outcome: Parameters<LinkClient["recordDelivery"]>[0]["outcome"]) {
    return link.recordDelivery({ state, linkId, sourceRev, outcome });
  }

  function recordFailure(linkId: string, sourceRev: Revision, code: string) {
    const classified = classifyFailure(code);
    const state = record(coordinator.registry(), linkId, sourceRev, {
      kind: classified === "transient" ? "deferred" : "deadLetter", reason: code,
    });
    coordinator.saveRegistry(state);
    const retry = state.cursors.find(item => item.linkId === linkId)?.retry;
    const deadLetter = retry?.deadLetter ?? (classified !== "transient");
    fail({
      linkId, sourceRev, reason: code, code, class: classified, deadLetter,
      ...(retry ? { attempts: retry.attempts } : {}),
    });
    skip.add(linkId);
    return deadLetter;
  }

  async function applyStaged(staged: StagedDelivery, target: OpenedEngine, attempt = 0): Promise<"applied" | "failed"> {
    const command = parseCanonical(staged.command) as { requestId: string; baseTx: Tx; edits: unknown[] };
    let receipt: string;
    try {
      receipt = await target.host.apply(command);
    } catch (error) {
      const code = codeOf(error) ?? "DeliveryFailed";
      if (code === "Conflict" && attempt < maxConflictRetries) {
        const head = await target.host.head();
        const next = { ...staged, targetBase: head, command: canonical({ ...command, baseTx: head.tx }) };
        coordinator.stage(next);
        return applyStaged(next, target, attempt + 1);
      }
      // Keep deferred commands frozen and pending. Only terminal outcomes close the row.
      if (recordFailure(staged.linkId, staged.sourceRev, code)) coordinator.acknowledge(staged.requestId);
      return "failed";
    }
    try {
      const targetRev = revisionOf(receipt);
      coordinator.saveRegistry(record(coordinator.registry(), staged.linkId, staged.sourceRev, {
        kind: "applied", targetTx: targetRev.tx, targetRev, requestId: staged.requestId, ...mappingOf(staged.linkId),
      }));
      coordinator.acknowledge(staged.requestId);
      coordinator.clearFailure(staged.linkId);
      emit({ type: "delivery", linkId: staged.linkId, sourceRev: staged.sourceRev, targetRev });
      return "applied";
    } catch (error) {
      if (codeOf(error) === "RegressiveDelivery") {
        coordinator.acknowledge(staged.requestId);
        coordinator.clearFailure(staged.linkId);
        return "applied";
      }
      throw error;
    }
  }

  async function drainPending(): Promise<boolean> {
    let progressed = false;
    for (const staged of coordinator.pending()) {
      if (skip.has(staged.linkId)) continue;
      const retry = coordinator.registry().cursors.find(item => item.linkId === staged.linkId)?.retry;
      if (retry?.deadLetter && retry.sourceRev.tx === staged.sourceRev.tx) {
        coordinator.acknowledge(staged.requestId);
        continue;
      }
      if (await applyStaged(staged, engine(staged.targetDoc)) === "applied") progressed = true;
    }
    return progressed;
  }

  async function planSource(source: OpenedEngine): Promise<boolean> {
    const registry = coordinator.registry();
    const outgoing = link.linksFrom(registry, source.doc).filter(spec => spec.enabled && !skip.has(spec.id));
    if (outgoing.length === 0) return false;
    const sourceRev = await source.host.head();
    let uncovered = false;
    let minTx: bigint | undefined;
    for (const spec of outgoing) {
      const cursor = registry.cursors.find(item => item.linkId === spec.id);
      const covered = cursor?.observedThrough?.tx ?? cursor?.lastApplied?.sourceRev.tx;
      if (covered === undefined) {
        uncovered = true;
        minTx = 0n;
      } else {
        const n = BigInt(covered);
        if (minTx === undefined || n < minTx) minTx = n;
      }
    }
    const revisions: { tx: Tx; changes: Change[] }[] = [];
    let changes: Change[] = [];
    if (!uncovered && minTx !== undefined && minTx < BigInt(sourceRev.tx)) {
      try {
        const journal = await source.host.changesSince({ tx: String(minTx) });
        for (const entry of journal.changes) {
          if (BigInt(entry.tx) > BigInt(sourceRev.tx)) break;
          revisions.push({ tx: entry.tx, changes: source.projectChanges(entry.diff) });
        }
        changes = revisions.flatMap(entry => entry.changes);
        if (revisions.at(-1)?.tx !== sourceRev.tx || changes.length > 65_536) {
          uncovered = true;
          changes = [];
        }
      } catch (error) {
        if (codeOf(error) !== "ChangesUnavailable") throw error;
        uncovered = true;
        changes = [];
      }
    }
    const plan = link.plan({
      state: registry, sourceDoc: source.doc, sourceRev, changes, gap: uncovered,
    });
    let progressed = false;
    const delivered = new Set<string>();
    for (const delivery of plan.deliveries) {
      if (skip.has(delivery.link.id)) continue;
      delivered.add(delivery.link.id);
      const target = engine(delivery.link.target.doc);
      let value: Scalar;
      try {
        const raw = applyTransform(
          delivery.link.transform,
          link.validateScalar(await source.readScalar(delivery.link.source.element, sourceRev.tx)),
        );
        const hints = await target.targetHints?.(delivery.link.target.element) ?? {};
        value = coerceForExpectation(raw, hints);
      } catch (error) {
        const code = codeOf(error) ?? "DeliveryFailed";
        recordFailure(delivery.link.id, sourceRev, code);
        continue;
      }
      const head = await target.host.head();
      const pin = await source.host.pin(sourceRev.tx);
      // Pending commands drain first. A consumed planner ID belongs to a prior
      // installation of this link at the same source revision.
      const requestId = coordinator.staged(delivery.requestId)
        ? `relink_${crypto.randomUUID()}` : delivery.requestId;
      const command = {
        requestId,
        baseTx: head.tx,
        edits: target.writeEdits(delivery.link.target.element, value, source.doc, sourceRev),
        txMeta: { cause: "derived" as const, evidenceRefs: [pin.commitDigest] },
      };
      const staged: StagedDelivery = {
        requestId,
        action: delivery.action,
        linkId: delivery.link.id,
        sourceDoc: source.doc,
        sourceRev,
        targetDoc: delivery.link.target.doc,
        targetBase: head,
        command: canonical(command),
      };
      coordinator.stage(staged);
      if (await applyStaged(staged, target) === "applied") progressed = true;
    }
    if (!uncovered && revisions.length) {
      // Link accepts only consecutive observations, including empty cell projections.
      const pins = new Map<Tx, Revision>([[sourceRev.tx, sourceRev]]);
      const current = coordinator.registry();
      let observed = current;
      for (const spec of outgoing) {
        if (delivered.has(spec.id) || skip.has(spec.id)) continue;
        const cursor = observed.cursors.find(item => item.linkId === spec.id);
        const covered = cursor?.observedThrough?.tx ?? cursor?.lastApplied?.sourceRev.tx;
        if (!covered || cursor?.retry) continue;
        for (const entry of revisions) {
          if (BigInt(entry.tx) <= BigInt(covered)) continue;
          let revision = pins.get(entry.tx);
          if (!revision) {
            const pin = await source.host.pin(entry.tx);
            revision = { tx: pin.tx, engine: pin.engine, digest: pin.stateDigest };
            pins.set(entry.tx, revision);
          }
          observed = link.ackObserved({ state: observed, linkId: spec.id, sourceRev: revision, changes: entry.changes });
        }
      }
      if (observed !== current) coordinator.saveRegistry(observed);
    }
    return progressed;
  }

  function isolateCycle(error: unknown) {
    const path = cyclePath(error);
    if (path.length === 0) throw error;
    for (const id of path) {
      skip.add(id);
      const cursor = coordinator.registry().cursors.find(item => item.linkId === id);
      const sourceRev = cursor?.lastApplied?.sourceRev ?? cursor?.observedThrough ?? { tx: "0", digest: "0".repeat(64), engine: "mayotray.tray/1" };
      fail({
        linkId: id, sourceRev, reason: "CycleDetected", code: "CycleDetected", class: "terminal", deadLetter: false,
      });
    }
  }

  async function drain(): Promise<Settlement> {
    skip.clear();
    for (let pass = 0; pass < maxPasses; pass++) {
      const pending = await drainPending();
      try {
        link.validate(coordinator.registry(), await dependencies());
      } catch (error) {
        if (codeOf(error) !== "CycleDetected") throw error;
        isolateCycle(error);
      }
      let planned = false;
      for (const opened of engines.values()) {
        try {
          if (await planSource(opened)) planned = true;
        } catch (error) {
          if (codeOf(error) === "CycleDetected") {
            isolateCycle(error);
            continue;
          }
          if (codeOf(error) === "Forbidden") {
            fail({
              linkId: opened.doc, sourceRev: await opened.host.head(),
              reason: "Forbidden", code: "Forbidden", class: "authorization", deadLetter: false,
            });
            continue;
          }
          throw error;
        }
      }
      if (!pending && !planned) {
        await live.reconcile(true);
        return report();
      }
    }
    throw new TrayError("DeliveryLoop", { passes: maxPasses });
  }

  function specOf(source: Endpoint, target: Endpoint, options: { id?: string; transform?: string; enabled?: boolean } = {}): LinkSpec {
    const transform = options.transform ?? "";
    parseTransform(transform);
    return {
      id: options.id === undefined ? linkId(source, target) : linkId(source, target, options.id),
      source,
      target,
      enabled: options.enabled ?? true,
      mode: "push",
      transform,
    };
  }

  async function assertCompatible(spec: LinkSpec) {
    const target = engine(spec.target.doc);
    const hints = await target.targetHints?.(spec.target.element) ?? {};
    if (!compatibleTransform(transformKind(spec.transform), hints.expected)) {
      throw new TrayError("IncompatibleLink", {
        transform: spec.transform, expected: hints.expected, target: spec.target,
      });
    }
  }

  function assertUniqueTarget(specs: LinkSpec[], registry: LinkRegistry) {
    const enabled = [...registry.links.filter(item => item.enabled), ...specs.filter(item => item.enabled)];
    for (let i = 0; i < enabled.length; i++) {
      for (let j = i + 1; j < enabled.length; j++) {
        if (enabled[i]!.id !== enabled[j]!.id && sameEndpoint(enabled[i]!.target, enabled[j]!.target)) {
          throw new TrayError("DuplicateTarget", { target: enabled[i]!.target, links: [enabled[i]!.id, enabled[j]!.id] });
        }
      }
    }
  }

  async function addLinks(specs: LinkSpec[]): Promise<Settlement> {
    for (const spec of specs) await assertCompatible(spec);
    assertUniqueTarget(specs, coordinator.registry());
    const deps = await dependencies();
    try {
      coordinator.saveRegistry(link.add(coordinator.registry(), specs, deps));
    } catch (error) {
      if (codeOf(error) !== "CycleDetected") throw error;
      const path = cyclePath(error);
      if (specs.some(spec => path.includes(spec.id))) throw error;
      coordinator.saveRegistry(link.add(coordinator.registry(), specs, []));
      isolateCycle(error);
    }
    return drain();
  }

  function handleFor(opened: OpenedEngine): SheetHandle | SlotHandle {
    if (opened.kind === "sheet") {
      const sheet: SheetHandle = {
        kind: "sheet",
        doc: opened.doc,
        host: opened.host,
        cell: ref => opened.endpoint(ref),
        async set(ref: CellRef, input: string, requestId?: string) {
          return exclusive(async () => {
            const head = await opened.host.head();
            const addr = addrOf(ref);
            await opened.host.apply({
              requestId: requestId ?? `set_${opened.doc}_${a1(addr)}_${head.tx}`.replace(/[^A-Za-z0-9_-]+/g, "_").slice(0, 128),
              baseTx: head.tx,
              edits: [{ op: "set", ...addr, input }],
              txMeta: { cause: "event" },
            });
            return drain();
          });
        },
        read: ref => opened.readScalar(sheetCell(ref)),
      };
      return sheet;
    }
    const slot: SlotHandle = {
      kind: opened.kind,
      doc: opened.doc,
      host: opened.host,
      slot: key => opened.endpoint(key),
      read: key => opened.readScalar(slotElement(opened.kind, key)),
    };
    return slot;
  }

  for (const { kind, doc } of coordinator.documents()) mount(adapter(kind).open(doc, store));

  async function create(kind: EngineKind, doc: Doc, init: CreateInit = {}): Promise<SheetHandle | SlotHandle> {
    const existing = engines.get(doc);
    if (existing && existing.kind !== kind) {
      throw new TrayError("EngineMismatch", { doc, expected: existing.kind, actual: kind });
    }
    const opened = existing ?? adapter(kind).open(doc, store);
    const requestId = init.requestId ?? `create_${doc}`.replace(/[^A-Za-z0-9_-]+/g, "_").slice(0, 128);
    // A replayed create receipt is a success too. Never run setup against a later head.
    const prior = existing || await storage.head(doc);
    let created: Revision | undefined;
    try {
      created = revisionOf(await opened.host.create({ requestId }));
    } catch (error) {
      if (codeOf(error) !== "Conflict") throw error;
      await opened.host.head();
    }
    if (!prior && created && init.edits?.length) {
      await opened.host.apply({
        requestId: `${requestId.slice(0, 122)}-setup`,
        baseTx: created.tx,
        edits: init.edits,
        txMeta: { cause: "event" },
      });
    }
    if (!existing) {
      coordinator.registerDocument({ doc, kind });
      mount(opened);
    }
    return handleFor(opened);
  }

  const tray: Tray = {
    selections: live.api,
    storage,
    planner: link,
    documents: () => coordinator.documents(),
    registry: () => coordinator.registry(),
    host: doc => engine(doc).host,
    open(doc) {
      return handleFor(engine(doc));
    },
    create: ((kind: EngineKind, doc: Doc, init?: CreateInit) => exclusive(() => create(kind, doc, init))) as Tray["create"],
    link(source, target, options) {
      return exclusive(() => addLinks([specOf(source, target, options)]));
    },
    async unlink(id) {
      await exclusive(async () => {
        coordinator.saveRegistry(link.remove(coordinator.registry(), id));
        coordinator.clearFailure(id);
        coordinator.dropPending(id);
      });
    },
    install({ links: decls }) {
      return exclusive(async () => {
        const specs = decls.map(decl => specOf(
          resolveDecl(decl.source, kindOf),
          resolveDecl(decl.target, kindOf),
          {
            ...(decl.id === undefined ? {} : { id: decl.id }),
            ...(decl.transform === undefined ? {} : { transform: decl.transform }),
            ...(decl.enabled === undefined ? {} : { enabled: decl.enabled }),
          },
        ));
        return specs.length === 0 ? drain() : addLinks(specs);
      });
    },
    settle: () => exclusive(drain),
    status: () => exclusive(snapshot),
    subscribe(listener, options = {}) {
      listeners.add(listener);
      const ready = Promise.all([...feeds.values()].map(feed => feed.ready)).then(() => {});
      const subscription: TraySubscription = {
        ready,
        async poll() {
          await exclusive(drain);
          await Promise.all([...feeds.values()].map(feed => feed.poll()));
        },
        unsubscribe() {
          listeners.delete(listener);
          options.signal?.removeEventListener("abort", subscription.unsubscribe);
        },
      };
      options.signal?.addEventListener("abort", subscription.unsubscribe, { once: true });
      return subscription;
    },
  };

  return tray;
}
