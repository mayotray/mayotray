import { canonical, createRecordHost, EngineError, HostError, loadEngine } from "@mayotray/host";
import type { Doc, LocalFinding, RecordHostOptions, Revision, Tx } from "@mayotray/host";
import { cutCheck, cutReasons, event, fields, list, plan, policyDecision, registry, spec, stale } from "./protocol.js";
import { linkModel, type LinkEdit, type LinkState } from "./records.js";
export * from "./records.js";

export function createDurableLink({ wasm, store }: {
  wasm: WasmSource; store: RecordHostOptions<LinkState["records"][string], LinkEdit>;
}) {
  return createRecordHost(store, linkModel(createLink({ wasm })));
}

export const linkWasmUrl = (() => {
  try { return new URL("./wasm/link.wasm", import.meta.url); } catch { return undefined; }
})();
export type WasmSource = WebAssembly.Module | BufferSource;

export type ElementRef =
  | { sheetCell: { sheetId: number; row: number; col: number } }
  | { sheetRange: { sheetId: number; r1: number; c1: number; r2: number; c2: number } }
  | { sheetName: { name: string } }
  | { named: { namespace: string; key: string } };
export type Endpoint = { doc: Doc; element: ElementRef };
export type Dependency = { doc: Doc; input: ElementRef; output: ElementRef };
export type LinkSpec = { id: string; source: Endpoint; target: Endpoint; enabled: boolean; mode: "push" | "pull"; transform: string };
export type Provenance = { targetRev?: Revision; requestId?: string; mappingVersion?: string };
export type AppliedDelivery = { sourceRev: Revision; targetTx: Tx } & Provenance;
export type RetryState = { attempts: number; deadLetter: boolean; reason: string; sourceRev: Revision };
export type LinkCursor = {
  linkId: string;
  lastApplied: AppliedDelivery | null;
  retry: RetryState | null;
  observedThrough?: Revision;
};
export type LinkRegistry = { schema: 1; links: LinkSpec[]; cursors: LinkCursor[] };
export type Change = { element: ElementRef };
export type SourceChanges = { sourceDoc: Doc; sourceRev: Revision; changes: readonly Change[] };
export type Delivery = { action: "deliver" | "fullResync"; link: LinkSpec; requestId: string };
export type Plan = Pick<SourceChanges, "sourceDoc" | "sourceRev"> & { deliveries: Delivery[] };
export type DeliveryOutcome =
  | ({ kind: "applied"; targetTx: Tx } & Provenance)
  | { kind: "unchanged"; targetTx: Tx; targetRev: Revision }
  | { kind: "deferred" | "deadLetter"; reason: string };
export type DeliveryRecord = { linkId: string; sourceRev: Revision; outcome: DeliveryOutcome };
export type AckObservedInput = {
  state: LinkRegistry;
  linkId: string;
  sourceRev: Revision;
  changes: readonly Change[];
  gap?: boolean;
};
export type AckHeldInput = { state: LinkRegistry; linkId: string; sourceRev: Revision };
export type CutMember = { doc: Doc; tx: Tx; digest: string };
export type CutReason = typeof cutReasons[number];
export type CutBlocker = { linkId: string; reason: CutReason };
export type CutCheck = { blockers: CutBlocker[]; consistent: boolean; settled: boolean };
export type SourceHead = { doc: Doc; revision: Revision };
export type StaleTarget = Pick<LinkCursor, "lastApplied" | "retry"> & { lag: Tx; link: LinkSpec; sourceHead: Revision };
export type SearchEvent = { endpoint: Endpoint; revision: Revision };

type StringScalarKind = "text" | "floatBits" | "i64Decimal" | "errorCode";
export type Scalar =
  | { kind: "blank" }
  | { [Kind in StringScalarKind]: { kind: Kind; value: string } }[StringScalarKind]
  | { kind: "bool"; value: boolean };

export type DeliveryAction = "pass" | "hold" | "block";
export type ValueExpectation = {
  type?: "number" | "integer" | "text" | "bool" | "error";
  required?: boolean;
  min?: string;
  max?: string;
};
export type LinkPolicy = {
  expect?: ValueExpectation;
  expectOutput?: ValueExpectation;
  onError?: DeliveryAction;
  onWarning?: DeliveryAction;
};
export type EvaluatePolicyInput = {
  policy: LinkPolicy;
  link: LinkSpec;
  source: Scalar;
  output: Scalar;
  findings: readonly LocalFinding[];
  dependencies?: readonly Dependency[];
};
export type PolicyDecision = {
  action: DeliveryAction;
  good: boolean;
  findings: LocalFinding[];
  sourceIndexes: (number | null)[];
};

export class LinkRefusal extends HostError {
  constructor(code: string, details: Record<string, unknown> = {}, options?: ErrorOptions) {
    super(code, details, options);
    this.name = "LinkRefusal";
  }
}

export type LinkInfo = Readonly<{ abi: 1; engine: "mayotray.link/1"; schema: 1 }>;
export interface LinkClient {
  info(): LinkInfo;
  init(): LinkRegistry;
  validate(state: LinkRegistry, dependencies?: readonly Dependency[]): { schema: 1 };
  add(state: LinkRegistry, links: LinkSpec | readonly LinkSpec[], dependencies?: readonly Dependency[]): LinkRegistry;
  remove(state: LinkRegistry, linkId: string): LinkRegistry;
  setEnabled(state: LinkRegistry, linkId: string, enabled: boolean, dependencies?: readonly Dependency[]): LinkRegistry;
  linksFrom(state: LinkRegistry, doc: Doc): LinkSpec[];
  linksTo(state: LinkRegistry, doc: Doc): LinkSpec[];
  selectorOverlaps(subscription: ElementRef, changed: ElementRef): boolean;
  validateScalar<S extends Scalar>(scalar: S): S;
  validatePolicy(policy: LinkPolicy): LinkPolicy;
  evaluatePolicy(input: EvaluatePolicyInput): PolicyDecision;
  plan(input: SourceChanges & { state: LinkRegistry; gap?: boolean }): Plan;
  recordDelivery(input: DeliveryRecord & { state: LinkRegistry }): LinkRegistry;
  recordDeliveries(input: { state: LinkRegistry; deliveries: readonly DeliveryRecord[] }): LinkRegistry;
  ackObserved(input: AckObservedInput): LinkRegistry;
  ackHeld(input: AckHeldInput): LinkRegistry;
  reopen(input: AckHeldInput): LinkRegistry;
  checkCut(input: { state: LinkRegistry; members: readonly CutMember[] }): CutCheck;
  staleTargets(state: LinkRegistry, sourceHeads: readonly SourceHead[]): StaleTarget[];
  projectSearchEvents(input: SourceChanges): SearchEvent[];
}

export function createLink(options: { wasm: WasmSource }): LinkClient;
export function createLink(wasm: WasmSource): LinkClient;
export function createLink(source: WasmSource | { wasm: WasmSource }): LinkClient {
  const wasm = "wasm" in source ? source.wasm : source;
  const engine = loadEngine(wasm, { engine: "mayotray.link/1" });
  const { info } = engine;
  const linkInfo: LinkInfo = Object.freeze({ abi: info.abi, engine: info.engine, schema: info.schema });
  function call(operation: string, args: object = {}): unknown {
    let reply;
    try {
      if (Object.hasOwn(args, "v") || Object.hasOwn(args, "op")) throw new LinkRefusal("InvalidRequest");
      const request = Object.defineProperties({ v: 1, op: `link.${operation}` }, Object.getOwnPropertyDescriptors(args));
      reply = engine.run(request);
    } catch (cause) {
      if (cause instanceof EngineError || cause instanceof LinkRefusal) throw cause;
      throw new LinkRefusal("InvalidRequest", {}, { cause });
    }
    if (!reply.ok) throw new LinkRefusal(reply.code, reply.details);
    return reply.value;
  }
  function result<T>(operation: string, args: object, guard: (value: unknown) => value is T): T {
    const value = call(operation, args);
    if (!guard(value)) throw new EngineError("EngineProtocol");
    return value;
  }
  return {
    info: () => linkInfo,
    init: () => result("init", {}, registry),
    validate: (state, dependencies = []) => {
      const value = call("validate", { state, dependencies });
      if (!fields(value, "schema") || value.schema !== 1) throw new EngineError("EngineProtocol");
      return { schema: 1 };
    },
    add: (state, links, dependencies = []) =>
      result("add", { state, ...(Array.isArray(links) ? { links } : { link: links }), dependencies }, registry),
    remove: (state, linkId) => result("remove", { state, linkId }, registry),
    setEnabled: (state, linkId, enabled, dependencies = []) =>
      result("setEnabled", { state, linkId, enabled, dependencies }, registry),
    linksFrom: (state, doc) => result("linksFrom", { state, doc }, (value): value is LinkSpec[] => list(value, spec)),
    linksTo: (state, doc) => result("linksTo", { state, doc }, (value): value is LinkSpec[] => list(value, spec)),
    selectorOverlaps: (subscription, changed) => {
      const value = call("selectorOverlaps", { subscription, changed });
      if (!fields(value, "overlaps") || typeof value.overlaps !== "boolean") throw new EngineError("EngineProtocol");
      return value.overlaps;
    },
    validateScalar: scalar => {
      const value = call("validateScalar", { scalar });
      if (canonical(value) !== canonical(scalar)) throw new EngineError("EngineProtocol");
      return value as typeof scalar;
    },
    validatePolicy: policy => {
      const value = call("validatePolicy", { policy });
      if (canonical(value) !== canonical(policy)) throw new EngineError("EngineProtocol");
      return value as LinkPolicy;
    },
    evaluatePolicy: input => {
      const value = call("evaluatePolicy", input);
      if (!policyDecision(value, input.findings.length)) throw new EngineError("EngineProtocol");
      return value;
    },
    plan: ({ gap = false, ...input }) => {
      const value = result("plan", { ...input, gap }, plan);
      if (value.sourceDoc !== input.sourceDoc || canonical(value.sourceRev) !== canonical(input.sourceRev)) {
        throw new EngineError("EngineProtocol");
      }
      return value;
    },
    recordDelivery: input => result("recordDelivery", input, registry),
    recordDeliveries: input => result("recordDeliveries", input, registry),
    ackObserved: ({ gap = false, ...input }) => result("ackObserved", { ...input, gap }, registry),
    ackHeld: input => result("ackHeld", input, registry),
    reopen: input => result("reopen", input, registry),
    checkCut: input => result("checkCut", input, cutCheck),
    staleTargets: (state, sourceHeads) =>
      result("staleTargets", { state, sourceHeads }, (value): value is StaleTarget[] => list(value, stale)),
    projectSearchEvents: input => result("projectSearchEvents", input, (value): value is SearchEvent[] => list(value, event)),
  };
}
