import { billing, decimal, factor, orderEdits, receiptEdits, scales } from "./ubl-model.js";
import type {
  Scales, UblBillingLine, UblCharge, UblCreditNote, UblHold, UblImport, UblInvoice, UblOptions, UblOrder,
  UblOrderLine, UblParty, UblReceiptAdvice, UblReceiptLine,
} from "./ubl-model.js";
import { check, parseXml, type Element } from "./ubl-xml.js";

export { exportUblOrder, exportUblReceiptAdvice, exportUblInvoice, exportUblCreditNote } from "./ubl-emit.js";
export { UblError, type UblErrorCode } from "./ubl-xml.js";
export type {
  UblBillingLine, UblCharge, UblCreditNote, UblDocument, UblHold, UblImport, UblInvoice, UblOptions,
  UblOrder, UblOrderLine, UblParty, UblReceiptAdvice, UblReceiptLine, UblScale,
} from "./ubl-model.js";

function reference(node: Element, key = "cbc:ID") {
  const value = node.take(key).value();
  node.done();
  return value;
}

function header(root: Element) {
  const version = root.maybe("cbc:UBLVersionID")?.value();
  check(version === undefined || version === "2.1", "UBLVersionID", "Unsupported");
  const customizationId = root.maybe("cbc:CustomizationID")?.value();
  const profileId = root.maybe("cbc:ProfileID")?.value();
  const id = root.take("cbc:ID").value();
  const issueDate = root.take("cbc:IssueDate").value();
  const dueDate = root.name === "Invoice" && root.maybe("cbc:DueDate")?.value();
  if (root.name === "Invoice" || root.name === "CreditNote") {
    const type = root.maybe(`cbc:${root.name}TypeCode`)?.value();
    check(type === undefined || type === (root.name === "Invoice" ? "380" : "381"), "type code", "Unsupported");
  }
  const note = root.maybe("cbc:Note")?.value();
  return { id, issueDate, ...(dueDate && { dueDate }), ...(customizationId && { customizationId }),
    ...(profileId && { profileId }), ...(note && { note }) };
}

function party(parent: Element): UblParty {
  const p = parent.take("cac:Party");
  const endpoint = p.maybe("cbc:EndpointID");
  const identity = p.maybe("cac:PartyIdentification");
  const id = identity?.take("cbc:ID");
  const name = p.maybe("cac:PartyName");
  const result: UblParty = {};
  if (endpoint) {
    const scheme = endpoint.attr("schemeID");
    if (scheme !== undefined) result.endpointSchemeId = scheme;
    result.endpointId = endpoint.value();
  }
  if (id) {
    const scheme = id.attr("schemeID");
    if (scheme !== undefined) result.schemeId = scheme;
    result.id = id.value();
  }
  if (name) result.name = reference(name, "cbc:Name");
  const address = p.maybe("cac:PostalAddress");
  if (address) {
    result.countryCode = reference(address.take("cac:Country"), "cbc:IdentificationCode");
    address.done();
  }
  const legal = p.maybe("cac:PartyLegalEntity");
  if (legal) result.registrationName = reference(legal, "cbc:RegistrationName");
  identity?.done();
  p.done();
  parent.done();
  return result;
}

function category(node: Element, breakdown = false) {
  check(node.take("cbc:ID").value() === "O", "VAT category", "Unsupported");
  const reason = breakdown ? node.take("cbc:TaxExemptionReason").value() : undefined;
  check(reference(node.take("cac:TaxScheme")) === "VAT", "tax scheme", "Unsupported");
  node.done();
  return reason;
}

function item(node?: Element, outsideVat = false) {
  const itemName = node?.maybe("cbc:Name")?.value();
  const seller = node?.maybe("cac:SellersItemIdentification");
  if (outsideVat) {
    check(node, "Item");
    category(node.take("cac:ClassifiedTaxCategory"));
  }
  node?.done();
  return { ...(itemName && { itemName }), ...(seller && { itemRef: reference(seller) }) };
}

function quantity(node: Element, scale: Scales, expected?: string) {
  const unitCode = node.attr("unitCode");
  check(unitCode && (!expected || expected === unitCode), "unitCode", "Mismatch");
  return { unitCode, qty: decimal(node.value(), scale.quantityScale, node.name) };
}

function amount(node: Element, currency: string, scale: Scales, divisor = 1n) {
  check(node.attr("currencyID") === currency, `${node.name}/currencyID`, "Mismatch");
  return decimal(node.value(), scale.currencyDecimals, node.name, divisor);
}

function price(node: Element, currency: string, unit: string, scale: Scales) {
  const money = node.take("cbc:PriceAmount");
  const base = node.maybe("cbc:BaseQuantity");
  const divisor = base ? BigInt(quantity(base, scale, unit).qty) : factor(scale.quantityScale);
  node.done();
  return amount(money, currency, scale, divisor);
}

function readOrder(root: Element, scale: Scales): UblImport {
  const meta = header(root);
  const currency = root.take("cbc:DocumentCurrencyCode").value();
  const buyer = party(root.take("cac:BuyerCustomerParty"));
  const seller = party(root.take("cac:SellerSupplierParty"));
  const lines = root.many("cac:OrderLine").map((outer): UblOrderLine => {
    const line = outer.take("cac:LineItem");
    outer.done();
    const lineId = line.take("cbc:ID").value();
    const { qty, unitCode } = quantity(line.take("cbc:Quantity"), scale);
    const extension = line.maybe("cbc:LineExtensionAmount");
    const unitPriceMinor = price(line.take("cac:Price"), currency, unitCode, scale);
    if (extension) check(BigInt(amount(extension, currency, scale)) === BigInt(qty) * BigInt(unitPriceMinor),
      "LineExtensionAmount", "Mismatch");
    const info = item(line.take("cac:Item"));
    line.done();
    return { lineId, unitCode, qtyOffered: qty, unitPriceMinor, ...info };
  });
  root.done();
  const document = { ...meta, currency, buyer, seller, lines };
  return { kind: "Order", document, edits: orderEdits(document, scale.direction) };
}

function readReceipt(root: Element, scale: Scales, order?: UblOrder): UblImport {
  const meta = header(root);
  const orderId = reference(root.take("cac:OrderReference"));
  const buyer = party(root.take("cac:DeliveryCustomerParty"));
  const seller = party(root.take("cac:DespatchSupplierParty"));
  const lines = root.many("cac:ReceiptLine").map((line): UblReceiptLine => {
    const id = line.take("cbc:ID").value();
    const { unitCode, qty } = quantity(line.take("cbc:ReceivedQuantity"), scale);
    const rejected = line.maybe("cbc:RejectedQuantity");
    const rejectReason = line.maybe("cbc:RejectReason")?.value();
    const lineId = reference(line.take("cac:OrderLineReference"), "cbc:LineID");
    line.done();
    return { id, lineId, unitCode, receivedQty: qty, ...(rejectReason && { rejectReason }),
      ...(rejected && { rejectedQty: quantity(rejected, scale, unitCode).qty }) };
  });
  root.done();
  const document: UblReceiptAdvice = { ...meta, orderId, buyer, seller, lines };
  return { kind: "ReceiptAdvice", document, edits: receiptEdits(document, order) };
}

function extension(node: Element, credit: boolean, currency: string, scale: Scales): UblHold[] {
  const ext = node.take("ext:UBLExtension");
  const content = ext.take("ext:ExtensionContent");
  const holds = content.take(credit ? "mt:ExtinguishHolds" : "mt:Holds");
  const slices = holds.many("mt:Slice").map(slice => {
    const legId = slice.take("cbc:ID").value();
    const tag = slice.take("cbc:Note").value();
    const amountMinor = amount(slice.take("cbc:Amount"), currency, scale);
    slice.done();
    return { legId, tag, amountMinor };
  });
  check(slices.length, "holds");
  holds.done();
  content.done();
  ext.done();
  node.done();
  return slices;
}

function readBill(root: Element, scale: Scales, order?: UblOrder): UblImport {
  const credit = root.name === "CreditNote";
  const ext = root.maybe("ext:UBLExtensions");
  const meta = header(root);
  const currency = root.take("cbc:DocumentCurrencyCode").value();
  const buyerReference = root.maybe("cbc:BuyerReference")?.value();
  const orderId = reference(root.take("cac:OrderReference"));
  const original = credit ? root.take("cac:BillingReference") : undefined;
  const receipt = root.maybe("cac:ReceiptDocumentReference");
  const seller = party(root.take("cac:AccountingSupplierParty"));
  const buyer = party(root.take("cac:AccountingCustomerParty"));
  const terms = root.maybe("cac:PaymentTerms");
  const chargeNodes = root.many("cac:AllowanceCharge");
  const tax = root.maybe("cac:TaxTotal");
  let notSubjectToVatReason: string | undefined;
  let taxable: string | undefined;
  if (tax) {
    check(amount(tax.take("cbc:TaxAmount"), currency, scale) === "0", "TaxAmount", "Unsupported");
    const sub = tax.take("cac:TaxSubtotal");
    taxable = amount(sub.take("cbc:TaxableAmount"), currency, scale);
    check(amount(sub.take("cbc:TaxAmount"), currency, scale) === "0", "TaxAmount", "Mismatch");
    notSubjectToVatReason = category(sub.take("cac:TaxCategory"), true);
    sub.done();
    tax.done();
  }
  const charges = chargeNodes.map((node): UblCharge => {
    const legId = node.maybe("cbc:ID")?.value();
    const indicator = node.take("cbc:ChargeIndicator").value();
    check(indicator === "true" || indicator === "1", "ChargeIndicator", "Unsupported");
    const reasonCode = node.maybe("cbc:AllowanceChargeReasonCode")?.value();
    const reason = node.maybe("cbc:AllowanceChargeReason")?.value();
    const amountMinor = amount(node.take("cbc:Amount"), currency, scale);
    if (tax) category(node.take("cac:TaxCategory"));
    node.done();
    return { ...(legId && { legId }), amountMinor, ...(reasonCode && { reasonCode }), ...(reason && { reason }) };
  });
  const totals = root.take("cac:LegalMonetaryTotal");
  const lines = root.many(`cac:${root.name}Line`).map((line): UblBillingLine => {
    const id = line.take("cbc:ID").value();
    const { qty, unitCode } = quantity(line.take(credit ? "cbc:CreditedQuantity" : "cbc:InvoicedQuantity"), scale);
    const amountMinor = amount(line.take("cbc:LineExtensionAmount"), currency, scale);
    const lineId = reference(line.take("cac:OrderLineReference"), "cbc:LineID");
    const info = item(credit ? line.maybe("cac:Item") : line.take("cac:Item"), !!tax);
    const cost = line.maybe("cac:Price");
    line.done();
    return { id, lineId, qty, unitCode, amountMinor, ...info,
      ...(cost && { unitPriceMinor: price(cost, currency, unitCode, scale) }) };
  });
  root.done();
  const common = { ...meta, currency, orderId, buyer, seller, lines,
    ...(buyerReference && { buyerReference }), ...(terms && { paymentTerms: reference(terms, "cbc:Note") }),
    ...(notSubjectToVatReason && { notSubjectToVatReason }),
    ...(receipt && { receiptId: reference(receipt) }), ...(charges.length && { charges }) };
  const slices = ext && extension(ext, credit, currency, scale);
  function project(doc: UblInvoice | UblCreditNote) {
    const result = billing(doc, credit, scale.direction, order);
    const { subtotal, extra, total } = result;
    if (taxable !== undefined) check(BigInt(taxable) === total, "TaxableAmount", "Mismatch");
    for (const [field, expected] of [
      ["LineExtensionAmount", subtotal], ["TaxExclusiveAmount", total], ["TaxInclusiveAmount", total],
      ["AllowanceTotalAmount", 0n], ["ChargeTotalAmount", extra], ["PayableAmount", total],
    ] as const) {
      const node = field === "PayableAmount" ? totals.take(`cbc:${field}`) : totals.maybe(`cbc:${field}`);
      if (node) check(BigInt(amount(node, currency, scale)) === expected, field, "Mismatch");
    }
    totals.done();
    return result;
  }
  if (original) {
    const invoiceId = reference(original.take("cac:InvoiceDocumentReference"));
    original.done();
    const document: UblCreditNote = { ...common, invoiceId, ...(slices && { extinguishHolds: slices }) };
    return { kind: "CreditNote", document, edits: [project(document).claim] };
  }
  const document: UblInvoice = { ...common, ...(slices && { holds: slices }) };
  const { claim, holds } = project(document);
  return { kind: "Invoice", document, edits: [claim, ...holds] };
}

export function importUbl(xml: string, options: UblOptions = {}): UblImport {
  const scale = scales(options);
  const root = parseXml(xml);
  if (root.name === "Order") return readOrder(root, scale);
  if (root.name === "ReceiptAdvice") return readReceipt(root, scale, options.order);
  return readBill(root, scale, options.order);
}

function importer<K extends UblImport["kind"]>(kind: K) {
  return (xml: string, options?: UblOptions): Extract<UblImport, { kind: K }> => {
    const result = importUbl(xml, options);
    check(result.kind === kind, kind, "Mismatch");
    return result as Extract<UblImport, { kind: K }>;
  };
}

export const importUblOrder = importer("Order");
export const importUblReceiptAdvice = importer("ReceiptAdvice");
export const importUblInvoice = importer("Invoice");
export const importUblCreditNote = importer("CreditNote");
