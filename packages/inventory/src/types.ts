import type { Ctx, Tx } from "@mayotray/host";

export type WasmSource = WebAssembly.Module | BufferSource;
export type I64 = string;
export type StockKey = { sku: string; location: string };
export type Component = { sku: string; quantity: I64 };
export type Policy = StockKey & { onOrder: I64; safetyStock: I64; reorderPoint: I64; reorderQuantity: I64 };
export type Edit = { id: string } & (
  | (StockKey & { action: "receive"; quantity: I64; currency: string; unitCost: I64;
      expiresUtc?: I64 | null; serial?: string | null })
  | { action: "transfer"; lotId: string; from: string; to: string; quantity: I64 }
  | { action: "adjust"; lotId: string; location: string; delta: I64 }
  | (StockKey & { action: "reserve"; quantity: I64; allowBackorder?: boolean | null })
  | { action: "release"; reservationId: string; quantity: I64 }
  | (StockKey & { action: "ship"; quantity: I64; reservationId?: string | null; method: "fifo" | "fefo";
      atUtc: I64; cogsAccount: string; inventoryAccount: string })
  | { action: "setRecipe"; sku: string; components: readonly Component[] }
  | { action: "setReorder"; policy: Policy }
);

export type CheckpointOptions = { archive?: "eventIds" | "eventIdsAndSerials" };
export type Command = Edit | ({ action: "checkpoint" } & CheckpointOptions);
export type OpeningLot = Omit<Lot, "quantity" | "currency"> & {
  sku: string;
  balances: readonly { location: string; quantity: I64 }[];
};
export type Opening = {
  archivedEventCount: string;
  archivedSerialCount: string;
  checkpointCount: string;
  currencies: readonly { currency: string; sku: string }[];
  eventCount: string;
  eventIds: readonly string[];
  lots: readonly OpeningLot[];
  policies: readonly Policy[];
  recipes: readonly { sku: string; components: readonly Component[] }[];
  reservations: readonly (StockKey & { id: string; quantity: I64 })[];
  retiredSerials: readonly string[];
};

export type Snapshot = {
  engine: "mayotray.inventory/1";
  schema: 1;
  tx: Tx;
  events: readonly Edit[];
  opening?: Opening;
};
export type StateInput = { state: Snapshot };
export type MutationInput = StateInput & { baseTx: Tx; ctx: Ctx };
export type Lot = {
  lotId: string;
  quantity: I64;
  unitCost: I64;
  currency: string;
  expiresUtc: I64 | null;
  serial: string | null;
};
export type Stock = StockKey & {
  onHand: I64;
  reserved: I64;
  available: I64;
  lots: readonly Lot[];
  reservations: readonly { id: string; quantity: I64 }[];
};
export type Shortage = StockKey & { available: I64; requested: I64; missing: I64 };
export type Line = { accountId: string; amount: I64; currency: string; side: "debit" | "credit" };
export type Shipment = {
  id: string;
  valuation: readonly { amount: I64; lot: Lot }[];
  total: I64;
  lines: readonly Line[];
};
export type Requirement = { sku: string; required: I64; available: I64; shortage: I64 };
export type Explosion = {
  maxBuildable: I64;
  requirements: readonly Requirement[];
  shortages: readonly Requirement[];
};
export type Reorder = { policy: Policy; available: I64; projected: I64; quantity: I64 };
export type Change = { element: { named: { namespace: "mayotray.inventory"; key: string } } };
export type MutationDiff = {
  v: 1;
  baseTx: Tx;
  tx: Tx;
  changedInputs: readonly Change[];
  recomputedDependents: readonly Change[];
  shipments: readonly Shipment[];
};
export type Mutation = { state: Snapshot; diff: MutationDiff };
