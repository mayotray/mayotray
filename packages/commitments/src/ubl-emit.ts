import { billing, factor, orderEdits, receiptEdits, scales } from "./ubl-model.js";
import type {
  Scales, UblBillingLine, UblCreditNote, UblDocument, UblHold, UblInvoice, UblOrder, UblOrderLine,
  UblParty, UblReceiptAdvice, UblScale,
} from "./ubl-model.js";
import { envelope, escape } from "./ubl-xml.js";

function format(value: string | bigint, digits: number) {
  if (digits === 0) return String(value);
  const s = String(value).padStart(digits + 1, "0");
  return `${s.slice(0, -digits)}.${s.slice(-digits)}`;
}

function basic(name: string, value?: string, attrs = "") {
  return value === undefined ? "" : `<cbc:${name}${attrs}>${escape(value)}</cbc:${name}>`;
}

const group = (name: string, body: string) => `<cac:${name}>${body}</cac:${name}>`;
const reference = (name: string, id: string) => group(name, basic("ID", id));
const orderLine = (lineId: string) => group("OrderLineReference", basic("LineID", lineId));
const scheme = (id?: string) => id === undefined ? "" : ` schemeID="${escape(id)}"`;

function party(name: string, p: UblParty) {
  return group(name, group("Party", basic("EndpointID", p.endpointId, scheme(p.endpointSchemeId)) +
    (p.id ? group("PartyIdentification", basic("ID", p.id, scheme(p.schemeId))) : "") +
    (p.name ? group("PartyName", basic("Name", p.name)) : "") +
    (p.countryCode ? group("PostalAddress", group("Country", basic("IdentificationCode", p.countryCode))) : "") +
    (p.registrationName ? group("PartyLegalEntity", basic("RegistrationName", p.registrationName)) : "")));
}

function header(doc: UblDocument, type?: "Invoice" | "CreditNote") {
  return basic("UBLVersionID", "2.1") + basic("CustomizationID", doc.customizationId) + basic("ProfileID", doc.profileId) +
    basic("ID", doc.id) + basic("IssueDate", doc.issueDate) +
    ("dueDate" in doc ? basic("DueDate", doc.dueDate) : "") +
    (type ? basic(`${type}TypeCode`, type === "Invoice" ? "380" : "381") : "") +
    basic("Note", doc.note) + ("currency" in doc ? basic("DocumentCurrencyCode", doc.currency) : "") +
    ("buyerReference" in doc ? basic("BuyerReference", doc.buyerReference) : "") +
    ("orderId" in doc ? reference("OrderReference", doc.orderId) : "");
}

function category(name: string, reason?: string) {
  return group(name, basic("ID", "O") + basic("TaxExemptionReason", reason) + reference("TaxScheme", "VAT"));
}

function item(line: UblOrderLine | UblBillingLine, outsideVat = false) {
  return group("Item", basic("Name", line.itemName) +
    (line.itemRef ? reference("SellersItemIdentification", line.itemRef) : "") +
    (outsideVat ? category("ClassifiedTaxCategory") : ""));
}

function quantity(name: string, value: string, unit: string, scale: Scales) {
  return basic(name, format(value, scale.quantityScale), ` unitCode="${escape(unit)}"`);
}

function money(currency: string, scale: Scales) {
  const amount = (name: string, value: string | bigint) =>
    basic(name, format(value, scale.currencyDecimals), ` currencyID="${escape(currency)}"`);
  const price = (unitPriceMinor: string) =>
    group("Price", amount("PriceAmount", BigInt(unitPriceMinor) * factor(scale.quantityScale)));
  return { amount, price };
}

export function exportUblOrder(doc: UblOrder, options: UblScale = {}): string {
  const scale = scales(options);
  orderEdits(doc, scale.direction);
  const { amount, price } = money(doc.currency, scale);
  const lines = doc.lines.map(line => group("OrderLine", group("LineItem",
    basic("ID", line.lineId) + quantity("Quantity", line.qtyOffered, line.unitCode, scale) +
    amount("LineExtensionAmount", BigInt(line.qtyOffered) * BigInt(line.unitPriceMinor)) +
    price(line.unitPriceMinor) + item(line)))).join("");
  return envelope("Order", header(doc) + party("BuyerCustomerParty", doc.buyer) +
    party("SellerSupplierParty", doc.seller) + lines, false);
}

export function exportUblReceiptAdvice(doc: UblReceiptAdvice, options: UblScale = {}): string {
  const scale = scales(options);
  receiptEdits(doc);
  const lines = doc.lines.map(line => group("ReceiptLine",
    basic("ID", line.id) + quantity("ReceivedQuantity", line.receivedQty, line.unitCode, scale) +
    (line.rejectedQty ? quantity("RejectedQuantity", line.rejectedQty, line.unitCode, scale) : "") +
    basic("RejectReason", line.rejectReason) + orderLine(line.lineId))).join("");
  return envelope("ReceiptAdvice", header(doc) + party("DeliveryCustomerParty", doc.buyer) +
    party("DespatchSupplierParty", doc.seller) + lines, false);
}

function extension(name: string, holds: readonly UblHold[] | undefined, amount: ReturnType<typeof money>["amount"]) {
  if (!holds?.length) return "";
  const slices = holds.map(slice => `<mt:Slice>${basic("ID", slice.legId)}${basic("Note", slice.tag)}` +
    `${amount("Amount", slice.amountMinor)}</mt:Slice>`).join("");
  return `<ext:UBLExtensions><ext:UBLExtension><ext:ExtensionContent><mt:${name}>${slices}</mt:${name}>` +
    "</ext:ExtensionContent></ext:UBLExtension></ext:UBLExtensions>";
}

function emitBill(doc: UblInvoice | UblCreditNote, credit: boolean, scale: Scales) {
  const { subtotal, extra, total } = billing(doc, credit, scale.direction);
  const kind = credit ? "CreditNote" : "Invoice";
  const { amount, price } = money(doc.currency, scale);
  const ext = "invoiceId" in doc ? extension("ExtinguishHolds", doc.extinguishHolds, amount)
    : extension("Holds", doc.holds, amount);
  const refs = ("invoiceId" in doc ? group("BillingReference", reference("InvoiceDocumentReference", doc.invoiceId)) : "") +
    (doc.receiptId ? reference("ReceiptDocumentReference", doc.receiptId) : "");
  const terms = doc.paymentTerms ? group("PaymentTerms", basic("Note", doc.paymentTerms)) : "";
  const reason = doc.notSubjectToVatReason;
  const charges = (doc.charges ?? []).map(c => group("AllowanceCharge", basic("ID", c.legId) +
    basic("ChargeIndicator", "true") + basic("AllowanceChargeReasonCode", c.reasonCode) +
    basic("AllowanceChargeReason", c.reason) + amount("Amount", c.amountMinor) +
    (reason ? category("TaxCategory") : ""))).join("");
  const tax = reason ? group("TaxTotal", amount("TaxAmount", 0n) +
    group("TaxSubtotal", amount("TaxableAmount", total) + amount("TaxAmount", 0n) + category("TaxCategory", reason))) : "";
  const totals = group("LegalMonetaryTotal", amount("LineExtensionAmount", subtotal) +
    amount("TaxExclusiveAmount", total) + amount("TaxInclusiveAmount", total) +
    (extra ? amount("ChargeTotalAmount", extra) : "") + amount("PayableAmount", total));
  const lines = doc.lines.map(line => group(`${kind}Line`, basic("ID", line.id) +
    quantity(credit ? "CreditedQuantity" : "InvoicedQuantity", line.qty, line.unitCode, scale) +
    amount("LineExtensionAmount", line.amountMinor) + orderLine(line.lineId) + item(line, !!reason) +
    (line.unitPriceMinor ? price(line.unitPriceMinor) : ""))).join("");
  return envelope(kind, ext + header(doc, kind) + refs + party("AccountingSupplierParty", doc.seller) +
    party("AccountingCustomerParty", doc.buyer) + terms + charges + tax + totals + lines, !!ext);
}

export function exportUblInvoice(doc: UblInvoice, options: UblScale = {}): string {
  return emitBill(doc, false, scales(options));
}

export function exportUblCreditNote(doc: UblCreditNote, options: UblScale = {}): string {
  return emitBill(doc, true, scales(options));
}
