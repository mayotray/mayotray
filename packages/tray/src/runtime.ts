import { createBrain } from "@mayotray/brain";
import { canonical, HostError, MemoryStorage, parseCanonical } from "@mayotray/host";
import type { Ctx, Doc, Revision, StorageAdapter, Tx } from "@mayotray/host";
import { createLink } from "@mayotray/link";
import type { Change, CutCheck, Dependency, Endpoint, LinkClient, LinkRegistry, LinkSpec, Scalar } from "@mayotray/link";
import { createDocAdapter } from "./adapters/doc.js";
import { createSheetAdapter } from "./adapters/sheet.js";
import { createSlidesAdapter } from "./adapters/slides.js";
import { a1, addrOf, linkId, resolveDecl, sheetCell, slotElement } from "./endpoints.js";
import { TrayError } from "./error.js";
import { createMemoryCoordinator, type TrayCoordinator } from "./store.js";
import { applyTransform } from "./transforms.js";
import type {
  Authorization, CellRef, CreateInit, DurableEngine, EngineAdapter, EngineHandle, EngineKind, LinkDecl,
  DeliveryFailure, OpenedEngine, Settlement, SheetHandle, SlotHandle, StagedDelivery, TrayEvent, TraySubscription, TrayWasm,
} from "./types.js";

export const defaultTrayContext: Ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const maxPasses = 32;
const terminal = new Set([
  "ErrorValueBlocked", "TypeMismatch", "UnboundSlot", "StaleRevision", "InvalidScalar", "InvalidTransform", "InvalidEndpoint",
]);

export type TrayOptions = {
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
  readonly storage: StorageAdapter;
  readonly planner: LinkClient;
  create(kind: EngineKind, doc: Doc, init?: CreateInit): Promise<SheetHandle | SlotHandle>;
  open(doc: Doc): EngineHandle;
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

function codeOf(error: unknown): string | undefined {
  if (error !== null && typeof error === "object" && "code" in error && typeof error.code === "string") return error.code;
}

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

  const store = {
    storage, actor, brain, requireBuild, build, authorize, sampleContext,
  };

  function emit(event: TrayEvent) {
    for (const listener of listeners) void Promise.resolve(listener(event));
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

  function mount(kind: EngineKind, doc: Doc): OpenedEngine {
    const existing = engines.get(doc);
    if (existing) {
      if (existing.kind !== kind) throw new TrayError("EngineMismatch", { doc, expected: existing.kind, actual: kind });
      return existing;
    }
    coordinator.registerDocument({ doc, kind });
    const opened = adapter(kind).open(doc, store);
    engines.set(doc, opened);
    watch(opened);
    return opened;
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
    return {
      settled: pending.length === 0 && cut.settled,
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

  async function applyStaged(staged: StagedDelivery, target: OpenedEngine): Promise<"applied" | "conflict" | "terminal"> {
    const command = parseCanonical(staged.command) as { requestId: string; baseTx: Tx; edits: unknown[] };
    try {
      const receipt = await target.host.apply(command);
      const targetRev = revisionOf(receipt);
      const mappingVersion = coordinator.registry().links.find(item => item.id === staged.linkId)?.transform;
      coordinator.saveRegistry(link.recordDelivery({
        state: coordinator.registry(),
        linkId: staged.linkId,
        sourceRev: staged.sourceRev,
        outcome: {
          kind: "applied",
          targetTx: targetRev.tx,
          targetRev,
          requestId: staged.requestId,
          ...(mappingVersion ? { mappingVersion } : {}),
        },
      }));
      coordinator.acknowledge(staged.requestId);
      coordinator.clearFailure(staged.linkId);
      emit({ type: "delivery", linkId: staged.linkId, sourceRev: staged.sourceRev, targetRev });
      return "applied";
    } catch (error) {
      const code = codeOf(error) ?? "DeliveryFailed";
      if (code === "Conflict") {
        const head = await target.host.head();
        const next = { ...command, baseTx: head.tx };
        coordinator.stage({ ...staged, targetBase: head, command: canonical(next) });
        fail({ linkId: staged.linkId, sourceRev: staged.sourceRev, reason: "target head moved", code, deadLetter: false });
        return "conflict";
      }
      if (terminal.has(code) || error instanceof TrayError && terminal.has(error.code)) {
        coordinator.saveRegistry(link.recordDelivery({
          state: coordinator.registry(),
          linkId: staged.linkId,
          sourceRev: staged.sourceRev,
          outcome: { kind: "deadLetter", reason: code },
        }));
        coordinator.acknowledge(staged.requestId);
        fail({ linkId: staged.linkId, sourceRev: staged.sourceRev, reason: code, code, deadLetter: true });
        return "terminal";
      }
      if (code === "Forbidden") throw error instanceof HostError ? error : new TrayError("Forbidden", { doc: target.doc });
      fail({ linkId: staged.linkId, sourceRev: staged.sourceRev, reason: code, code, deadLetter: false });
      throw error;
    }
  }

  async function drainPending(): Promise<boolean> {
    let progressed = false;
    for (const staged of coordinator.pending()) {
      const target = engine(staged.targetDoc);
      const result = await applyStaged(staged, target);
      if (result === "applied") progressed = true;
      if (result === "conflict") {
        const retry = coordinator.staged(staged.requestId);
        if (retry) {
          const again = await applyStaged(retry, target);
          if (again === "applied") progressed = true;
        }
      }
    }
    return progressed;
  }

  async function planSource(source: OpenedEngine): Promise<boolean> {
    const registry = coordinator.registry();
    const outgoing = link.linksFrom(registry, source.doc).filter(spec => spec.enabled);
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
    let changes: Change[] = [];
    if (!uncovered && minTx !== undefined && minTx < BigInt(sourceRev.tx)) {
      const journal = await source.host.changesSince({ tx: String(minTx) });
      changes = journal.changes.flatMap(entry => source.projectChanges(entry.diff));
    }
    const plan = link.plan({
      state: registry, sourceDoc: source.doc, sourceRev, changes, gap: uncovered,
    });
    let progressed = false;
    const delivered = new Set<string>();
    for (const delivery of plan.deliveries) {
      delivered.add(delivery.link.id);
      const target = engine(delivery.link.target.doc);
      let value: Scalar;
      try {
        value = applyTransform(
          delivery.link.transform,
          link.validateScalar(await source.readScalar(delivery.link.source.element, sourceRev.tx)),
        );
      } catch (error) {
        const code = codeOf(error) ?? "DeliveryFailed";
        coordinator.saveRegistry(link.recordDelivery({
          state: coordinator.registry(),
          linkId: delivery.link.id,
          sourceRev,
          outcome: { kind: "deadLetter", reason: code },
        }));
        fail({ linkId: delivery.link.id, sourceRev, reason: code, code, deadLetter: true });
        progressed = true;
        continue;
      }
      const head = await target.host.head();
      const pin = await source.host.pin(sourceRev.tx);
      const command = {
        requestId: delivery.requestId,
        baseTx: head.tx,
        edits: target.writeEdits(delivery.link.target.element, value, source.doc, sourceRev),
        txMeta: { cause: "derived" as const, evidenceRefs: [pin.commitDigest] },
      };
      const staged: StagedDelivery = {
        requestId: delivery.requestId,
        action: delivery.action,
        linkId: delivery.link.id,
        sourceDoc: source.doc,
        sourceRev,
        targetDoc: delivery.link.target.doc,
        targetBase: head,
        command: canonical(command),
      };
      coordinator.stage(staged);
      const result = await applyStaged(staged, target);
      if (result === "applied") progressed = true;
      if (result === "conflict") {
        const retry = coordinator.staged(delivery.requestId);
        if (retry && await applyStaged(retry, target) === "applied") progressed = true;
      }
      if (result === "terminal") progressed = true;
    }
    if (!uncovered && changes.length > 0) {
      let observed = coordinator.registry();
      for (const spec of outgoing) {
        if (delivered.has(spec.id)) continue;
        if (coordinator.pending().some(item => item.linkId === spec.id)) continue;
        const cursor = observed.cursors.find(item => item.linkId === spec.id);
        const covered = cursor?.observedThrough?.tx ?? cursor?.lastApplied?.sourceRev.tx;
        if (covered !== undefined && BigInt(covered) >= BigInt(sourceRev.tx)) continue;
        try {
          observed = link.ackObserved({ state: observed, linkId: spec.id, sourceRev, changes });
        } catch (error) {
          if (codeOf(error) === "InvalidRequest" || codeOf(error) === "RegressiveDelivery") continue;
          throw error;
        }
      }
      coordinator.saveRegistry(observed);
    }
    return progressed;
  }

  async function drain(): Promise<Settlement> {
    for (let pass = 0; pass < maxPasses; pass++) {
      const pending = await drainPending();
      link.validate(coordinator.registry(), await dependencies());
      let planned = false;
      for (const opened of engines.values()) {
        if (await planSource(opened)) planned = true;
      }
      if (!pending && !planned) return report();
    }
    throw new TrayError("DeliveryLoop", { passes: maxPasses });
  }

  function specOf(source: Endpoint, target: Endpoint, options: { id?: string; transform?: string; enabled?: boolean } = {}): LinkSpec {
    return {
      id: options.id === undefined ? linkId(source, target) : linkId(source, target, options.id),
      source,
      target,
      enabled: options.enabled ?? true,
      mode: "push",
      transform: options.transform ?? "",
    };
  }

  async function addLinks(specs: LinkSpec[]): Promise<Settlement> {
    coordinator.saveRegistry(link.add(coordinator.registry(), specs, await dependencies()));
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

  for (const record of coordinator.documents()) mount(record.kind, record.doc);

  const tray: Tray = {
    storage,
    planner: link,
    documents: () => coordinator.documents(),
    registry: () => coordinator.registry(),
    host: doc => engine(doc).host,
    open(doc) {
      return handleFor(engine(doc));
    },
    async create(kind: EngineKind, doc: Doc, init: CreateInit = {}) {
      const opened = mount(kind, doc);
      const requestId = init.requestId ?? `create_${doc}`.replace(/[^A-Za-z0-9_-]+/g, "_").slice(0, 128);
      try {
        await opened.host.create({ requestId });
      } catch (error) {
        if (codeOf(error) !== "Conflict") throw error;
      }
      if (init.edits && init.edits.length > 0) {
        const head = await opened.host.head();
        await opened.host.apply({
          requestId: `${requestId}-setup`.slice(0, 128),
          baseTx: head.tx,
          edits: init.edits,
          txMeta: { cause: "event" },
        });
      }
      return handleFor(opened);
    },
    link(source, target, options) {
      return exclusive(() => addLinks([specOf(source, target, options)]));
    },
    async unlink(id) {
      await exclusive(async () => {
        coordinator.saveRegistry(link.remove(coordinator.registry(), id));
        coordinator.clearFailure(id);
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
