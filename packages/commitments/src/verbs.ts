import { CommitmentsError } from "./commitments.js";
import type { Claim, Fulfill, Hold, Tender } from "./types.js";

type Arrival = Omit<Tender, "action">;
type Acceptance = Omit<Fulfill, "action" | "reverses">;
type Return = Acceptance & { reverses: string };
type Invoice = Omit<Claim, "action" | "credits">;
type Credit = Invoice & { credits: string };
type Placement = Omit<Hold, "action">;

function magnitude(value: string, allowZero = false) {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]{0,18})$/.test(value) ||
      (!allowZero && value === "0") || BigInt(value) > 9223372036854775807n) {
    throw new CommitmentsError("InvalidQuantity");
  }
  return value;
}

function signed(value: string, negative: boolean, allowZero = false) {
  magnitude(value, allowZero);
  return negative && value !== "0" ? `-${value}` : value;
}

function tender(input: Arrival, negative: boolean): Tender {
  return { ...input, action: "tender", lines: input.lines.map(line => ({ ...line, qty: signed(line.qty, negative) })) };
}

export function receive(input: Arrival): [Tender] {
  return [tender(input, false)];
}

export function inspectAccept(input: Acceptance): [Fulfill] {
  return [{ ...input, action: "fulfill", lines: input.lines.map(line => ({ ...line, qty: magnitude(line.qty) })) }];
}

export function inspectReject(input: Arrival): [Tender] {
  return [tender(input, true)];
}

export function returnGoods({ id, reverses, ...input }: Return): [Fulfill, Tender] {
  const rejection = tender(input, true);
  return [{ ...input, action: "fulfill", id, reverses, lines: rejection.lines }, rejection];
}

function demand(input: Invoice | Credit, negative: boolean): Claim {
  return {
    ...input, action: "claim",
    lines: input.lines.map(line => {
      const amountMinor = signed(line.amountMinor, negative, true);
      if (line.lineId == null) return { ...line, amountMinor };
      return { ...line, qty: signed(line.qty, negative, true), amountMinor,
        ...(line.against && { against: line.against.map(edge => ({ ...edge, qty: signed(edge.qty, negative) })) }) };
    }),
  };
}

export function invoice(input: Invoice): [Claim] {
  return [demand(input, false)];
}

export const bill = invoice;

export function creditMemo(input: Credit): [Claim] {
  return [demand(input, true)];
}

export function placeHold(input: Placement): [Hold] {
  return [{ ...input, action: "hold", amountMinor: magnitude(input.amountMinor) }];
}

export function releaseHold(input: Placement): [Hold] {
  return [{ ...input, action: "hold", amountMinor: signed(input.amountMinor, true) }];
}
