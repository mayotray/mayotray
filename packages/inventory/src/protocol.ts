import { EngineError } from "@mayotray/host";
import type { Edit, Explosion, MutationDiff, Opening, Reorder, Snapshot, Stock } from "./types.js";

export const kitId = "mayotray.inventory";
export const engineId = "mayotray.inventory/1";

export function check(value: unknown): asserts value {
  if (!value) throw new EngineError("EngineProtocol");
}

type Guard = (value: unknown) => boolean;
const text = (x: unknown) => typeof x === "string";
const tx = (x: unknown) => text(x) && /^(0|[1-9][0-9]{0,19})$/.test(x) && BigInt(x) < 1n << 64n;
const i64 = (x: unknown) => text(x) && /^(0|-?[1-9][0-9]{0,18})$/.test(x) && BigInt.asIntN(64, BigInt(x)) === BigInt(x);
const nullable = (test: Guard): Guard => x => x === null || test(x);
const list = (test: Guard): Guard => x => Array.isArray(x) && x.every(test);

export function fields(value: unknown, ...keys: string[]): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function shape(schema: Record<string, Guard>): Guard {
  const keys = Object.keys(schema);
  return x => fields(x, ...keys) && keys.every(key => schema[key]!(x[key]));
}

const stockKey = { location: text, sku: text };
const policy = shape({ ...stockKey, onOrder: i64, reorderPoint: i64, reorderQuantity: i64, safetyStock: i64 });
const lot = { quantity: i64, unitCost: i64, currency: text, expiresUtc: nullable(i64), serial: nullable(text) };
const event = { action: text, id: text };
const components = list(shape({ sku: text, quantity: i64 }));
const events: Record<Edit["action"], Guard> = {
  receive: shape({ ...event, ...stockKey, ...lot }),
  transfer: shape({ ...event, lotId: text, from: text, to: text, quantity: i64 }),
  adjust: shape({ ...event, lotId: text, location: text, delta: i64 }),
  reserve: shape({ ...event, ...stockKey, quantity: i64, allowBackorder: nullable(x => typeof x === "boolean") }),
  release: shape({ ...event, reservationId: text, quantity: i64 }),
  ship: shape({ ...event, ...stockKey, atUtc: i64, cogsAccount: text, inventoryAccount: text,
    method: x => x === "fifo" || x === "fefo", quantity: i64, reservationId: nullable(text) }),
  setRecipe: shape({ ...event, sku: text, components }),
  setReorder: shape({ ...event, policy }),
};

export function storedEvent(x: unknown): x is Edit {
  return !!x && typeof x === "object" && "action" in x && text(x.action) &&
    Object.hasOwn(events, x.action) && events[x.action as Edit["action"]](x);
}

const meta = { engine: x => x === engineId, schema: x => x === 1, tx } satisfies Record<string, Guard>;
export const metadata = shape(meta) as (x: unknown) => x is Omit<Snapshot, "events" | "opening">;
export const storedOpening = shape({
  archivedEventCount: tx, archivedSerialCount: tx,
  checkpointCount: tx, currencies: list(shape({ sku: text, currency: text })),
  eventCount: tx, eventIds: list(text),
  lots: list(shape({
    balances: list(shape({ location: text, quantity: i64 })), expiresUtc: lot.expiresUtc,
    lotId: text, serial: lot.serial, sku: text, unitCost: i64,
  })),
  policies: list(policy), recipes: list(shape({ sku: text, components })),
  reservations: list(shape({ ...stockKey, id: text, quantity: i64 })), retiredSerials: list(text),
}) as (x: unknown) => x is Opening;
const journal = { ...meta, events: list(storedEvent) };
const legacy = shape(journal);
const checkpointed = shape({ ...journal, opening: storedOpening });
export const snapshot = (x: unknown): x is Snapshot => legacy(x) || checkpointed(x);
const storedLot = shape({ ...lot, lotId: text });
const change = shape({ element: shape({ named: shape({ key: text, namespace: x => x === kitId }) }) });
const shipment = shape({
  id: text, total: i64, valuation: list(shape({ amount: i64, lot: storedLot })),
  lines: list(shape({ accountId: text, amount: i64, currency: text, side: x => x === "credit" || x === "debit" })),
});
export const diff = shape({
  v: x => x === 1, baseTx: tx, tx, changedInputs: list(change), recomputedDependents: list(change), shipments: list(shipment),
}) as (x: unknown) => x is MutationDiff;
export const stock = shape({
  ...stockKey, available: i64, onHand: i64, reserved: i64, lots: list(storedLot),
  reservations: list(shape({ id: text, quantity: i64 })),
}) as (x: unknown) => x is Stock;
const requirements = list(shape({ sku: text, available: i64, required: i64, shortage: i64 }));
export const explosion = shape({ maxBuildable: i64, requirements, shortages: requirements }) as (x: unknown) => x is Explosion;
export const reorders = list(shape({ available: i64, policy, projected: i64, quantity: i64 })) as
  (x: unknown) => x is readonly Reorder[];
