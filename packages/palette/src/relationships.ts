import { canonical, HostError } from "@mayotray/host";
import { keyOf, type Match, type Period } from "./recall.js";

type Named = { doc: string; element: { named?: { namespace: string; key: string } } | object };
type Edge = { id: string; enabled: boolean; source: Named; target: Named };
export type Customer = { customer: string; evidence: { highlight: Match; linkIds: string[] }[] };

/** Traverse one declared target → customer relation from an authorized Link registry at a chosen cut. */
export function groupByCustomer(matches: readonly Match[], linksFrom: (doc: string) => readonly Edge[],
  customerDoc: string, limit = 10000) {
  const index = new Map<string, Map<string, string[]>>();
  const groups = new Map<string, Customer>();
  const unresolved: Match[] = [];
  for (const doc of new Set(matches.map(m => m.source))) {
    for (const edge of linksFrom(doc)) {
      if (--limit < 0) throw new HostError("LimitExceeded");
      if (!edge.enabled || edge.source.doc !== doc || edge.target.doc !== customerDoc) continue;
      const from = edge.source.element, to = edge.target.element;
      if (!("named" in from) || from.named?.namespace !== "target" ||
          !("named" in to) || to.named?.namespace !== "customer") continue;
      const key = keyOf({ source: doc, id: from.named.key });
      const customers = index.get(key) ?? new Map<string, string[]>();
      const ids = customers.get(to.named.key) ?? [];
      ids.push(edge.id);
      customers.set(to.named.key, ids);
      index.set(key, customers);
    }
  }
  for (const highlight of matches) {
    const paths = index.get(keyOf(highlight));
    if (!paths || paths.size !== 1) { unresolved.push(highlight); continue; }
    for (const [customer, linkIds] of paths) {
      const group = groups.get(customer) ?? { customer, evidence: [] as Customer["evidence"] };
      group.evidence.push({ highlight, linkIds });
      groups.set(customer, group);
    }
  }
  return { groups: [...groups.values()], unresolved };
}

export type Invoice = { id: string; customer: string; currency: string; openMinor: string };
export type Investigation = {
  asOfMs: string; renewalPeriod: Period;
  invoices: Invoice[];
  renewals: { customer: string; atMs: string }[];
  calls: { customer: string; atMs: string }[];
  callCoverage: ReadonlyMap<string, Period>;
};

function ms(value: string) {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]{0,19})$/.test(value)) throw new HostError("InvalidRequest");
  return BigInt(value);
}

/** Invoices and renewals are caller-authorized snapshots as of asOfMs. Never sum different currencies. */
export function investigate(groups: readonly Customer[], input: Investigation) {
  const invoices = new Map<string, Invoice>();
  const now = ms(input.asOfMs), start = ms(input.renewalPeriod.startMs), end = ms(input.renewalPeriod.endMs);
  if (start >= end) throw new HostError("InvalidRequest");
  for (const invoice of input.invoices) {
    if (!invoice.id || !invoice.customer || !invoice.currency) throw new HostError("InvalidInvoice");
    const previous = invoices.get(invoice.id);
    if (previous && canonical(previous) !== canonical(invoice)) throw new HostError("InvoiceConflict");
    invoices.set(invoice.id, invoice);
  }
  const matches = [], incomplete = [], called = [];
  const seen = new Set<string>();
  for (const group of groups) {
    const { customer } = group;
    if (seen.has(customer)) throw new HostError("DuplicateCustomer");
    seen.add(customer);
    const evidence = group.evidence.flatMap(({ highlight: { source, id, evidence }, linkIds }) => {
      const events = evidence.filter(e => ms(e.recordedAtMs) <= now && ms(e.occurredAtMs) <= now);
      return events.length ? [{ highlight: { source, id, evidence: events }, linkIds }] : [];
    });
    const flags = evidence.flatMap(e => e.highlight.evidence);
    if (!flags.length) continue;
    const cutoff = flags.map(e => ms(e.occurredAtMs)).reduce((a, b) => a > b ? a : b);
    const dates = new Set(input.renewals.filter(r => r.customer === customer && ms(r.atMs) >= start && ms(r.atMs) < end)
      .map(r => r.atMs));
    if (!dates.size) continue;
    const balances = new Map<string, bigint>();
    const invoiceIds: string[] = [];
    for (const invoice of invoices.values()) {
      if (customer !== invoice.customer || !ms(invoice.openMinor)) continue;
      balances.set(invoice.currency, (balances.get(invoice.currency) ?? 0n) + ms(invoice.openMinor));
      invoiceIds.push(invoice.id);
    }
    if (!balances.size) continue;
    const row = { customer, evidence, cutoffMs: String(cutoff), renewalDates: [...dates], invoiceIds,
      balances: [...balances].map(([currency, sum]) => ({ currency, openMinor: String(sum) })) };
    const interval = input.callCoverage.get(customer);
    if (input.calls.some(c => c.customer === customer && ms(c.atMs) > cutoff && ms(c.atMs) <= now)) called.push(row);
    else if (!interval || ms(interval.startMs) > cutoff || ms(interval.endMs) <= now) incomplete.push(row);
    else matches.push(row);
  }
  return { matches, incomplete, called };
}
