import { canonical } from "@mayotray/host";
import { bill, createCommitments, creditMemo, inspectAccept, inspectReject, placeHold, receive, releaseHold,
  type WasmSource } from "@mayotray/commitments";
import { exportUblCreditNote, exportUblInvoice, exportUblOrder, exportUblReceiptAdvice, importUbl,
  type UblImport, type UblOptions } from "@mayotray/commitments/ubl";
import { createLedger } from "@mayotray/ledger";

export const ctx = { clockMs: "100", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
export const line = { lineId: "a", direction: "inbound", itemRef: "bolt", unit: "ea", qtyOffered: "100", unitPriceMinor: "20" } as const;
export const key = { agreementId: "po" };
export const offer = { action: "offer", ...key, counterpartyId: "vendor", currency: "USD", lines: [line] } as const;
export const commit = { action: "commit", ...key } as const;
export const receipt = inspectAccept({ ...key, id: "first", lines: [{ lineId: "a", qty: "60" }] })[0];
export const replacement = inspectAccept({ ...key, id: "replacement", lines: [{ lineId: "a", qty: "40" }] })[0];
export const invoice = bill({ ...key, id: "bill", lines: [{ lineId: "a", qty: "100", amountMinor: "2200",
  against: [{ fulfillmentId: receipt.id, qty: "60" }, { fulfillmentId: replacement.id, qty: "40" }] }] })[0];
const hold = { ...key, legId: "a", claimId: invoice.id, tag: "dispute", amountMinor: "200" };
export const credit = creditMemo({ ...key, id: "credit", credits: invoice.id, lines: [{ lineId: "a", qty: "0",
  amountMinor: "200", extinguishHolds: [{ tag: hold.tag, amountMinor: "200" }] }] })[0];

export async function purchase(wasm: WasmSource, ledgerWasm: WasmSource) {
  const kit = createCommitments({ wasm });
  const ledger = createLedger({ wasm: ledgerWasm });
  const proposed = kit.apply({ ...kit.init({ ctx }), baseTx: "0", ctx, edits: [
    { ...offer, lines: [{ ...line, qtyOffered: "90" }] }, { ...offer, validUntilMs: "150" },
  ] });
  const partial = kit.apply({ state: proposed.state, baseTx: "1", ctx, edits: [
    commit, ...receive({ ...key, lines: [{ lineId: "a", qty: "70" }] }), receipt,
    ...inspectReject({ ...key, lines: [{ lineId: "a", qty: "10" }], reason: "damaged" }),
  ] });
  const invoiced = kit.apply({ state: partial.state, baseTx: "2", ctx, edits: [
    replacement, invoice, ...placeHold(hold), ...placeHold({ ...hold, tag: "retention" }),
  ] });
  const { state, diff } = kit.apply({ state: invoiced.state, baseTx: "3", ctx, edits: [
    credit, ...releaseHold({ ...hold, tag: "retention", amountMinor: "100" }),
  ] });
  const movements = [invoice, credit].map(({ id }) => kit.toLedgerMovements({ state,
    eventIndex: state.events.findIndex(({ edit }) => edit.action === "claim" && edit.id === id),
  }).find(row => row.toStage === "claimed")!);
  const posts = movements.map(({ currency, valueMinor, varianceMinor }, i) => {
    const amount = BigInt(valueMinor) + BigInt(varianceMinor);
    const posting = (accountId: string, n: bigint) => ({
      currency, accountId, amount: String(n < 0n ? -n : n), side: n < 0n ? "credit" as const : "debit" as const,
    });
    return { op: "post" as const, id: i ? credit.id : invoice.id, date: "2026-01-31", lines: [
      posting("cost", BigInt(valueMinor)), posting("variance", BigInt(varianceMinor)), posting("control", -amount),
    ].filter(p => p.amount !== "0") };
  });
  const journal = ledger.apply({ ...ledger.init({ ctx }), ctx, baseTx: "0", edits: [
    { op: "createAccount", id: "cost", kind: "expense", currency: "USD" },
    { op: "createAccount", id: "control", kind: "liability", currency: "USD" },
    { op: "createAccount", id: "variance", kind: "expense", currency: "USD" }, ...posts,
  ] });
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical(state)));
  return {
    state, diff, digest: Array.from(new Uint8Array(digest)), movements, trial: ledger.trialBalance({ state: journal.state }),
    ubl: ublPurchase(wasm),
    current: kit.positions({ state, ...key }), partial: kit.positions({ state: partial.state, ...key }),
    exposure: kit.exposure({ state }), prior: kit.standing({ state: invoiced.state, claimId: invoice.id }),
    standing: kit.standing({ state, claimId: invoice.id }),
  };
}

export const scale = { quantityScale: 2, currencyDecimals: 2 };
const parties = {
  buyer: { id: "buyer" }, seller: { id: "supplier", schemeId: "0088", name: "Mill & Co" },
  issueDate: "2026-12-01",
};
const goods = { lineId: "steel", unitCode: "KGM" };
export const order = { ...parties, currency: "EUR", id: "PO-1", lines: [
  { ...goods, itemRef: "A<1", qtyOffered: "1250", unitPriceMinor: "4" },
] };
const dispute = { legId: "steel", tag: "disputed", amountMinor: "200" };
const freight = { legId: "freight", tag: "unordered", amountMinor: "225" };
const billing = { ...parties, currency: order.currency, orderId: order.id, receiptId: "RA-1" };
export const documents = [
  exportUblOrder(order, scale),
  exportUblReceiptAdvice({ ...parties, orderId: order.id, id: billing.receiptId, lines: [
    { ...goods, id: "R1", receivedQty: "1300", rejectedQty: "50", rejectReason: "Dented <edge> & torn seal" },
  ] }, scale),
  exportUblInvoice({ ...billing, id: "INV-1",
    lines: [{ ...goods, id: "I1", qty: "1300", amountMinor: "5200", unitPriceMinor: "4", itemName: "Steel" }],
    charges: [{ legId: freight.legId, amountMinor: freight.amountMinor, reason: "Freight" }], holds: [dispute, freight],
  }, scale),
  exportUblCreditNote({ ...billing, id: "CN-1", invoiceId: "INV-1",
    lines: [{ ...goods, id: "C1", qty: "50", amountMinor: "200" }], extinguishHolds: [dispute],
  }, scale),
];

function emit(input: UblImport) {
  switch (input.kind) {
    case "Order": return exportUblOrder(input.document, scale);
    case "ReceiptAdvice": return exportUblReceiptAdvice(input.document, scale);
    case "Invoice": return exportUblInvoice(input.document, scale);
    case "CreditNote": return exportUblCreditNote(input.document, scale);
  }
}

export function ublPurchase(wasm: WasmSource, input = documents) {
  const kit = createCommitments({ wasm });
  let { state } = kit.init({ ctx });
  const xml: string[] = [];
  const history = [];
  let options: UblOptions = scale;
  for (const source of input) {
    const result = importUbl(source, options);
    if (result.kind === "Order") options = { ...scale, order: result.document };
    state = kit.apply({ state, baseTx: state.tx, ctx, edits: result.edits }).state;
    if (result.kind === "Invoice" || result.kind === "CreditNote") {
      history.push(kit.standing({ state, claimId: "INV-1" }));
    }
    xml.push(emit(result));
  }
  return { state, xml, history, positions: kit.positions({ state, agreementId: order.id }), exposure: kit.exposure({ state }) };
}
