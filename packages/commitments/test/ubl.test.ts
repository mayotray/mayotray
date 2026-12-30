import { describe, expect, it } from "vitest";
import { loadCommitmentsWasm } from "@mayotray/commitments/node";
import {
  exportUblCreditNote, exportUblInvoice, exportUblOrder, exportUblReceiptAdvice, importUbl, importUblCreditNote,
  importUblInvoice, importUblOrder, importUblReceiptAdvice, UblError, type UblErrorCode,
} from "@mayotray/commitments/ubl";
import { documents, order, scale, ublPurchase } from "./purchase.js";

const po = documents[0]!, receipt = documents[1]!, invoice = documents[2]!, credit = documents[3]!;
const refusal = (code: UblErrorCode) => expect.objectContaining({ name: "UblError", code });
const peppol = {
  customizationId: "urn:cen.eu:en16931:2017#compliant#urn:fdc:peppol.eu:2017:poacc:billing:3.0",
  profileId: "urn:fdc:peppol.eu:2017:poacc:billing:01:1.0",
  seller: { id: "mill", endpointId: "7300010000001", endpointSchemeId: "0088", countryCode: "GB", registrationName: "Mill" },
  buyer: { endpointId: "7300010000018", endpointSchemeId: "0088", countryCode: "IE", registrationName: "Buyer" },
  issueDate: "2026-12-01", orderId: "PO-1", currency: "EUR", notSubjectToVatReason: "Not subject to VAT",
  lines: [{ id: "1", lineId: "steel", unitCode: "KGM", qty: "1250", amountMinor: "5000", itemName: "Steel", unitPriceMinor: "4" }],
};
const bisInvoice = { ...peppol, id: "INV-2", dueDate: "2026-12-31", charges: [{ amountMinor: "225", reason: "Freight" }] };
const bisCredit = { ...peppol, id: "CN-2", invoiceId: "INV-2", paymentTerms: "30 days" };

describe("UBL 2.1 commercial evidence", () => {
  it("replays four canonical documents through Wasm and leaves unordered freight unmatched", () => {
    const wasm = loadCommitmentsWasm();
    const result = ublPurchase(wasm);
    expect(result.xml).toEqual(documents);
    expect(ublPurchase(wasm, result.xml)).toEqual(result);
    expect(result.state.tx).toBe("4");
    expect(result.state.events.map(e => e.edit.action)).toEqual([
      "offer", "commit", "tender", "tender", "fulfill", "claim", "hold", "hold", "claim",
    ]);
    expect(result.state.events[3]!.edit).toMatchObject({ lines: [{ qty: "-50" }], reason: "Dented <edge> & torn seal" });
    const compliance = { order: true, performance: true, price: true, routing: true, tendered: true };
    expect(result.positions).toMatchObject({
      committedMinor: "5000", closed: true, fulfilled: true, currency: "EUR", counterpartyId: "supplier",
      lines: [{ committed: "1250", tendered: "1250", fulfilled: "1250", claimedQty: "1250", claimedMinor: "5000",
        line: { itemRef: "A<1", unit: "KGM", unitPriceMinor: "4" }, varianceMinor: "0", accrued: "0", compliance }],
    });
    const heldByTag = [{ amountMinor: "225", tag: "unordered" }];
    const [before, after] = result.history;
    expect(before).toMatchObject({ remainingMinor: "5425", unheldMinor: "5000" });
    expect(before!.legs[0]).toMatchObject({ unclaimedPerformance: "-50", compliance: { routing: false, order: false } });
    expect(after).toMatchObject({ remainingMinor: "5225", unheldMinor: "5000", heldByTag, compliance: { order: false },
      legs: [
        { remainingQty: "1250", remainingMinor: "5000", against: [{ fulfillmentId: "RA-1", qty: "1250" }], compliance },
        { legId: "freight", lineId: null, remainingQty: "0", unheldMinor: "0", heldByTag, compliance: { order: false } },
      ] });
    expect(result.exposure).toEqual([{ currency: "EUR", direction: "inbound", backlog: "0", unbilled: "0",
      unearned: "0", unheld: "5000", heldByTag }]);
  });

  it("round-trips Peppol BIS billing references and an explicit outside-VAT breakdown without extensions", () => {
    const xml = exportUblInvoice(bisInvoice, scale);
    const { document, edits } = importUblInvoice(xml, scale);
    expect(document).toEqual(bisInvoice);
    expect(xml).not.toContain("UBLExtensions");
    expect(edits[0].lines[1]).toEqual({ legId: "charge-1", amountMinor: "225", direction: "inbound", qty: "0" });
    const cn = importUblCreditNote(exportUblCreditNote(bisCredit, scale), scale);
    expect(cn.document).toEqual(bisCredit);
    expect(cn.edits[0]).toMatchObject({ credits: "INV-2", lines: [{ lineId: "steel", qty: "-1250", amountMinor: "-5000" }] });
    expect(() => importUbl(xml.replace(">O</cbc:ID>", ">S</cbc:ID>"), scale)).toThrowError(refusal("Unsupported"));
    expect(() => importUbl(xml.replace('TaxableAmount currencyID="EUR">52.25', 'TaxableAmount currencyID="EUR">50.00'), scale))
      .toThrowError(refusal("Mismatch"));
  });

  it("normalizes scoped aliases, default namespaces, CDATA and exact base quantity prices from external XML", () => {
    const xml = `\ufeff<?xml version='1.0' standalone="yes"?>
      <u:Order xmlns:u="urn:oasis:names:specification:ubl:schema:xsd:Order-2"
        xmlns:a="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2"
        xmlns="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2">
        <ID>order-A</ID><IssueDate>2024-02-29</IssueDate><DocumentCurrencyCode>KWD</DocumentCurrencyCode>
        <a:BuyerCustomerParty><a:Party><a:PartyIdentification><ID>shop</ID></a:PartyIdentification></a:Party></a:BuyerCustomerParty>
        <a:SellerSupplierParty><a:Party><EndpointID schemeID='1234'>S&#x26;P</EndpointID></a:Party></a:SellerSupplierParty>
        <a:OrderLine><a:LineItem>
          <ID>3</ID><Quantity unitCode='KGM'>+12.5000</Quantity>
          <a:Price><PriceAmount currencyID='KWD'>50.000</PriceAmount><BaseQuantity unitCode='KGM'>10</BaseQuantity></a:Price>
          <a:Item><Name>box<!-- label --> <![CDATA[<]]>&#51;</Name></a:Item>
        </a:LineItem></a:OrderLine>
      </u:Order>`;
    const options = { quantityScale: 3, currencyDecimals: 3, direction: "outbound" } as const;
    const result = importUblOrder(xml, options);
    expect(result.document.seller.endpointId).toBe("S&P");
    expect(result.edits[0]).toMatchObject({ currency: "KWD", counterpartyId: "shop", lines: [
      { direction: "outbound", itemRef: "box <3", unit: "KGM", qtyOffered: "12500", unitPriceMinor: "5" },
    ] });
    expect(importUblOrder(exportUblOrder(result.document, options), options)).toEqual(result);
  });

  it("keeps reasons separate, excludes zero fulfillments, and stages amount-only credits without routes", () => {
    const input = importUblReceiptAdvice(receipt, scale).document;
    const first = { ...input.lines[0]!, rejectedQty: "1300" };
    const second = { ...first, id: "R2", lineId: "aluminium", rejectReason: "missing seal" };
    const full = exportUblReceiptAdvice({ ...input, lines: [first, second] }, scale);
    expect(importUblReceiptAdvice(full, scale).edits).toMatchObject([
      { action: "tender", lines: [{ qty: "1300" }, { qty: "1300" }] },
      { action: "tender", lines: [{ qty: "-1300" }], reason: first.rejectReason },
      { action: "tender", lines: [{ qty: "-1300" }], reason: second.rejectReason },
    ]);
    const memo = importUblCreditNote(credit.replace(">0.50<", ">0.00<"), scale);
    expect(memo.edits[0].lines[0]).toEqual({ lineId: "steel", qty: "0", amountMinor: "-200",
      extinguishHolds: [{ tag: "disputed", amountMinor: "200" }] });
  });

  it("checks order and line identity where the native downstream edits carry neither units nor currency", () => {
    for (const xml of [receipt.replaceAll("KGM", "C62"), invoice.replaceAll("EUR", "USD"),
      credit.replace("PO-1", "PO-2"), invoice.replace("supplier", "other"), receipt.replace("steel", "missing"),
      invoice.replace("</cac:Item>", "<cac:SellersItemIdentification><cbc:ID>B</cbc:ID></cac:SellersItemIdentification></cac:Item>")]) {
      expect(() => importUbl(xml, { ...scale, order })).toThrowError(refusal("Mismatch"));
    }
    expect(() => importUblInvoice(credit, scale)).toThrowError(refusal("Mismatch"));
    expect(() => importUbl(receipt.replace(">0.50<", ">13.01<"), scale)).toThrowError(refusal("InvalidDocument"));
    expect(() => importUbl(invoice.replace(">freight</cbc:ID><cbc:Charge", ">steel</cbc:ID><cbc:Charge"), scale))
      .toThrowError(refusal("InvalidDocument"));
    expect(() => importUbl(invoice.replace(">true<", ">false<"), scale)).toThrowError(refusal("Unsupported"));
    expect(() => importUbl(invoice.replace(">54.25<", ">54.24<"), scale)).toThrowError(refusal("Mismatch"));
    expect(() => importUbl(invoice.replace('Amount currencyID="EUR">2.00', 'Amount currencyID="EUR">52.01'), scale))
      .toThrowError(refusal("InvalidDocument"));
    expect(() => importUbl(credit.replace("INV-1", "CN-1"), scale)).toThrowError(refusal("InvalidDocument"));
  });
});

describe("bounded XML and decimal boundary", () => {
  it("escapes text and attributes once and preserves whitespace and supplementary characters", () => {
    const payload = `&lt;&#65;\t\r\né🧾 "'/><cbc:ID>evil</cbc:ID>`;
    const doc = { ...order, note: payload, seller: { id: payload, schemeId: payload } };
    const xml = exportUblOrder(doc, scale);
    expect(xml).not.toContain("<cbc:ID>evil");
    expect(importUblOrder(xml, scale).document).toEqual(doc);
    for (const note of ["\u0000", "\ud800", "\udc00", "\uffff", "🧾".repeat(257)]) {
      expect(() => exportUblOrder({ ...order, note })).toThrow(UblError);
    }
  });

  it("rejects DTDs and entity definitions before any resolution", () => {
    for (const declaration of ["<!DOCTYPE Order>", '<!ENTITY other "1">', '<!DOCTYPE Order SYSTEM "unavailable">']) {
      expect(() => importUbl(po.replace("<Order ", `${declaration}<Order `), scale)).toThrowError(refusal("UnsafeXml"));
    }
  });

  it("refuses syntax errors, namespace shadowing, duplicate fields and unsupported economic adjustments", () => {
    const invalid = [
      po.replace("Order-2", "Invoice-2"), po.replace("xmlns:cbc", "xmlns:other"), po.replace("<cbc:ID>", "<cbc:ID xmlns:cbc='x'>"),
      po.replace("</cbc:ID>", "</ID>"), po.replace("cbc:Quantity ", "cbc:Quantity unitCode='KGM' "),
      po.replace("unitCode=", "unitCode=1"), po.replace("UTF-8", "UTF-16"), po.replace("KGM\"", "KGM\"a='x'"),
      po.replace("PO-1", "<!--a--b-->"), po.replace("PO-1", "order]]>"), po.replace("PO-1", "<cac:Party/>"),
      po.replace("<cbc:ID>", "<cbc:ID>old</cbc:ID><cbc:ID>"), po.replace("<cbc:ID>", "<?unsupported?><cbc:ID>"),
      po.replace("2026-12-01", "2026-02-29"), po + "<Order/>", " " + po, po.slice(0, -1), po + "garbage",
      invoice.replace("<cac:LegalMonetaryTotal>", "<cac:WithholdingTaxTotal/><cac:LegalMonetaryTotal>"),
      ...["&#0;", "&#xD800;", "&#x110000;", "&unknown;", "&amp", "&", "&#x;", "&#-1;"].map(s => po.replace("Mill", s)),
    ];
    for (const xml of invalid) expect(() => importUbl(xml, scale)).toThrow(UblError);
  });

  it("caps input, depth, attributes, elements, lines, and per-receipt edit expansion", () => {
    const nested = "<cac:Party>".repeat(32);
    const attributes = Array.from({ length: 33 }, (_, i) => ` a${i}=""`).join("");
    for (const xml of [" ".repeat(2097153), po.replace("<cbc:ID>", nested), po.replace("<Order", `<Order${attributes}`),
      po.replace("<cbc:ID>", "<cbc:ID/>".repeat(32768)), po.replace("Mill", "A".repeat(1025))]) {
      expect(() => importUbl(xml, scale)).toThrowError(refusal("LimitExceeded"));
    }
    expect(() => exportUblOrder({ ...order, lines: Array(1025).fill(order.lines[0]) })).toThrowError(refusal("LimitExceeded"));
    const doc = importUblReceiptAdvice(receipt, scale).document;
    const lines = Array.from({ length: 127 }, (_, i) => ({ ...doc.lines[0]!, id: `r${i}`, lineId: `L${i}` }));
    expect(() => exportUblReceiptAdvice({ ...doc, lines })).toThrowError(refusal("LimitExceeded"));
  });

  it("handles every decimal scale, values beyond safe integers, and the exact signed i64 ceiling", () => {
    const max = "9223372036854775807";
    for (let quantityScale = 0; quantityScale <= 18; quantityScale++) {
      const opts = { quantityScale, currencyDecimals: 18 - quantityScale };
      for (const [qtyOffered, unitPriceMinor] of [[max, "1"], ["1", max], ["9007199254740993", "101"]] as const) {
        const doc = { ...order, lines: [{ ...order.lines[0]!, qtyOffered, unitPriceMinor }] };
        expect(importUblOrder(exportUblOrder(doc, opts), opts).document).toEqual(doc);
      }
    }
    for (const options of [{ currencyDecimals: -1 }, { quantityScale: 19 }, { quantityScale: 1.2 }]) {
      expect(() => importUbl(po, options)).toThrowError(refusal("InvalidOptions"));
    }
    for (const value of ["1e1", "NaN", "1,000", "--1", "-1", ".", "1".repeat(65)]) {
      expect(() => importUbl(po.replace(">12.50<", `>${value}<`), scale)).toThrowError(refusal("InvalidDecimal"));
    }
    for (const xml of [po.replace(">12.50<", ">12.501<"), po.replace(">4.00<", ">4.01<")]) {
      expect(() => importUbl(xml, scale)).toThrowError(refusal("Inexact"));
    }
    expect(() => importUbl(po.replace(">12.50<", ">92233720368547758.08<"), scale)).toThrowError(refusal("Overflow"));
    expect(() => exportUblOrder({ ...order, lines: [{ ...order.lines[0]!, qtyOffered: max }] })).toThrowError(refusal("Overflow"));
  });
});
