import { createBrain } from "@mayotray/brain";
import {
  bindStore, canonical, MemoryStorage, type AuthorizationV2, type Ctx, type Doc, type Revision, type StorageAdapter,
} from "@mayotray/host";
import { createLink, LinkRefusal, type Endpoint, type LinkClient, type LinkRegistry, type LinkSpec } from "@mayotray/link";
import { createDocAdapter } from "./adapters/doc.js";
import { createSheetAdapter } from "./adapters/sheet.js";
import { createSlidesAdapter } from "./adapters/slides.js";
import { deliver } from "./delivery.js";
import { addrOf, checkEndpoint, linkId, resolveDecl, sanitizeId, sheetCell, slotElement } from "./endpoints.js";
import { TrayError } from "./error.js";
import { classifyFailure, codeOf, failureCode } from "./failures.js";
import { fencedStore } from "./host.js";
import { scheduler } from "./schedule.js";
import { createMemoryCoordinator, type PendingSetup, type TrayCoordinator } from "./store.js";
import { assertMapping, parseTransform } from "./transforms.js";
import type {
  AdapterStore, Authorization, CreateInit, DurableEngine, EngineAdapter, EngineHandle, EngineKind, LinkDecl,
  OpenedEngine, Settlement, SheetHandle, SlotHandle, TrayEvent, TraySubscription, TrayWasm,
} from "./types.js";

export const defaultTrayContext: Ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };

export type TrayOptions = {
  wasm: TrayWasm;
  storage?: StorageAdapter;
  coordinator?: TrayCoordinator;
  actor?: string;
  authorize?: (input: Authorization) => boolean | Promise<boolean>;
  authorizeV2?: (input: AuthorizationV2) => boolean | Promise<boolean>;
  sampleContext?: () => Ctx | Promise<Ctx>;
  adapters?: EngineAdapter[];
  requireBuild?: boolean;
  build?: string;
};

export interface Tray extends Disposable {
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
  close(): void;
}

export type { CreateInit, EngineHandle, SheetHandle, SlotHandle };

export async function openTray(options: TrayOptions): Promise<Tray> {
  const actor = options.actor ?? "local";
  const storage = options.storage ?? new MemoryStorage();
  const { authorize = (input: Authorization) => input.actor === actor, authorizeV2,
    sampleContext = () => defaultTrayContext } = bindStore(options);
  if ("authorizeV2" in options && authorizeV2 === undefined && options.authorize === undefined) {
    throw new TrayError("InvalidRequest", { field: "authorizeV2" });
  }
  const requireBuild = options.requireBuild ?? true;
  const build = options.build ?? "@mayotray/tray@0.3.0";
  const brain = createBrain({ wasm: options.wasm.brain });
  const link = createLink({ wasm: options.wasm.link });
  const coordinator = options.coordinator ?? createMemoryCoordinator();
  const fence = fencedStore(storage, () => coordinator.version());
  const store: AdapterStore = {
    storage: fence.adapter, actor, brain, requireBuild, build, authorize, sampleContext,
    ...(authorizeV2 !== undefined && { authorizeV2 }), authorizationContext: { origin: "tray" },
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
  let busy = Promise.resolve();
  let closed = false;

  function emit(event: TrayEvent) {
    for (const listener of listeners.values()) {
      void Promise.resolve().then(() => listener(structuredClone(event))).catch(() => undefined);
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
    if (closed) throw new TrayError("Closed");
    const opened = engines.get(doc);
    if (opened) return opened;
    const record = coordinator.documents().find(item => item.doc === doc);
    if (!record) throw new TrayError("UnknownDocument", { doc });
    return mount(open(record.kind, doc));
  }

  function exclusive<T>(run: () => Promise<T>): Promise<T> {
    const job = busy.then(() => {
      if (closed) throw new TrayError("Closed");
      return run();
    });
    busy = job.then(() => {}, () => {});
    return job;
  }

  async function status(): Promise<Settlement> {
    if (closed) throw new TrayError("Closed");
    const snapshot = coordinator.read();
    const docs = new Set(snapshot.registry.links.filter(item => item.enabled).flatMap(item => [item.source.doc, item.target.doc]));
    const members = [];
    const withheld = new Set<Doc>();
    for (const doc of docs) {
      try {
        const pin = await engine(doc).host.pin();
        members.push({ doc, tx: pin.tx, digest: pin.stateDigest });
      } catch (error) {
        if (codeOf(error) !== "Forbidden") throw error;
        withheld.add(doc);
      }
    }
    const cut = link.checkCut({ state: snapshot.registry, members });
    const pending = snapshot.pending.map(row => row.actor !== actor || withheld.has(row.sourceDoc) || withheld.has(row.targetDoc)
      ? { ...row, command: "" } : row);
    const initializing = snapshot.initializing.map(({ doc, kind }) => ({ doc, kind }));
    for (const { doc, kind } of deniedRetries.values()) {
      if (!snapshot.documents.some(d => d.doc === doc) && !initializing.some(d => d.doc === doc)) initializing.push({ doc, kind });
    }
    const settled = !pending.length && !snapshot.failures.length && !initializing.length &&
      cut.settled && cut.consistent && snapshot.version === coordinator.version();
    return { settled, initializing, pending, failed: snapshot.failures, cut };
  }

  async function drain(): Promise<Settlement> {
    await deliver({ coordinator, actor, link, storage, sampleContext, engine, emit, apply: fence.apply });
    const result = await status();
    if (result.settled) emit({ type: "settled", status: result });
    return result;
  }

  async function specOf(source: Endpoint, target: Endpoint, options: Pick<LinkDecl, "id" | "transform" | "enabled">): Promise<LinkSpec> {
    const transform = options.transform ?? "";
    parseTransform(transform);
    checkEndpoint(source, engine(source.doc).kind);
    checkEndpoint(target, engine(target.doc).kind);
    return { id: await linkId(source, target, options.id), source, target, enabled: options.enabled ?? true, mode: "push", transform };
  }

  async function addLinks(specs: LinkSpec[]): Promise<Settlement> {
    if (!storage.supportsCommitGuard) throw new TrayError("CommitGuardUnavailable");
    const { registry, version } = coordinator.read();
    if (registry.links.length + specs.length > 1024) throw new LinkRefusal("LimitExceeded");
    const all = [...registry.links, ...specs];
    const owners = new Map<string, string>();
    for (const { id, enabled, target } of all) {
      if (!enabled) continue;
      const key = canonical(target);
      const prior = owners.get(key);
      if (prior && prior !== id) throw new TrayError("DuplicateTarget", { target, links: [prior, id] });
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
    const next = link.add(registry, specs, graph.dependencies);
    coordinator.saveRegistry(next, version);
    return drain();
  }

  function handleFor(opened: OpenedEngine): SheetHandle | SlotHandle {
    const { host, doc } = opened;
    if (opened.kind === "sheet") {
      return {
        kind: "sheet", doc, host, cell: ref => opened.endpoint(ref),
        async set(ref, input, requestId) {
          const addr = addrOf(ref);
          return exclusive(async () => {
            const head = await host.head();
            const prior = requestId === undefined ? null : await storage.receipt(doc, requestId);
            const baseTx = prior && prior.tx !== "0" ? String(BigInt(prior.tx) - 1n) : head.tx;
            await host.apply({
              requestId: requestId ?? `set_${crypto.randomUUID()}`, baseTx,
              edits: [{ op: "set", ...addr, input }], txMeta: { cause: "event" },
            });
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
    const { registry, version, initializing } = coordinator.read();
    const intent = initializing.find(item => item.doc === doc);
    if (!intent || intent.kind !== kind) throw new TrayError("CoordinatorConflict");
    if (intent.actor !== actor) throw new TrayError("WorkerMismatch");
    const { requestId, setup } = intent;
    watch(opened);
    let created = false;
    try {
      if (listeners.size) await feeds.get(doc)?.ready;
      if (intent.existing) await opened.host.head();
      else await opened.host.create({ requestId });
      created = true;
      if (setup) {
        if (storage.supportsCommitGuard) await fence.apply(opened.host, setup, version, new Map());
        else await opened.host.apply(setup);
      }
    } catch (error) {
      feeds.get(doc)?.unsubscribe();
      feeds.delete(doc);
      const failure = classifyFailure(failureCode(error));
      if (mode !== "restore" && failure !== "transient") {
        const head = await storage.head(doc);
        if (!head || head.tx === "0") {
          coordinator.saveRegistry(registry, version, { cancelSetup: doc });
          if (created && mode === "named" && failure === "authorization") deniedRetries.set(doc, intent);
        }
      }
      throw error;
    }
    coordinator.saveRegistry(registry, version, { ready: { doc, kind } });
    return handleFor(mount(opened));
  }

  async function create(kind: EngineKind, doc: Doc, init: CreateInit = {}) {
    const snapshot = coordinator.read();
    const prior = snapshot.documents.find(item => item.doc === doc);
    const pending = snapshot.initializing.find(item => item.doc === doc);
    const existing = prior ?? pending;
    if (existing && existing.kind !== kind) throw new TrayError("EngineMismatch", { doc, expected: existing.kind, actual: kind });
    if (prior) return handleFor(engine(doc));
    if (pending && pending.actor !== actor) throw new TrayError("WorkerMismatch");
    const opened = open(kind, doc);
    const mode = init.requestId === undefined ? "create" : "named";
    const head = await storage.head(doc);
    if (pending && (head?.tx !== "0" || !init.edits)) {
      return initialize(opened, mode);
    }
    const denied = deniedRetries.get(doc);
    const edits = !pending && denied && denied.requestId === init.requestId && denied.kind === kind
      ? denied.setup?.edits : init.edits;
    if (head && (head.tx !== "0" || !edits?.length)) {
      await opened.host.head();
      coordinator.saveRegistry(snapshot.registry, snapshot.version, { ready: { doc, kind } });
      deniedRetries.delete(doc);
      return handleFor(mount(opened));
    }
    const requestId = init.requestId ?? await sanitizeId(`create_${doc}`);
    const intent: PendingSetup = { state: "pending_setup", doc, kind, actor, requestId };
    if (head) intent.existing = true;
    if (edits?.length) {
      intent.setup = {
        requestId: await sanitizeId(`setup_${canonical([doc, requestId])}`), baseTx: "0",
        edits, txMeta: { cause: "event" },
      };
    }
    coordinator.saveRegistry(snapshot.registry, snapshot.version, { ...(pending && { cancelSetup: doc }), initialize: intent });
    deniedRetries.delete(doc);
    return initialize(opened, mode);
  }

  try {
    const snapshot = coordinator.read();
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
      return exclusive(async () => addLinks([await specOf(copy.source, copy.target, copy.options)]));
    },
    unlink(id) {
      return exclusive(async () => {
        const { registry, version } = coordinator.read();
        coordinator.saveRegistry(link.remove(registry, id), version);
      });
    },
    install({ links }) {
      const copy = structuredClone(links);
      return exclusive(async () => {
        const kindOf = (doc: Doc) => engine(doc).kind;
        const specs = await Promise.all(copy.map(decl =>
          specOf(resolveDecl(decl.source, kindOf), resolveDecl(decl.target, kindOf), decl)));
        return specs.length ? addLinks(specs) : drain();
      });
    },
    settle: () => exclusive(drain),
    status,
    subscribe(listener, { signal } = {}) {
      if (closed) throw new TrayError("Closed");
      if (signal?.aborted) return { ready: Promise.resolve(), async poll() {}, unsubscribe() {} };
      const subscription: TraySubscription = {
        ready: Promise.all([...feeds.values()].map(feed => feed.ready)).then(() => {}),
        async poll() {
          if (!listeners.has(subscription)) return;
          await exclusive(drain);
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
