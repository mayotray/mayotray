import { EngineError } from "@mayotray/host";
import type { Edit, Event, Exposure, Movement, MutationDiff, Positions, Snapshot, Standing } from "./types.js";

export const kitId = "mayotray.commitments";
export const engineId = "mayotray.commitments/1";
export function check(value: unknown): asserts value {
  if (!value) throw new EngineError("EngineProtocol");
}

type Guard = (x: unknown) => boolean;
const text = (x: unknown) => typeof x === "string";
const bool = (x: unknown) => typeof x === "boolean";
const oneOf = (...values: string[]): Guard => x => text(x) && values.includes(x);
const tx = (x: unknown) => text(x) && /^(0|[1-9][0-9]{0,19})$/.test(x) && BigInt(x) < 1n << 64n;
const i64 = (x: unknown) => text(x) && /^(0|-?[1-9][0-9]{0,18})$/.test(x) && BigInt.asIntN(64, BigInt(x)) === BigInt(x);
const bps = (x: unknown) => typeof x === "number" && Number.isInteger(x) && x >= 0 && x <= 10000;
const nullable = (guard: Guard): Guard => x => x === null || guard(x);
const list = (guard: Guard): Guard => x => Array.isArray(x) && x.every(guard);

export function fields(x: unknown, ...keys: string[]): x is Record<string, unknown> {
  return x !== null && typeof x === "object" && !Array.isArray(x) &&
    Object.keys(x).length === keys.length && keys.every(key => Object.hasOwn(x, key));
}

function shape(schema: Record<string, Guard>): Guard {
  const keys = Object.keys(schema);
  return x => fields(x, ...keys) && keys.every(key => schema[key]!(x[key]));
}

const direction = oneOf("inbound", "outbound");
const index = (x: unknown) => typeof x === "number" && Number.isSafeInteger(x) && x >= 0;
const tolerance = shape({ absMinor: i64, priceBps: bps, qtyOverBps: bps, qtyUnderBps: bps });
const line = shape({
  direction, itemRef: text, lineId: text, qtyOffered: i64, tolerance: nullable(tolerance),
  unit: text, unitPriceMinor: i64,
});
const qty = shape({ lineId: text, qty: i64 });
const route = shape({ fulfillmentId: text, qty: i64 });
const holdSlice = shape({ amountMinor: i64, tag: text });
const charge = shape({
  against: nullable(list(route)), amountMinor: i64, direction: nullable(direction),
  extinguishHolds: nullable(list(holdSlice)), legId: nullable(text), lineId: nullable(text),
  qty: i64,
});
const edits: Record<Edit["action"], Guard> = {
  offer: shape({
    action: text, agreementId: text, counterpartyId: text, currency: text, lines: list(line),
    validUntilMs: nullable(i64), valueCeilingMinor: nullable(i64),
  }),
  commit: shape({ action: text, agreementId: text, lines: nullable(list(qty)) }),
  tender: shape({ action: text, agreementId: text, lines: list(qty), reason: nullable(text) }),
  fulfill: shape({
    action: text, agreementId: text, id: text, lines: list(qty), reason: nullable(text),
    reverses: nullable(text),
  }),
  release: shape({ action: text, agreementId: text, lines: list(qty), reason: nullable(text) }),
  claim: shape({ action: text, agreementId: text, credits: nullable(text), id: text, lines: list(charge) }),
  hold: shape({ action: text, agreementId: text, amountMinor: i64, claimId: text, legId: text, tag: text }),
};
const edit = (x: unknown) => !!x && typeof x === "object" && "action" in x && text(x.action) &&
  Object.hasOwn(edits, x.action) && edits[x.action as Edit["action"]](x);
const meta = { engine: x => x === engineId, schema: x => x === 1, tx } satisfies Record<string, Guard>;
export const metadata = shape(meta) as (x: unknown) => x is Omit<Snapshot, "events">;
export const storedEvent = shape({ clockMs: i64, edit }) as (x: unknown) => x is Event;
export const snapshot = shape({ ...meta, events: list(storedEvent) }) as (x: unknown) => x is Snapshot;
const changes = list(shape({ element: shape({ named: shape({ key: text, namespace: x => x === kitId }) }) }));
export const diff = shape({ v: x => x === 1, baseTx: tx, tx, changedInputs: changes, recomputedDependents: changes }) as
  (x: unknown) => x is MutationDiff;

const compliance = shape({ order: bool, performance: bool, price: bool, routing: bool, tendered: bool });
const position = shape({
  accrued: i64, advance: i64, awaiting: i64, backlog: i64, claimedMinor: i64, claimedQty: i64,
  closed: bool, committed: i64, compliance, fulfilled: i64, inInspection: i64, line,
  offered: i64, onOffer: i64, released: i64, tendered: i64, unclaimedOrder: i64,
  unclaimedPerformance: i64, unclaimedTendered: i64, varianceMinor: i64,
});
export const positions = shape({
  agreementId: text, closed: bool, committedMinor: i64, counterpartyId: text, currency: text,
  fulfilled: bool, inForce: bool, lines: list(position), validUntilMs: nullable(i64),
  valueCeilingMinor: nullable(i64),
}) as
  (x: unknown) => x is Positions;
const legStanding = shape({
  against: list(route), amountMinor: i64, compliance, direction, heldByTag: list(holdSlice),
  legId: text, lineId: nullable(text), qty: i64, remainingMinor: i64, remainingQty: i64,
  unclaimedOrder: nullable(i64), unclaimedPerformance: nullable(i64),
  unclaimedTendered: nullable(i64), unheldMinor: i64, varianceMinor: i64,
});
export const standing = shape({
  agreementId: text, claimId: text, compliance, credits: nullable(text), currency: text,
  heldByTag: list(holdSlice), legs: list(legStanding), remainingMinor: i64, unheldMinor: i64,
}) as
  (x: unknown) => x is Standing;
export const exposure = list(shape({
  backlog: i64, currency: text, direction, heldByTag: list(holdSlice), unbilled: i64,
  unearned: i64, unheld: i64,
})) as
  (x: unknown) => x is readonly Exposure[];
export const movement = list(shape({
  agreementId: text, currency: text, direction, eventIndex: index, fromStage: text, legId: text,
  qty: i64, tag: nullable(text), toStage: text, valueMinor: i64, varianceMinor: i64,
})) as
  (x: unknown) => x is readonly Movement[];
