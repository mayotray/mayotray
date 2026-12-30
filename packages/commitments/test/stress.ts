import { bill, creditMemo, inspectAccept, inspectReject, receive, returnGoods,
  type CommitmentsClient, type Edit, type Line } from "@mayotray/commitments";

export function stress(kit: CommitmentsClient) {
  const ctx = { clockMs: "1", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
  const edits: Edit[] = [];
  for (const currency of ["USD", "EUR"]) {
    const agreementId = `order-${currency}`;
    const lines: Line[] = Array.from({ length: 500 }, (_, i) => ({
      itemRef: "bolt", unit: "ea", lineId: `line-${i}`, direction: currency === "USD" ? "inbound" : "outbound",
      qtyOffered: String(100 + i), unitPriceMinor: String(i + (currency === "USD" ? 7 : 11)),
    }));
    const quantities = (fn: (i: number) => number) => lines.map(({ lineId }, i) => ({ lineId, qty: String(fn(i)) }));
    const charges = (fn: (i: number) => number) => lines.map(({ lineId, unitPriceMinor }, i) => ({
      lineId, qty: String(fn(i)), amountMinor: String(BigInt(fn(i)) * BigInt(unitPriceMinor)),
    }));
    const id = `receipt-${currency}`, claimId = `invoice-${currency}`;
    edits.push({ action: "offer", agreementId, counterpartyId: "vendor", currency, lines }, { action: "commit", agreementId },
      ...receive({ agreementId, lines: quantities(i => i + 75) }),
      ...inspectAccept({ id, agreementId, lines: quantities(i => i + 60) }),
      ...inspectReject({ agreementId, lines: quantities(() => 15) }),
      ...returnGoods({ agreementId, id: `return-${currency}`, reverses: id, lines: quantities(() => 3) }),
      ...bill({ agreementId, id: claimId, lines: charges(i => i + 40) }),
      ...creditMemo({ agreementId, id: `credit-${currency}`, credits: claimId, lines: charges(() => 2) }));
  }
  const { state } = kit.apply({ ...kit.init({ ctx }), baseTx: "0", ctx, edits });
  return {
    exposure: kit.exposure({ state }),
    balances: ["EUR", "USD"].map(currency => kit.positions({ state, agreementId: `order-${currency}` }).lines),
    state,
  };
}
