import type { Doc } from "@mayotray/host";
import type { LinkRegistry } from "@mayotray/link";
import { TrayError } from "./error.js";
import { own, same, wireBytes } from "./evidence.js";
import { freeze, immutable } from "./handlers.js";
import { emptyOverlay, overlayOf, pruneOverlay, type TrayOverlay } from "./overlay.js";
import type { DeliveryPolicy } from "./policies.js";
import type { DeliveryFailure, EngineKind, Frozen, HostApply, StagedDelivery } from "./types.js";

export type DocumentRecord = { doc: Doc; kind: EngineKind };
export type PendingSetup = DocumentRecord & {
  state: "pending_setup";
  actor: string;
  requestId: string;
  existing?: true;
  setup?: HostApply;
  policy?: DeliveryPolicy;
};

export type CoordinatorSnapshot = {
  version: number;
  registry: LinkRegistry;
  incarnations: Map<string, string>;
  documents: DocumentRecord[];
  initializing: PendingSetup[];
  pending: StagedDelivery[];
  failures: DeliveryFailure[];
  overlay: TrayOverlay;
};

export type Transition = {
  initialize?: PendingSetup;
  ready?: DocumentRecord;
  cancelSetup?: Doc;
  stage?: StagedDelivery;
  acknowledge?: string;
  dropPending?: string;
  failure?: DeliveryFailure;
  clearFailure?: string;
  overlay?: TrayOverlay;
};

export interface TrayCoordinator {
  readonly protocol: "mayotray.tray.cas/2";
  read(): CoordinatorSnapshot;
  version(): number;
  registry(): LinkRegistry;
  documents(): DocumentRecord[];
  saveRegistry(state: LinkRegistry, version: number, transition: Transition): void;
  stage(delivery: StagedDelivery, version?: number): void;
  pending(): Frozen<StagedDelivery[]>;
  dropPending(linkId: string): void;
  failures(): DeliveryFailure[];
}

export function kindsMatch(kind: string): kind is EngineKind {
  return kind === "sheet" || kind === "slides" || kind === "doc";
}

export const findingBytes = 8 * 1024 * 1024;

function checkBudget(state: CoordinatorSnapshot) {
  const baseline = wireBytes(state.overlay.findings);
  if (baseline > findingBytes) throw new TrayError("LimitExceeded");
  let bytes = wireBytes(state.overlay) - baseline + 2;
  for (const row of state.pending) {
    const size = wireBytes(row);
    const hops = (row.policyResult?.findings.length ?? 0) + 1;
    bytes += 2 * (size + 4096 * hops);
  }
  if (bytes > 24 * 1024 * 1024) throw new TrayError("LimitExceeded");
}

/** Takes ownership of `next`, keeping each row of `prior` that has not changed so that stores can compare rows by identity. */
function retainRows<T>(prior: T[], next: T[], key: (row: T) => string): T[] {
  if (prior === next) return prior;
  const known = new Map(prior.map(row => [key(row), row]));
  const rows = next.map(row => {
    const stored = known.get(key(row));
    return stored !== undefined && same(stored, row) ? stored : own(row);
  });
  return same(prior, rows) ? prior : own(rows);
}

function retainFields<T extends object>(prior: T, next: T): T {
  if (prior === next) return prior;
  const stored = new Map<string, unknown>(Object.entries(prior));
  const fields = Object.fromEntries(Object.entries(next).map(([key, value]) =>
    [key, stored.has(key) && same(stored.get(key), value) ? stored.get(key) : own(value)])) as T;
  return same(prior, fields) ? prior : own(fields);
}

function retainRegistry(prior: LinkRegistry, next: LinkRegistry): LinkRegistry {
  return retainFields(prior, {
    ...next, links: retainRows(prior.links, next.links, row => row.id),
    cursors: retainRows(prior.cursors, next.cursors, row => row.linkId),
  });
}

function retainOverlay(prior: TrayOverlay, next: TrayOverlay): TrayOverlay {
  return retainFields(prior, {
    ...next, documents: retainFields(prior.documents, next.documents), bindings: retainFields(prior.bindings, next.bindings),
    decisions: retainFields(prior.decisions, next.decisions),
  });
}

/** `read` returns a frozen snapshot. `commit` stores `after`, whose unchanged rows are the same objects as in `before`. */
export function coordinatorStore(
  read: () => CoordinatorSnapshot,
  version: () => number,
  commit: (before: CoordinatorSnapshot, after: CoordinatorSnapshot) => void,
): TrayCoordinator {
  function update(before: CoordinatorSnapshot, expected: number, state: LinkRegistry, change: Transition) {
    if (expected !== before.version || !Number.isSafeInteger(expected + 1)) throw new TrayError("CoordinatorConflict");
    const registry = retainRegistry(before.registry, state);
    const incarnations = registry.links === before.registry.links ? before.incarnations
      : new Map(registry.links.map(({ id }) => [id, before.incarnations.get(id) ?? crypto.randomUUID()]));
    const next: CoordinatorSnapshot = { ...before, version: expected + 1, registry, incarnations };
    const { initialize, ready, cancelSetup, stage, acknowledge, dropPending, failure, clearFailure, overlay } = change;
    if (overlay || registry.links !== before.registry.links) {
      next.overlay = retainOverlay(before.overlay, pruneOverlay(overlayOf(overlay ?? before.overlay), new Set(incarnations.keys())));
    }
    if (ready || cancelSetup !== undefined) {
      next.initializing = before.initializing.filter(d => d.doc !== (ready?.doc ?? cancelSetup));
      if (ready) next.documents = [...before.documents, immutable(ready)];
    }
    if (initialize) {
      if (next.documents.some(d => d.doc === initialize.doc) || next.initializing.some(d => d.doc === initialize.doc)) {
        throw new TrayError("CoordinatorConflict");
      }
      next.initializing = [...next.initializing, immutable(initialize)];
    }
    next.pending = before.pending.filter(row =>
      row.requestId !== acknowledge && row.requestId !== stage?.requestId && row.linkId !== dropPending &&
      incarnations.has(row.linkId));
    if (stage) next.pending.push(own(stage));
    next.failures = before.failures.filter(row =>
      row.linkId !== clearFailure && row.linkId !== failure?.linkId && incarnations.has(row.linkId));
    if (failure) next.failures.push(own(failure));
    checkBudget(next);
    commit(before, freeze(next));
  }

  return {
    protocol: "mayotray.tray.cas/2", version,
    read() {
      const state = read();
      return Object.freeze({ ...state, incarnations: new Map(state.incarnations) });
    },
    registry: () => structuredClone(read().registry),
    documents: () => structuredClone(read().documents),
    pending: () => read().pending,
    failures: () => structuredClone(read().failures),
    saveRegistry: (state, expected, change) => update(read(), expected, state, change),
    stage(delivery, expected) {
      const before = read();
      update(before, expected ?? before.version, before.registry, { stage: delivery });
    },
    dropPending(linkId) {
      const before = read();
      update(before, before.version, before.registry, { dropPending: linkId });
    },
  };
}

export function createMemoryCoordinator(): TrayCoordinator {
  let state: CoordinatorSnapshot = freeze({
    version: 0, registry: own({ schema: 1, links: [], cursors: [] }), incarnations: new Map(),
    documents: [], initializing: [], pending: [], failures: [], overlay: own(emptyOverlay()),
  });
  return coordinatorStore(() => state, () => state.version, (before, after) => {
    if (state.version !== before.version) throw new TrayError("CoordinatorConflict");
    state = after;
  });
}
