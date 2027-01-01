import type {
  AuthorizationContext, OperationAuthorization, BrainPort, CommitPin, Coverage, Ctx, Doc, Finding, FindingsReport, Health,
  Revision, StorageAdapter, Tx, TxMeta,
} from "@mayotray/host";
import type { Change, CutCheck, ElementRef, Endpoint, LinkRegistry, LinkSpec, Scalar } from "@mayotray/link";
import type { FailureClass } from "./failures.js";
import type { PolicyResult } from "./overlay.js";
import type { DeliveryPolicy, PolicyOptions } from "./policies.js";
import type { SelectionChange, SelectionKey } from "./selections.js";
import type { SlotExpectation, TargetHints } from "./values.js";

export type WasmSource = WebAssembly.Module | BufferSource;
export type EngineKind = "sheet" | "slides" | "doc";

export type CellRef = string | { sheetId?: number; row: number; col: number };
export type EndpointDecl =
  | { doc: Doc; cell: CellRef; slot?: never }
  | { doc: Doc; slot: string; cell?: never };
export type LinkDecl = PolicyOptions & {
  id?: string;
  source: EndpointDecl;
  target: EndpointDecl;
  transform?: string;
  enabled?: boolean;
};

export type TrayWasm = {
  link: WasmSource;
  brain: WasmSource;
  sheet?: WasmSource;
  slides?: WasmSource;
  doc?: WasmSource;
};

export type Authorization = { doc: Doc; actor: string; action: string };
export type HostApply = {
  requestId: string;
  baseTx: Tx;
  edits: readonly unknown[];
  ctx?: Ctx;
  txMeta?: Partial<TxMeta>;
};

export type DurableEngine = {
  create(input: { requestId: string }): Promise<string>;
  apply(input: HostApply, attribution?: AuthorizationContext): Promise<string>;
  head(): Promise<Revision>;
  pin(at?: Tx): Promise<CommitPin>;
  read(input?: { at?: Tx }): Promise<{ revision: Revision; state: unknown }>;
  changesSince(input: { tx: Tx }): Promise<{ tx: Tx; changes: readonly { tx: Tx; diff: unknown }[] }>;
  subscribe: (doc: Doc, options: { sinceRevision?: Revision | null; signal?: AbortSignal },
    listener: (event: unknown) => void | Promise<void>) => {
    ready: Promise<void>;
    poll(): Promise<void>;
    unsubscribe(): void;
  };
};

export type OpenedEngine = {
  kind: EngineKind;
  doc: Doc;
  host: DurableEngine;
  endpoint(ref: CellRef | string): Endpoint;
  projectChanges(diff: unknown): Change[] | undefined;
  dependencies(at: Tx, links: readonly LinkSpec[]): Promise<DependencyProjection | import("@mayotray/link").Dependency[]>;
  readScalar(element: ElementRef, at?: Tx): Promise<Scalar>;
  writeEdits(element: ElementRef, value: Scalar, sourceDoc: Doc, sourceRev: Revision, rebind?: boolean): unknown[];
  targetHints?(element: ElementRef, at?: Tx): Promise<TargetHints>;
  audit?(at: Tx): Promise<FindingsReport>;
  previewEdits?(head: Revision, edits: readonly unknown[], ctx: Ctx): Promise<{
    base: FindingsReport; candidate: FindingsReport; standing?: readonly string[];
  }>;
};

export type DependencyProjection = {
  dependencies: import("@mayotray/link").Dependency[];
  uncertain: string[];
  incomplete: boolean;
};

export type EngineAdapter = {
  kind: EngineKind;
  open(doc: Doc, store: AdapterStore): OpenedEngine;
};

export type AdapterStore = {
  storage: StorageAdapter;
  actor: string;
  brain: BrainPort;
  authorize(input: Authorization): boolean | Promise<boolean>;
  authorizeOperation?: (input: OperationAuthorization) => boolean | Promise<boolean>;
  authorizationContext?: AuthorizationContext;
  sampleContext(): Ctx | Promise<Ctx>;
  requireBuild: boolean;
  build: string;
};

export type StagedDelivery = {
  actor?: string;
  incarnation?: string;
  requestId: string;
  action: "deliver" | "fullResync";
  linkId: string;
  sourceDoc: Doc;
  sourceRev: Revision;
  targetDoc: Doc;
  targetBase: Revision;
  command: string;
  policyResult?: PolicyResult;
};

export type DeliveryFailure = {
  linkId: string;
  sourceRev?: Revision;
  reason: string;
  code: string;
  class: FailureClass;
  deadLetter: boolean;
  attempts?: number;
};

export type Frozen<T> = T extends object ? { readonly [P in keyof T]: Frozen<T[P]> } : T;
export type PublicationProfile = "allowWarnings" | "strict";
export type Settlement = Frozen<{
  settled: boolean;
  initializing: readonly { doc: Doc; kind: EngineKind }[];
  pending: readonly StagedDelivery[];
  failed: readonly DeliveryFailure[];
  cut: CutCheck;
}>;

export type TrayStatus = Settlement & Frozen<{
  version: number;
  pins: CommitPin[];
  coverage: Record<Doc, Coverage>;
  health: Health;
  publishable: boolean;
  findings: readonly Finding[];
  stale: readonly string[];
  staleSelections: readonly SelectionKey[];
  selectionCoverage: Coverage;
  withheldSelections: number;
}>;

export type TrayEvent =
  | { type: "delivery"; linkId: string; sourceRev: Revision; targetRev: Revision }
  | { type: "failed"; failure: DeliveryFailure }
  | { type: "settled"; status: TrayStatus }
  | { type: "revision"; doc: Doc; revision: Revision }
  | ({ type: "selection" } & SelectionChange);

export type TraySubscription = {
  ready: Promise<void>;
  poll(): Promise<void>;
  unsubscribe(): void;
};

export type CreateInit = { requestId?: string; edits?: readonly unknown[]; policy?: DeliveryPolicy };

export type EngineHandle = {
  kind: EngineKind;
  doc: Doc;
  host: DurableEngine;
};

export type SheetHandle = EngineHandle & {
  kind: "sheet";
  cell(ref: CellRef): Endpoint;
  set(ref: CellRef, input: string, requestId?: string): Promise<TrayStatus>;
  read(ref: CellRef): Promise<Scalar>;
};

export type SlotHandle = EngineHandle & {
  kind: "slides" | "doc";
  slot(key: string): Endpoint;
  read(key: string): Promise<Scalar>;
};

export function isSheetHandle(handle: EngineHandle): handle is SheetHandle {
  return handle.kind === "sheet";
}

export function isSlotHandle(handle: EngineHandle): handle is SlotHandle {
  return handle.kind === "slides" || handle.kind === "doc";
}

export type { Change, CutCheck, ElementRef, Endpoint, LinkRegistry, LinkSpec, Scalar, SlotExpectation, TargetHints };
export type { DeliveryPolicy, ValueExpectation } from "./policies.js";
