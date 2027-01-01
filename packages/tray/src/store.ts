import { canonical, type Doc } from "@mayotray/host";
import type { LinkRegistry } from "@mayotray/link";
import { TrayError } from "./error.js";
import { freeze } from "./handlers.js";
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
const encoder = new TextEncoder();
export const wireBytes = (value: unknown) => encoder.encode(canonical(value)).length;

function checkBudget(state: CoordinatorSnapshot) {
  if (wireBytes(state.overlay.findings) > findingBytes) throw new TrayError("LimitExceeded");
  let bytes = wireBytes({ ...state.overlay, findings: [] });
  for (const row of state.pending) {
    const size = wireBytes(row);
    const hops = (row.policyResult?.findings.length ?? 0) + 1;
    bytes += 2 * (size + 4096 * hops);
  }
  if (bytes > 24 * 1024 * 1024) throw new TrayError("LimitExceeded");
}

export function coordinatorStore(
  read: () => CoordinatorSnapshot,
  version: () => number,
  commit: (before: CoordinatorSnapshot, after: CoordinatorSnapshot) => void,
): TrayCoordinator {
  function update(before: CoordinatorSnapshot, expected: number, registry: LinkRegistry, change: Transition) {
    if (expected !== before.version || !Number.isSafeInteger(expected + 1)) throw new TrayError("CoordinatorConflict");
    const incarnations = new Map(registry.links.map(({ id }) => [id, before.incarnations.get(id) ?? crypto.randomUUID()]));
    const next: CoordinatorSnapshot = { ...before, version: expected + 1, registry, incarnations };
    const { initialize, ready, cancelSetup, stage, acknowledge, dropPending, failure, clearFailure, overlay } = change;
    next.overlay = pruneOverlay(overlayOf(overlay ?? before.overlay), new Set(incarnations.keys()));
    if (ready || cancelSetup !== undefined) {
      next.initializing = before.initializing.filter(d => d.doc !== (ready?.doc ?? cancelSetup));
      if (ready) next.documents = [...before.documents, ready];
    }
    if (initialize) {
      if (next.documents.some(d => d.doc === initialize.doc) || next.initializing.some(d => d.doc === initialize.doc)) {
        throw new TrayError("CoordinatorConflict");
      }
      next.initializing = [...next.initializing, initialize];
    }
    next.pending = before.pending.filter(row =>
      row.requestId !== acknowledge && row.requestId !== stage?.requestId && row.linkId !== dropPending &&
      incarnations.has(row.linkId));
    if (stage) next.pending.push(stage);
    next.failures = before.failures.filter(row =>
      row.linkId !== clearFailure && row.linkId !== failure?.linkId && incarnations.has(row.linkId));
    if (failure) next.failures.push(failure);
    checkBudget(next);
    commit(before, next);
  }

  return {
    protocol: "mayotray.tray.cas/2", read: () => freeze(read()), version,
    registry: () => read().registry,
    documents: () => read().documents,
    pending: () => freeze(read().pending),
    failures: () => read().failures,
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
  let state: CoordinatorSnapshot = {
    version: 0, registry: { schema: 1, links: [], cursors: [] }, incarnations: new Map(),
    documents: [], initializing: [], pending: [], failures: [], overlay: emptyOverlay(),
  };
  return coordinatorStore(() => structuredClone(state), () => state.version, (before, after) => {
    const next = structuredClone(after);
    if (state.version !== before.version) throw new TrayError("CoordinatorConflict");
    state = next;
  });
}
