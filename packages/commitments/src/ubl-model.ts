import type { Charge, Claim, Commit, Direction, Fulfill, Hold, HoldSlice, Offer, Qty, Tender } from "./types.js";
import { check, text } from "./ubl-xml.js";

export type UblScale = { currencyDecimals?: number; quantityScale?: number };
export type UblOptions = UblScale & { direction?: Direction; order?: UblOrder };
export type UblParty = {
  id?: string;
  schemeId?: string;
  endpointId?: string;
  endpointSchemeId?: string;
  name?: string;
  countryCode?: string;
  registrationName?: string;
};
type Header = {
  id: string;
  issueDate: string;
  buyer: UblParty;
  seller: UblParty;
  customizationId?: string;
  profileId?: string;
  note?: string;
};
type Item = { itemRef?: string; itemName?: string };
export type UblOrderLine = Item & { lineId: string; unitCode: string; qtyOffered: string; unitPriceMinor: string };
export type UblOrder = Header & { currency: string; lines: readonly UblOrderLine[] };
export type UblReceiptLine = {
  id: string;
  lineId: string;
  unitCode: string;
  receivedQty: string;
  rejectedQty?: string;
  rejectReason?: string;
};
export type UblReceiptAdvice = Header & { orderId: string; lines: readonly UblReceiptLine[] };
export type UblBillingLine = Item & {
  id: string;
  lineId: string;
  unitCode: string;
  qty: string;
  amountMinor: string;
  unitPriceMinor?: string;
};
export type UblCharge = { legId?: string; amountMinor: string; reason?: string; reasonCode?: string };
export type UblHold = { legId: string; amountMinor: string; tag: string };
type Billing = Header & {
  currency: string;
  orderId: string;
  receiptId?: string;
  buyerReference?: string;
  paymentTerms?: string;
  notSubjectToVatReason?: string;
  lines: readonly UblBillingLine[];
  charges?: readonly UblCharge[];
};
export type UblInvoice = Billing & { dueDate?: string; holds?: readonly UblHold[] };
export type UblCreditNote = Billing & { invoiceId: string; extinguishHolds?: readonly UblHold[] };

export type UblDocument = UblOrder | UblReceiptAdvice | UblInvoice | UblCreditNote;
export type UblImport =
  | { kind: "Order"; document: UblOrder; edits: [Offer, Commit] }
  | { kind: "ReceiptAdvice"; document: UblReceiptAdvice; edits: (Tender | Fulfill)[] }
  | { kind: "Invoice"; document: UblInvoice; edits: [Claim, ...Hold[]] }
  | { kind: "CreditNote"; document: UblCreditNote; edits: [Claim] };

export function scales(options: UblOptions) {
  check(options && typeof options === "object" && !Array.isArray(options) &&
    Object.keys(options).every(key => ["currencyDecimals", "quantityScale", "direction", "order"].includes(key)),
    "options", "InvalidOptions");
  const { currencyDecimals = 2, quantityScale = 0, direction = "inbound" } = options;
  for (const n of [currencyDecimals, quantityScale]) {
    check(Number.isInteger(n) && n >= 0 && n <= 18, "scale", "InvalidOptions");
  }
  check(direction === "inbound" || direction === "outbound", "direction", "InvalidOptions");
  return { currencyDecimals, quantityScale, direction };
}
export type Scales = ReturnType<typeof scales>;

const max = (1n << 63n) - 1n;
function bounded(n: bigint, field: string) {
  check(n <= max, field, "Overflow");
  return n;
}

function integer(value: string, field: string, positive = false) {
  check(typeof value === "string" && /^(?:0|[1-9]\d{0,18})$/.test(value), field, "InvalidDecimal");
  const n = bounded(BigInt(value), field);
  check(!positive || n > 0n, field);
  return n;
}

export const factor = (digits: number) => 10n ** BigInt(digits);
export function decimal(value: string, digits: number, field: string, divisor = 1n) {
  check(value.length <= 64 && /^\+?(?:\d+(?:\.\d*)?|\.\d+)$/.test(value), field, "InvalidDecimal");
  const [whole, fraction = ""] = value.split(".");
  const numerator = BigInt(`${whole}${fraction}`) * factor(digits);
  const denominator = factor(fraction.length) * divisor;
  check(denominator > 0n && numerator % denominator === 0n, field, "Inexact");
  return bounded(numerator / denominator, field).toString();
}

function fields(value: object, keys: string[]) {
  check(value && typeof value === "object" && !Array.isArray(value), "object");
  for (const key of Object.keys(value)) check(keys.includes(key), key, "Unsupported");
}

function list(values: readonly unknown[], field: string, min = 1) {
  check(Array.isArray(values) && values.length >= min, field);
  check(values.length <= 1024, field, "LimitExceeded");
}

function id(value: string) {
  check(typeof value === "string" && /^[\w.-]{1,64}$/.test(value), "ID");
  return value;
}

function unique(seen: Set<string>, value: string) {
  check(!seen.has(id(value)), "duplicate ID");
  seen.add(value);
}

function party(p: UblParty) {
  fields(p, ["id", "schemeId", "endpointId", "endpointSchemeId", "name", "countryCode", "registrationName"]);
  check(p.schemeId === undefined || p.id !== undefined, "schemeID");
  check(p.endpointSchemeId === undefined || p.endpointId !== undefined, "endpoint schemeID");
  for (const value of Object.values(p)) text(value, "party");
  check(p.countryCode === undefined || /^[A-Z]{2}$/.test(p.countryCode), "countryCode");
  return text(p.id ?? p.endpointId, "party ID");
}

function dateOnly(date: string, field: string) {
  check(typeof date === "string" && /^\d{4}-\d\d-\d\d$/.test(date), field);
  const y = Number(date.slice(0, 4)), m = Number(date.slice(5, 7)), d = Number(date.slice(8));
  const leap = y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
  check(y && m >= 1 && m <= 12 && d >= 1 && d <= [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1]!, field);
}

function header(doc: UblDocument, keys: string[]) {
  fields(doc, ["customizationId", "profileId", "id", "issueDate", "note", "buyer", "seller", "lines", ...keys]);
  id(doc.id);
  dateOnly(doc.issueDate, "IssueDate");
  for (const value of [doc.note, doc.customizationId, doc.profileId]) if (value !== undefined) text(value, "header");
  party(doc.buyer);
  party(doc.seller);
  if ("currency" in doc || keys.includes("currency")) {
    check("currency" in doc && typeof doc.currency === "string" && /^[A-Z]{3}$/.test(doc.currency), "currency");
  }
  list(doc.lines, "lines");
}

function item(line: Item) {
  if (line.itemName !== undefined) text(line.itemName, "Name");
  if (line.itemRef !== undefined) text(line.itemRef, "item ID");
}

function unit(code: string) {
  check(typeof code === "string" && /^[A-Z0-9]{1,8}$/.test(code), "unitCode");
}

export function orderEdits(doc: UblOrder, direction: Direction): [Offer, Commit] {
  header(doc, ["currency"]);
  const agreementId = doc.id;
  const counterpartyId = party(direction === "inbound" ? doc.seller : doc.buyer);
  const seen = new Set<string>();
  let total = 0n;
  const lines = Array.from(doc.lines, line => {
    fields(line, ["lineId", "unitCode", "itemRef", "itemName", "qtyOffered", "unitPriceMinor"]);
    const { lineId, qtyOffered, unitPriceMinor } = line;
    unique(seen, lineId);
    unit(line.unitCode);
    item(line);
    const itemRef = text(line.itemRef ?? line.itemName, "item");
    total = bounded(total + integer(qtyOffered, "Quantity", true) * integer(unitPriceMinor, "PriceAmount"), "order");
    return { lineId, direction, itemRef, unit: line.unitCode, qtyOffered, unitPriceMinor };
  });
  return [
    { action: "offer", agreementId, counterpartyId, currency: doc.currency, lines },
    { action: "commit", agreementId, lines: lines.map(({ lineId, qtyOffered }) => ({ lineId, qty: qtyOffered })) },
  ];
}

function references(doc: Billing | UblReceiptAdvice, order?: UblOrder) {
  id(doc.orderId);
  const refs = new Set<string>(), ids = new Set<string>();
  const ordered = new Map<string, UblOrderLine>();
  if (order !== undefined) {
    orderEdits(order, "inbound");
    check(doc.orderId === order.id && (!("currency" in doc) || doc.currency === order.currency), "order or currency", "Mismatch");
    for (const side of ["buyer", "seller"] as const) {
      const p = doc[side], expected = order[side];
      check(p.id === expected.id && p.schemeId === expected.schemeId && p.endpointId === expected.endpointId &&
        p.endpointSchemeId === expected.endpointSchemeId, side, "Mismatch");
    }
    for (const line of order.lines) ordered.set(line.lineId, line);
  }
  for (const line of doc.lines) {
    check(line, "line");
    unique(ids, line.id);
    unique(refs, line.lineId);
    unit(line.unitCode);
    if (order) {
      const source = ordered.get(line.lineId);
      check(source?.unitCode === line.unitCode, "order line or unit", "Mismatch");
      if ("itemRef" in line && source.itemRef) check(line.itemRef === source.itemRef, "item ID", "Mismatch");
    }
  }
  return refs;
}

export function receiptEdits(doc: UblReceiptAdvice, order?: UblOrder): (Tender | Fulfill)[] {
  header(doc, ["orderId"]);
  references(doc, order);
  const agreementId = doc.orderId;
  const arrivals: Qty[] = [], accepted: Qty[] = [];
  const edits: (Tender | Fulfill)[] = [{ action: "tender", agreementId, lines: arrivals }];
  for (const line of doc.lines) {
    fields(line, ["id", "lineId", "unitCode", "receivedQty", "rejectedQty", "rejectReason"]);
    const { lineId, receivedQty, rejectedQty = "0", rejectReason } = line;
    const received = integer(receivedQty, "ReceivedQuantity", true);
    const rejected = integer(rejectedQty, "RejectedQuantity");
    check(rejected <= received && (rejected || rejectReason === undefined), "rejection");
    arrivals.push({ lineId, qty: receivedQty });
    if (rejected) edits.push({ action: "tender", agreementId, lines: [{ lineId, qty: `-${rejectedQty}` }],
      ...(rejectReason !== undefined && { reason: text(rejectReason, "RejectReason") }) });
    if (received > rejected) accepted.push({ lineId, qty: String(received - rejected) });
  }
  if (accepted.length) edits.push({ action: "fulfill", agreementId, id: doc.id, lines: accepted });
  check(edits.length <= 128, "edits", "LimitExceeded");
  return edits;
}

export function billing(doc: UblInvoice | UblCreditNote, credit: boolean, direction: Direction, order?: UblOrder) {
  header(doc, ["orderId", "currency", "receiptId", "buyerReference", "paymentTerms", "notSubjectToVatReason", "charges",
    ...(credit ? ["invoiceId", "extinguishHolds"] : ["dueDate", "holds"])]);
  if ("dueDate" in doc) dateOnly(doc.dueDate, "DueDate");
  for (const value of [doc.buyerReference, doc.paymentTerms, doc.notSubjectToVatReason]) {
    if (value !== undefined) text(value, "billing");
  }
  const keys = references(doc, order);
  const agreementId = doc.orderId;
  const credits = credit ? id((doc as UblCreditNote).invoiceId) : undefined;
  check(credits !== doc.id, "BillingReference");
  if (doc.receiptId !== undefined) {
    check(id(doc.receiptId) !== doc.id && doc.receiptId !== credits, "ReceiptDocumentReference");
  }
  const sign = (n: bigint) => String(credit ? -n : n);
  const lines: Charge[] = [];
  let subtotal = 0n, extra = 0n;
  for (const line of doc.lines) {
    fields(line, ["id", "lineId", "unitCode", "itemRef", "itemName", "qty", "amountMinor", "unitPriceMinor"]);
    item(line);
    const amount = integer(line.amountMinor, "LineExtensionAmount");
    const quantity = integer(line.qty, "quantity");
    check(amount || quantity, "empty leg");
    if (line.unitPriceMinor !== undefined) {
      check(quantity * integer(line.unitPriceMinor, "PriceAmount") === amount, "line price", "Mismatch");
    }
    subtotal += amount;
    const qty = sign(quantity);
    lines.push({ lineId: line.lineId, qty, amountMinor: sign(amount),
      ...(doc.receiptId && quantity !== 0n && { against: [{ fulfillmentId: doc.receiptId, qty }] }) });
  }
  const { charges = [] } = doc;
  list(charges, "charges", 0);
  check(lines.length + charges.length <= 1024, "legs", "LimitExceeded");
  for (const [index, charge] of charges.entries()) {
    fields(charge, ["legId", "amountMinor", "reason", "reasonCode"]);
    const { legId = `charge-${index + 1}` } = charge;
    unique(keys, legId);
    if (charge.reason !== undefined) text(charge.reason, "AllowanceChargeReason");
    if (charge.reasonCode !== undefined) text(charge.reasonCode, "AllowanceChargeReasonCode");
    const amount = integer(charge.amountMinor, "Amount", true);
    extra += amount;
    lines.push({ legId, direction, qty: "0", amountMinor: sign(amount) });
  }
  const total = bounded(subtotal + extra, "PayableAmount");
  const claim: Claim = { action: "claim", agreementId, id: doc.id, lines, ...(credits && { credits }) };
  const holds: Hold[] = [];
  const slices = credit ? (doc as UblCreditNote).extinguishHolds : (doc as UblInvoice).holds;
  if (slices !== undefined) {
    list(slices, "holds", 0);
    check(credit || slices.length < 128, "edits", "LimitExceeded");
    const legs = new Map(lines.map(leg => [leg.lineId ?? leg.legId, {
      leg, available: BigInt(leg.amountMinor) * (credit ? -1n : 1n), tags: new Set<string>(), removed: [] as HoldSlice[],
    }]));
    for (const slice of slices) {
      fields(slice, ["legId", "tag", "amountMinor"]);
      const { legId, tag, amountMinor } = slice;
      const target = legs.get(id(legId));
      check(target && !target.tags.has(text(tag, "tag")), "hold key");
      target.tags.add(tag);
      target.available -= integer(amountMinor, "hold", true);
      check(target.available >= 0n, "hold amount");
      if (credit) {
        target.removed.push({ tag, amountMinor });
        target.leg.extinguishHolds = target.removed;
      } else holds.push({ action: "hold", agreementId, claimId: doc.id, legId, tag, amountMinor });
    }
  }
  return { claim, holds, subtotal, extra, total };
}
