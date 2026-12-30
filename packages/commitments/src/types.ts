import type { Ctx, Tx } from "@mayotray/host";

export type WasmSource = WebAssembly.Module | BufferSource;
export type I64 = string;
export type Direction = "outbound" | "inbound";
export type Tolerance = { absMinor: I64; priceBps: number; qtyOverBps: number; qtyUnderBps: number };
export type Line = {
  direction: Direction;
  itemRef: string;
  lineId: string;
  qtyOffered: I64;
  tolerance?: Tolerance | null;
  unit: string;
  unitPriceMinor: I64;
};
export type Qty = { lineId: string; qty: I64 };
export type Route = { fulfillmentId: string; qty: I64 };
export type HoldSlice = { amountMinor: I64; tag: string };
export type Charge = {
  amountMinor: I64;
  extinguishHolds?: readonly HoldSlice[] | null;
} & (
  | { lineId: string; qty: I64; against?: readonly Route[] | null; legId?: null; direction?: null }
  | { legId: string; direction: Direction; qty: "0"; lineId?: null; against?: null }
);
export type Offer = {
  action: "offer";
  agreementId: string;
  counterpartyId: string;
  currency: string;
  lines: readonly Line[];
  validUntilMs?: I64 | null;
  valueCeilingMinor?: I64 | null;
};
export type Commit = { action: "commit"; agreementId: string; lines?: readonly Qty[] | null };
export type Tender = { action: "tender"; agreementId: string; lines: readonly Qty[]; reason?: string | null };
export type Fulfill = {
  action: "fulfill";
  agreementId: string;
  id: string;
  lines: readonly Qty[];
  reason?: string | null;
  reverses?: string | null;
};
export type Release = { action: "release"; agreementId: string; lines: readonly Qty[]; reason?: string | null };
export type Claim = {
  action: "claim";
  agreementId: string;
  credits?: string | null;
  id: string;
  lines: readonly Charge[];
};
export type Hold = {
  action: "hold";
  agreementId: string;
  amountMinor: I64;
  claimId: string;
  legId: string;
  tag: string;
};

export type Edit = Offer | Commit | Tender | Fulfill | Release | Claim | Hold;
export type Event = { clockMs: I64; edit: Edit };
export type Snapshot = { engine: "mayotray.commitments/1"; schema: 1; tx: Tx; events: readonly Event[] };
export type StateInput = { state: Snapshot };
export type MutationInput = StateInput & { baseTx: Tx; ctx: Ctx };
export type Change = { element: { named: { namespace: "mayotray.commitments"; key: string } } };
export type MutationDiff = {
  baseTx: Tx; tx: Tx; v: 1; changedInputs: readonly Change[]; recomputedDependents: readonly Change[];
};
export type Mutation = { state: Snapshot; diff: MutationDiff };

export type PositionsQuery = { agreementId: string; orderOnlyLines?: readonly string[] };
export type StandingQuery = { claimId: string };
export type MovementQuery = { eventIndex: number };

export type Compliance = { order: boolean; performance: boolean; price: boolean; routing: boolean; tendered: boolean };
export type Position = {
  accrued: I64;
  advance: I64;
  awaiting: I64;
  backlog: I64;
  claimedMinor: I64;
  claimedQty: I64;
  closed: boolean;
  committed: I64;
  compliance: Compliance;
  fulfilled: I64;
  inInspection: I64;
  line: Line;
  offered: I64;
  onOffer: I64;
  released: I64;
  tendered: I64;
  unclaimedOrder: I64;
  unclaimedPerformance: I64;
  unclaimedTendered: I64;
  varianceMinor: I64;
};
export type Positions = {
  agreementId: string;
  closed: boolean;
  committedMinor: I64;
  counterpartyId: string;
  currency: string;
  fulfilled: boolean;
  inForce: boolean;
  lines: readonly Position[];
  validUntilMs: I64 | null;
  valueCeilingMinor: I64 | null;
};
export type LegStanding = {
  against: readonly Route[];
  amountMinor: I64;
  compliance: Compliance;
  direction: Direction;
  heldByTag: readonly HoldSlice[];
  legId: string;
  lineId: string | null;
  qty: I64;
  remainingMinor: I64;
  remainingQty: I64;
  unclaimedOrder: I64 | null;
  unclaimedPerformance: I64 | null;
  unclaimedTendered: I64 | null;
  unheldMinor: I64;
  varianceMinor: I64;
};
export type Standing = {
  agreementId: string;
  claimId: string;
  compliance: Compliance;
  credits: string | null;
  currency: string;
  heldByTag: readonly HoldSlice[];
  legs: readonly LegStanding[];
  remainingMinor: I64;
  unheldMinor: I64;
};
export type Exposure = {
  backlog: I64;
  currency: string;
  direction: Direction;
  heldByTag: readonly HoldSlice[];
  unbilled: I64;
  unearned: I64;
  unheld: I64;
};
export type Movement = {
  agreementId: string;
  currency: string;
  direction: Direction;
  eventIndex: number;
  fromStage: string;
  legId: string;
  qty: I64;
  tag: string | null;
  toStage: string;
  valueMinor: I64;
  varianceMinor: I64;
};
