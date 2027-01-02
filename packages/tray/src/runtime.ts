/// <reference lib="esnext.disposable" preserve="true" />

import { createBrain } from "@mayotray/brain";
import {
  bindStore, canonical, MemoryStorage, type OperationAuthorization, type CommitPin, type Ctx, type Doc, type Finding, type Revision,
  type StorageAdapter,
} from "@mayotray/host";
import { createLink, LinkRefusal, type Endpoint, type LinkClient, type LinkRegistry, type LinkSpec } from "@mayotray/link";
import { createDocAdapter } from "./adapters/doc.js";
import { createSheetAdapter } from "./adapters/sheet.js";
import { createSlidesAdapter } from "./adapters/slides.js";
import { causedBy, currentCause, independent, looping, rootCause, runCaused, takeBatch, type Cause } from "./causes.js";
import { deliver } from "./delivery.js";
import { addrOf, checkEndpoint, linkId, resolveDecl, sanitizeId, sheetCell, slotElement } from "./endpoints.js";
import { TrayError } from "./error.js";
import { wireBytes } from "./evidence.js";
import { classifyFailure, codeOf, failureCode } from "./failures.js";
import {
  copyFilter, diffFindings, dispatchHandlers, handlerError, immutable, type HandlerErrorSink,
  type HandlerEntry, type HandlerEvent, type HandlerFilter, type TrayHandler,
} from "./handlers.js";
import { fencedStore } from "./host.js";
import { bindingFor, documentPolicy, overlayOf, withDocumentPolicy } from "./overlay.js";
import { guardEdits, linkPolicy, mergePolicy, type DeliveryPolicy, type PolicyOptions } from "./policies.js";
import { scheduler } from "./schedule.js";
import { memorySelections, namedSelections, type NamedSelections, type SelectionLog, type SelectionRunner } from "./selections.js";
import { inspect } from "./status.js";
import { createMemoryCoordinator, findingBytes, type PendingSetup, type TrayCoordinator } from "./store.js";
import { assertMapping, parseTransform } from "./transforms.js";
import type {
  AdapterStore, Authorization, CreateInit, DurableEngine, EngineAdapter, EngineHandle, EngineKind, LinkDecl,
  OpenedEngine, PublicationProfile, SheetHandle, SlotHandle, TrayEvent, TrayStatus, TraySubscription, TrayWasm,
} from "./types.js";

export const defaultTrayContext: Ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };

export type TrayOptions = {
  wasm: TrayWasm;
  storage?: StorageAdapter;
  coordinator?: TrayCoordinator;
  actor?: string;
  authorize?: (input: Authorization) => boolean | Promise<boolean>;
  authorizeOperation?: (input: OperationAuthorization) => boolean | Promise<boolean>;
  sampleContext?: () => Ctx | Promise<Ctx>;
  adapters?: EngineAdapter[];
  requireBuild?: boolean;
  build?: string;
  policy?: DeliveryPolicy;
  onHandlerError?: HandlerErrorSink;
  selectionLog?: SelectionLog;
  runSelection?: SelectionRunner;
  guardSelectionInput?: (doc: Doc, pin: CommitPin) => boolean;
};

export type LinkOptions = Omit<LinkDecl, "source" | "target">;

export interface Tray extends Disposable {
  readonly storage: StorageAdapter;
  readonly planner: LinkClient;
  readonly selections: NamedSelections;
  create(kind: "sheet", doc: Doc, init?: CreateInit): Promise<SheetHandle>;
  create(kind: "slides" | "doc", doc: Doc, init?: CreateInit): Promise<SlotHandle>;
  create(kind: EngineKind, doc: Doc, init?: CreateInit): Promise<SheetHandle | SlotHandle>;
  open(doc: Doc): SheetHandle | SlotHandle;
  host(doc: Doc): DurableEngine;
  documents(): readonly { doc: Doc; kind: EngineKind }[];
  link(source: Endpoint, target: Endpoint, options?: LinkOptions): Promise<TrayStatus>;
  unlink(id: string): Promise<void>;
  install(spec: { links: readonly LinkDecl[] }): Promise<TrayStatus>;
  settle(): Promise<TrayStatus>;
  status(): Promise<TrayStatus>;
  canPublish(targetDoc?: Doc, profile?: PublicationProfile): Promise<boolean>;
  handle(filter: HandlerFilter, handler: TrayHandler): { unsubscribe(): void };
  subscribe(listener: (event: TrayEvent) => void | Promise<void>, options?: { signal?: AbortSignal }): TraySubscription;
  registry(): LinkRegistry;
  close(): void;
}

export type { CreateInit, EngineHandle, SheetHandle, SlotHandle };

export async function openTray(options: TrayOptions): Promise<Tray> {
  const actor = options.actor ?? "local";
  const storage = options.storage ?? new MemoryStorage();
  const { authorize = (input: Authorization) => input.actor === actor, authorizeOperation,
    sampleContext = () => defaultTrayContext } = bindStore(options);
  if ("authorizeOperation" in options && authorizeOperation === undefined && options.authorize === undefined) {
    throw new TrayError("InvalidRequest", { field: "authorizeOperation" });
  }
  const requireBuild = options.requireBuild ?? true;
  const build = options.build ?? "@mayotray/tray@0.3.0";
  const brain = createBrain({ wasm: options.wasm.brain });
  const link = createLink({ wasm: options.wasm.link });
  const coordinator = options.coordinator ?? createMemoryCoordinator();
  if (coordinator.protocol !== "mayotray.tray.cas/2" || coordinator.saveRegistry.length === 1) {
    throw new TrayError("UnsupportedCoordinator");
  }
  let previewed: Ctx | undefined;
  const fence = fencedStore(storage, () => coordinator.version());
  const store: AdapterStore = {
    storage: fence.adapter, actor, brain, requireBuild, build, authorize,
    sampleContext: () => previewed ?? sampleContext(),
    ...(authorizeOperation !== undefined && { authorizeOperation }), authorizationContext: { origin: "tray" },
  };
  const adapters = new Map<EngineKind, EngineAdapter>();
  for (const adapter of options.adapters ?? [
    ...(options.wasm.sheet ? [createSheetAdapter(options.wasm.sheet)] : []),
    ...(options.wasm.slides ? [createSlidesAdapter(options.wasm.slides)] : []),
    ...(options.wasm.doc ? [createDocAdapter(options.wasm.doc)] : []),
  ]) adapters.set(adapter.kind, adapter);
  const engines = new Map<Doc, OpenedEngine>();
  const deniedRetries = new Map<Doc, PendingSetup>();
  const feeds = new Map<Doc, ReturnType<DurableEngine["subscribe"]>>();
  const listeners = new Map<TraySubscription, (event: TrayEvent) => void | Promise<void>>();
  const handlers = new Set<HandlerEntry>();
  const batches: { cause: Cause; events: HandlerEvent[] }[] = [];
  const reviewed: Parameters<typeof deliver>[0]["reviewed"] = new Map();
  let pendingHandlerEvents: HandlerEvent[] = [];
  let dispatching = false;
  let mutationCause = independent;
  let busy = Promise.resolve();
  let closed = false;
  const live = namedSelections({
    store, engine, exclusive, checkOpen, emit,
    log: options.selectionLog ?? memorySelections(coordinator), run: options.runSelection,
    guard: options.guardSelectionInput ?? (storage instanceof MemoryStorage
      ? (doc, pin) => storage.headCommitDigest(doc) === pin.commitDigest : undefined),
  });

  function checkOpen() {
    if (closed) throw new TrayError("Closed");
  }

  function emit(event: TrayEvent, cause = mutationCause) {
    if (event.type === "failed") pendingHandlerEvents.push({ type: "deliveryFailed", failure: event.failure });
    for (const [subscription, listener] of [...listeners]) {
      const failed = (error: unknown) => handlerError(options.onHandlerError, error, event, cause);
      if (looping(cause, listener)) {
        void failed(new TrayError("HandlerLoop"));
        continue;
      }
      const notify = async () => {
        if (listeners.has(subscription)) return runCaused(causedBy(cause, listener), () => listener(immutable(event)));
      };
      void (event.type === "settled" ? notify() : Promise.resolve().then(notify)).catch(failed);
    }
  }

  function watch(opened: OpenedEngine) {
    if (feeds.has(opened.doc) || closed) return;
    const feed = opened.host.subscribe(opened.doc, {}, event => {
      if (event !== null && typeof event === "object" && "type" in event && event.type === "revision" && "revision" in event) {
        emit({ type: "revision", doc: opened.doc, revision: event.revision as Revision });
      }
    });
    feeds.set(opened.doc, feed);
  }

  function close() {
    closed = true;
    deniedRetries.clear();
    handlers.clear();
    batches.length = 0;
    for (const subscription of listeners.keys()) subscription.unsubscribe();
    for (const feed of feeds.values()) feed.unsubscribe();
    feeds.clear();
  }

  function open(kind: EngineKind, doc: Doc) {
    const adapter = adapters.get(kind);
    if (!adapter) throw new TrayError("UnknownEngine", { kind });
    return adapter.open(doc, store);
  }

  function mount(opened: OpenedEngine) {
    engines.set(opened.doc, opened);
    watch(opened);
    return opened;
  }

  function engine(doc: Doc): OpenedEngine {
    checkOpen();
    const opened = engines.get(doc);
    if (opened) return opened;
    const record = coordinator.documents().find(item => item.doc === doc);
    if (!record) throw new TrayError("UnknownDocument", { doc });
    return mount(open(record.kind, doc));
  }

  function exclusive<T>(run: () => Promise<T>): Promise<T> {
    const current = currentCause();
    const cause = current === independent ? rootCause() : current;
    const job = busy.then(async () => {
      checkOpen();
      mutationCause = cause;
      try {
        return await run();
      } finally {
        mutationCause = independent;
      }
    });
    busy = job.then(() => {}, () => {});
    return job;
  }

  async function snapshot(target?: Doc, profile?: PublicationProfile) {
    checkOpen();
    const status = await inspect(coordinator, link, engine, actor, target, profile);
    if (target !== undefined || !deniedRetries.size) return status;
    const extra = [...deniedRetries.values()]
      .filter(item => !status.initializing.some(row => row.doc === item.doc) &&
        !coordinator.documents().some(row => row.doc === item.doc))
      .map(({ doc, kind }) => ({ doc, kind }));
    if (!extra.length) return status;
    return { ...status, initializing: [...status.initializing, ...extra], settled: false, publishable: false };
  }

  async function selectionSnapshot() {
    const status = await snapshot();
    try {
      const pins = new Map(status.pins.map(pin => [pin.doc, pin]));
      const selection = await live.inspect(pins);
      const sourceStable = selection.epoch === "0" || (await Promise.all(status.pins.map(async pin => {
        if (storage.headCommitDigest) return await storage.headCommitDigest(pin.doc) === pin.commitDigest;
        const head = await storage.head(pin.doc);
        return head?.tx === pin.tx && head.digest === pin.stateDigest && head.engine === pin.engine;
      }))).every(Boolean);
      return { status, selection, sourceStable };
    } catch {
      return { status, selection: null, sourceStable: false };
    }
  }

  function completeStatus({ status, selection, sourceStable }: Awaited<ReturnType<typeof selectionSnapshot>>) {
    checkOpen();
    const current = coordinator.version() === status.version;
    const consistent = current && sourceStable && selection?.consistent === true && selection.epoch === live.epoch();
    const staleSelections = consistent ? selection.staleSelections : [];
    const withheldSelections = selection?.withheld ?? 0;
    const selectionCoverage = !consistent ? {
      kind: "incomplete" as const, reason: selection ? "SelectionChanged" : "SelectionUnavailable",
    } : withheldSelections ? { kind: "incomplete" as const, reason: "Withheld" } : { kind: "complete" as const };
    return {
      ...status, staleSelections, withheldSelections, selectionCoverage,
      publishable: current && status.publishable,
      settled: current && status.settled && consistent && !withheldSelections && !staleSelections.length,
    };
  }

  async function afterExclusive<T>(status: T): Promise<T> {
    if (dispatching) return status;
    dispatching = true;
    try {
      while (batches.length && !closed) {
        const { cause, events } = batches.shift()!;
        const settled = events.at(-1);
        if (settled?.type === "settled") emit(settled, cause);
        await dispatchHandlers(handlers, events, cause, attributed, options.onHandlerError);
      }
    } finally {
      dispatching = false;
    }
    return status;
  }

  function mutate<T>(run: () => Promise<T>): Promise<T> {
    return exclusive(run).then(afterExclusive);
  }

  /** The same tray, with every edit made through it attributed to `cause`. */
  function attributed(cause: Cause): Tray {
    const bind = <A extends unknown[], R>(call: (...args: A) => R) => (...args: A) => runCaused(cause, () => call(...args));
    const handle = <H extends SheetHandle | SlotHandle>(opened: H): H =>
      opened.kind === "sheet" ? { ...opened, set: bind(opened.set) } : opened;
    return {
      ...tray, settle: bind(tray.settle), link: bind(tray.link), unlink: bind(tray.unlink), install: bind(tray.install),
      selections: {
        define: bind(tray.selections.define), refresh: bind(tray.selections.refresh), read: tray.selections.read,
      },
      open: doc => handle(tray.open(doc)),
      create: (async (kind: EngineKind, doc: Doc, init?: CreateInit) =>
        handle(await bind(tray.create)(kind, doc, init))) as Tray["create"],
      subscribe(listener, options) {
        const subscription = tray.subscribe(listener, options);
        return { ...subscription, poll: bind(subscription.poll) };
      },
    };
  }

  /** Compares findings only where both audits saw them, so one incomplete document does not hide the others. */
  function findingChanges(status: TrayStatus, prior: readonly Finding[], links: readonly LinkSpec[]) {
    const complete = (doc?: Doc) => doc !== undefined && status.coverage[doc]?.kind === "complete";
    const comparable = (item: Finding) => {
      const spec = item.issuer === "mayotray.tray" ? links.find(link => link.id === item.detail) : undefined;
      return complete(item.origin.doc) && (!spec || complete(spec.source.doc)) &&
        (item.via ?? []).every(hop => complete(hop.sourcePin.doc) && complete(hop.targetPin.doc));
    };
    const current = (status.findings as readonly Finding[]).filter(comparable);
    const kept = [...prior.filter(item => !comparable(item)), ...current];
    return {
      changes: diffFindings(prior.filter(comparable), current),
      findings: wireBytes(kept) > findingBytes ? current : kept,
    };
  }

  async function report(): Promise<TrayStatus> {
    const status = completeStatus(await selectionSnapshot());
    const current = coordinator.read();
    const { changes, findings } = current.version === status.version
      ? findingChanges(status, current.overlay.findings, current.registry.links) : { changes: [], findings: [] };
    if (changes.length) {
      coordinator.saveRegistry(current.registry, current.version, { overlay: { ...current.overlay, findings } });
      status.version++;
    }
    const events: HandlerEvent[] = [...changes, ...pendingHandlerEvents];
    pendingHandlerEvents = [];
    if (status.settled) events.push({ type: "settled", status });
    if (events.length && (handlers.size || listeners.size)) {
      if (takeBatch(mutationCause)) batches.push({ cause: mutationCause, events: immutable(events) });
      else if (mutationCause.chain.at(-1) !== options.onHandlerError) {
        void handlerError(options.onHandlerError, new TrayError("HandlerLoop"), events[0]!, mutationCause);
      }
    }
    return immutable(status);
  }

  async function drain(): Promise<TrayStatus> {
    pendingHandlerEvents = [];
    await deliver({
      coordinator, actor, link, storage, sampleContext, engine, emit, apply: fence.apply, reviewed,
      onStale(linkId) { pendingHandlerEvents.push({ type: "valueStale", linkId }); },
    });
    await live.reconcileLocked(true, { onBehalfOf: actor }).catch(() => {});
    return report();
  }

  async function specOf(source: Endpoint, target: Endpoint, options: Pick<LinkDecl, "id" | "transform" | "enabled">): Promise<LinkSpec> {
    const transform = options.transform ?? "";
    parseTransform(transform);
    checkEndpoint(source, engine(source.doc).kind);
    checkEndpoint(target, engine(target.doc).kind);
    return { id: await linkId(source, target, options.id), source, target, enabled: options.enabled ?? true, mode: "push", transform };
  }

  async function addLinks(
    specs: LinkSpec[],
    extras: readonly PolicyOptions[],
  ): Promise<TrayStatus> {
    if (!storage.supportsCommitGuard) throw new TrayError("CommitGuardUnavailable");
    const { registry, version, overlay: prior } = coordinator.read();
    if (registry.links.length + specs.length > 1024) throw new LinkRefusal("LimitExceeded");
    const all = [...registry.links, ...specs];
    const owners = new Map<string, string>();
    for (const { id, enabled, target } of all) {
      if (!enabled) continue;
      const key = canonical(target);
      const priorOwner = owners.get(key);
      if (priorOwner && priorOwner !== id) throw new TrayError("DuplicateTarget", { target, links: [priorOwner, id] });
      owners.set(key, id);
    }
    const graph = await scheduler(all, engine)();
    async function hints(endpoint: Endpoint) {
      const opened = engine(endpoint.doc);
      const revision = graph.heads.get(endpoint.doc) ?? await opened.host.head();
      if (opened.kind === "sheet") {
        try {
          await opened.readScalar(endpoint.element, revision.tx);
        } catch (error) {
          if (codeOf(error) === "InvalidRequest") throw new TrayError("InvalidEndpoint", { endpoint });
          throw error;
        }
      }
      return await opened.targetHints?.(endpoint.element, revision.tx) ?? {};
    }
    for (const spec of specs) {
      const reason = graph.blocked.get(spec.id);
      if (reason === "CycleDetected") throw new LinkRefusal(reason, { linkId: spec.id });
      if (reason) throw new TrayError(reason, { linkId: spec.id });
      const sourceHints = await hints(spec.source);
      const targetHints = await hints(spec.target);
      if (targetHints.sourceDoc !== undefined && targetHints.sourceDoc !== spec.source.doc) {
        throw new TrayError("StaleRevision", { target: spec.target });
      }
      assertMapping(spec.transform, sourceHints, targetHints);
    }
    const overlay = overlayOf(prior);
    for (const [index, spec] of specs.entries()) {
      const policy = linkPolicy(link, documentPolicy(overlay, spec.target.doc), extras[index]!);
      overlay.bindings = { ...overlay.bindings, [spec.id]: bindingFor(spec, policy) };
    }
    const next = link.add(registry, specs, graph.dependencies);
    coordinator.saveRegistry(next, version, { overlay });
    return drain();
  }

  function handleFor(opened: OpenedEngine): SheetHandle | SlotHandle {
    const { host, doc } = opened;
    if (opened.kind === "sheet") {
      return {
        kind: "sheet", doc, host, cell: ref => opened.endpoint(ref),
        async set(ref, input, requestId) {
          const addr = addrOf(ref);
          return mutate(async () => {
            const head = await host.head();
            const prior = requestId === undefined ? null : await storage.receipt(doc, requestId);
            const baseTx = prior && prior.tx !== "0" ? String(BigInt(prior.tx) - 1n) : head.tx;
            const edits = [{ op: "set", ...addr, input }];
            const policy = documentPolicy(coordinator.read().overlay, opened.doc);
            if (policy.refuseOnError && !prior) {
              const ctx = structuredClone(await sampleContext());
              await guardEdits(opened, head, edits, ctx, policy.refuseOnError);
              previewed = ctx;
            }
            try {
              await host.apply({ requestId: requestId ?? `set_${crypto.randomUUID()}`, baseTx, edits, txMeta: { cause: "event" } });
            } finally {
              previewed = undefined;
            }
            return drain();
          });
        },
        read: ref => opened.readScalar(sheetCell(ref)),
      };
    }
    return {
      kind: opened.kind, doc, host, slot: key => opened.endpoint(key),
      read: key => opened.readScalar(slotElement(opened.kind, key)),
    };
  }

  async function initialize(opened: OpenedEngine, mode: "restore" | "create" | "named") {
    const { doc, kind } = opened;
    const { registry, version, initializing, overlay } = coordinator.read();
    const intent = initializing.find(item => item.doc === doc);
    if (!intent || intent.kind !== kind) throw new TrayError("CoordinatorConflict");
    if (intent.actor !== actor) throw new TrayError("WorkerMismatch");
    const { requestId, setup, policy } = intent;
    watch(opened);
    let created = false;
    async function superseded() {
      if (!setup) return false;
      const head = await storage.head(doc);
      return head !== null && head.tx !== setup.baseTx && !await storage.receipt(doc, setup.requestId);
    }
    try {
      if (listeners.size) await feeds.get(doc)?.ready;
      if (intent.existing) await opened.host.head();
      else await opened.host.create({ requestId });
      created = true;
      if (setup) {
        if (await superseded()) throw new TrayError("SetupSuperseded", { doc });
        if (storage.supportsCommitGuard) await fence.apply(opened.host, setup, version, new Map());
        else await opened.host.apply(setup);
      }
    } catch (error) {
      feeds.get(doc)?.unsubscribe();
      feeds.delete(doc);
      const code = failureCode(error);
      if (code === "SetupSuperseded" || (created && (code === "Conflict" || code === "BelowFloor") && await superseded())) {
        coordinator.saveRegistry(registry, version, { cancelSetup: doc });
        throw new TrayError("SetupSuperseded", { doc });
      }
      const failure = classifyFailure(code);
      if (mode !== "restore" && failure !== "transient") {
        const head = await storage.head(doc);
        if (!head || head.tx === "0") {
          coordinator.saveRegistry(registry, version, { cancelSetup: doc });
          if (created && mode === "named" && failure === "authorization") deniedRetries.set(doc, intent);
        }
      }
      throw error;
    }
    coordinator.saveRegistry(registry, version, {
      ready: { doc, kind }, ...(policy && { overlay: withDocumentPolicy(overlay, doc, policy) }),
    });
    return handleFor(mount(opened));
  }

  async function create(kind: EngineKind, doc: Doc, init: CreateInit = {}) {
    const snapshot = coordinator.read();
    const prior = snapshot.documents.find(item => item.doc === doc);
    const pending = snapshot.initializing.find(item => item.doc === doc);
    const existing = prior ?? pending;
    if (existing && existing.kind !== kind) throw new TrayError("EngineMismatch", { doc, expected: existing.kind, actual: kind });
    const overlay = overlayOf(snapshot.overlay);
    const denied = pending ? undefined : deniedRetries.get(doc);
    let policy = pending?.policy ?? denied?.policy;
    if (init.policy !== undefined) {
      if (kind !== "sheet" && init.policy.refuseOnError !== undefined) throw new TrayError("InvalidRequest");
      const stored = pending?.policy ?? documentPolicy(overlay, doc);
      policy = mergePolicy(overlay.defaults, init.policy);
      if (existing && canonical(policy) !== canonical(stored)) throw new TrayError("PolicyMismatch");
    }
    if (prior) return handleFor(engine(doc));
    if (pending && pending.actor !== actor) throw new TrayError("WorkerMismatch");
    const opened = open(kind, doc);
    const mode = init.requestId === undefined ? "create" : "named";
    const head = await storage.head(doc);
    if (pending && (head?.tx !== "0" || !init.edits)) {
      return initialize(opened, mode);
    }
    const edits = denied && denied.requestId === init.requestId && denied.kind === kind
      ? denied.setup?.edits : init.edits;
    if (head && (head.tx !== "0" || !edits?.length)) {
      await opened.host.head();
      coordinator.saveRegistry(snapshot.registry, snapshot.version, {
        ready: { doc, kind }, overlay: withDocumentPolicy(overlay, doc, policy),
      });
      deniedRetries.delete(doc);
      return handleFor(mount(opened));
    }
    const requestId = init.requestId ?? await sanitizeId(`create_${doc}`);
    const intent: PendingSetup = { state: "pending_setup", doc, kind, actor, requestId };
    if (head) intent.existing = true;
    if (policy) intent.policy = policy;
    if (edits?.length) {
      intent.setup = {
        requestId: await sanitizeId(`setup_${canonical([doc, requestId])}`), baseTx: "0",
        edits, txMeta: { cause: "event" },
      };
    }
    coordinator.saveRegistry(snapshot.registry, snapshot.version, {
      ...(pending && { cancelSetup: doc }), initialize: intent,
    });
    deniedRetries.delete(doc);
    return initialize(opened, mode);
  }

  try {
    const snapshot = coordinator.read();
    const overlay = overlayOf(snapshot.overlay);
    if (options.policy !== undefined) {
      const defaults = mergePolicy(options.policy);
      if (canonical(defaults) !== canonical(overlay.defaults)) {
        if (snapshot.version !== 0) throw new TrayError("PolicyMismatch");
        coordinator.saveRegistry(snapshot.registry, snapshot.version, { overlay: { ...overlay, defaults } });
      }
    }
    if (snapshot.pending.some(item => !item.policyResult || item.policyResult.schema !== 1)) {
      throw new TrayError("UnsupportedCoordinatorSchema");
    }
    if (snapshot.pending.some(row => row.actor !== undefined && row.actor !== actor)) throw new TrayError("WorkerMismatch");
    for (const { kind, doc } of snapshot.documents) mount(open(kind, doc));
    if (!snapshot.documents.length && snapshot.initializing.length && snapshot.initializing.every(item => item.actor !== actor)) {
      throw new TrayError("WorkerMismatch");
    }
    for (const intent of snapshot.initializing) {
      try {
        await initialize(open(intent.kind, intent.doc), "restore");
      } catch {
        continue;
      }
    }
  } catch (error) {
    close();
    throw error;
  }

  const tray: Tray = {
    storage, planner: link, close, [Symbol.dispose]: close,
    selections: live.api,
    documents: () => coordinator.documents(),
    registry: () => coordinator.registry(),
    host: doc => engine(doc).host,
    open: doc => handleFor(engine(doc)),
    create: ((kind: EngineKind, doc: Doc, init?: CreateInit) => {
      const copy = structuredClone(init);
      return exclusive(() => create(kind, doc, copy));
    }) as Tray["create"],
    link(source, target, options = {}) {
      const copy = structuredClone({ source, target, options });
      return mutate(async () => addLinks([await specOf(copy.source, copy.target, copy.options)], [copy.options]));
    },
    unlink(id) {
      return mutate(async () => {
        const { registry, version } = coordinator.read();
        coordinator.saveRegistry(link.remove(registry, id), version, { clearFailure: id, dropPending: id });
        await drain();
      });
    },
    install({ links }) {
      const copy = structuredClone(links);
      return mutate(async () => {
        const kindOf = (doc: Doc) => engine(doc).kind;
        const specs = await Promise.all(copy.map(decl =>
          specOf(resolveDecl(decl.source, kindOf), resolveDecl(decl.target, kindOf), decl)));
        return specs.length ? addLinks(specs, copy) : drain();
      });
    },
    handle(filter, handler) {
      if (closed) throw new TrayError("Closed");
      const entry = { filter: copyFilter(filter), handler };
      handlers.add(entry);
      return {
        unsubscribe() {
          handlers.delete(entry);
        },
      };
    },
    settle: () => mutate(drain),
    status: async () => immutable(completeStatus(await selectionSnapshot())),
    canPublish: async (doc, profile) => (await snapshot(doc, profile)).publishable,
    subscribe(listener, { signal } = {}) {
      if (closed) throw new TrayError("Closed");
      if (signal?.aborted) return { ready: Promise.resolve(), async poll() {}, unsubscribe() {} };
      const subscription: TraySubscription = {
        ready: Promise.all([...feeds.values()].map(feed => feed.ready)).then(() => {}),
        async poll() {
          if (!listeners.has(subscription)) return;
          await mutate(drain);
          await Promise.all([...feeds.values()].map(feed => feed.poll()));
        },
        unsubscribe() {
          listeners.delete(subscription);
          signal?.removeEventListener("abort", subscription.unsubscribe);
        },
      };
      listeners.set(subscription, listener);
      signal?.addEventListener("abort", subscription.unsubscribe, { once: true });
      return subscription;
    },
  };

  return tray;
}
