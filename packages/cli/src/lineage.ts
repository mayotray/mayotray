import { canonical, CutCatalog, OutcomeDag, UseLog, type CommitPin, type OutcomeNode, type Use } from "@mayotray/host";
import { createLink, linkWasmUrl, type CutMember, type LinkRegistry, type LinkSpec } from "@mayotray/link";
import { digest, requireDomain, requireInput, wasm, type Report, type Row } from "./contract.js";
import type { Proof } from "./history.js";

type RecordUse = { id: string; use: Use; output?: unknown };
type RecordOutcome = { id: string; node: OutcomeNode; delta?: unknown };
export type Evidence = {
  cut?: Proof | { schema?: "mayotray.cli.cut/1"; state: LinkRegistry; members: CutMember[] };
  uses?: RecordUse[];
  outcomes?: RecordOutcome[];
};

async function readUses(records: RecordUse[]) {
  const log = new UseLog({
    async append() { return false; },
    async get() { return null; },
    async *entries() { for (const { id, use } of records) yield [id, canonical(use)] as const; },
  });
  const uses = new Map<string, Use>();
  let inputs = 0;
  for await (const { id, record } of log.entries()) {
    requireDomain(record.schema === "mayotray.use/1" && !uses.has(id), "Invalid Use record");
    inputs += record.inputPins.length;
    requireDomain(inputs <= 1024, "Too many Use inputs");
    uses.set(id, record);
  }
  return uses;
}

function predecessor(use: Use, records: Map<string, Use>) {
  if (use.supersedes === null) return;
  const prior = records.get(use.supersedes);
  requireDomain(prior && prior.report === use.report && canonical(prior.inputPins) === canonical(use.inputPins),
    "Use predecessor mismatch");
}

export async function verifyUses(records: RecordUse[], ids: string[], pins: CommitPin[]) {
  const uses = await readUses(records);
  requireDomain(Array.isArray(ids) && ids.length === uses.size && new Set(ids).size === ids.length &&
    ids.every(id => uses.has(id)), "Use ID mismatch");
  const trusted = new Map<string, string>();
  for (const pin of pins) {
    const key = canonical([pin.doc, pin.tx]), value = canonical(pin);
    requireDomain(!trusted.has(key) || trusted.get(key) === value, "Conflicting input pins");
    trusted.set(key, value);
  }
  const items: Row[] = [];
  for (const record of records) {
    const { id, use } = record;
    requireDomain(use.inputPins.every(pin => trusted.get(canonical([pin.doc, pin.tx])) === canonical(pin)),
      "Use input pin mismatch");
    requireDomain("output" in record, "Use output unavailable");
    requireDomain(digest(record.output) === use.outputDigest, "Use output mismatch");
    predecessor(use, uses);
    items.push({ grade: "use", id, report: use.report, inputs: use.inputPins.length, outputDigest: use.outputDigest });
  }
  return items;
}

export async function impact({ cut, uses = [] }: Evidence, target: string): Promise<Report> {
  const downstream = new Map<string, Set<string>>();
  for (const link of cut?.state.links ?? []) {
    if (!link.enabled) continue;
    if (!downstream.has(link.source.doc)) downstream.set(link.source.doc, new Set());
    downstream.get(link.source.doc)!.add(link.target.doc);
  }
  const reached = new Set([target]);
  const items: Row[] = [];
  for (const doc of reached) {
    for (const next of downstream.get(doc) ?? []) {
      if (reached.has(next)) continue;
      reached.add(next);
      items.push({ doc: next, from: doc });
    }
  }
  let artifacts = 0;
  for (const [id, record] of await readUses(uses)) {
    if (record.builds.includes(target) || record.inputPins.some(p => reached.has(p.doc) ||
        [p.commitDigest, p.stateDigest, p.buildDigest].includes(target))) {
      artifacts++;
      items.push({ id, report: record.report, outputDigest: record.outputDigest });
    }
  }
  return { summary: `brain · potential impact of ${target}`, digest: digest({ cut: cut ?? null, uses }),
    counts: { documents: reached.size - 1, artifacts }, items };
}

async function outcomeEdges(records: RecordOutcome[], root: string, items: Row[]) {
  const nodes = new Map<string, string>();
  const deltas = new Map<string, string>();
  for (const record of records) {
    const { id, node } = record;
    requireDomain(!nodes.has(id), "Duplicate outcome");
    nodes.set(id, canonical(node));
    if ("delta" in record) {
      requireDomain(digest(record.delta) === node.deltaSliceDigest, "CorruptDelta");
      deltas.set(node.deltaSliceDigest, canonical(record.delta));
    }
  }
  const dag = new OutcomeDag({
    async get(kind, id) { return (kind === "node" ? nodes : deltas).get(id) ?? null; },
    async put() { throw new Error("Read only"); },
    async deleteDelta() { return false; },
  });
  const { path } = await dag.lineage(root);
  const winners = new Set(path);
  const pending = new Set([root]);
  for (const id of pending) {
    const node = await dag.get(id);
    const { name, inputCut, outputCut, promoted, chosen, score, deltaSliceDigest } = node;
    items.push({ kind: "outcome", id, name, inputCut, outputCut, promoted, score, deltaSliceDigest,
      retained: deltas.has(deltaSliceDigest), winner: winners.has(id) });
    for (const child of node.children) {
      const candidate = await dag.get(child);
      requireDomain(candidate.inputCut === inputCut && (child !== chosen ||
        (candidate.outputCut === outputCut && candidate.promoted === promoted && candidate.score === score &&
          candidate.deltaSliceDigest === deltaSliceDigest)), "InvalidPromotion");
      pending.add(child);
      items.push({ kind: "candidate", parent: id, child, chosen: child === chosen });
    }
  }
  return dag.get(root);
}

export async function lineage({ cut, uses = [], outcomes = [] }: Evidence, target: string): Promise<Report> {
  requireInput(cut || uses.length || outcomes.length, "Supply a Cut, Use records or Outcomes");
  const items: Row[] = [];
  const records = await readUses(uses);
  const members = new Map(cut?.members.map(member => [member.doc, member]));
  function matches(pin: CommitPin) {
    const member = members.get(pin.doc);
    if (!member) return false;
    return "digest" in member ? member.tx === pin.tx && member.digest === pin.stateDigest :
      canonical(member) === canonical(pin);
  }
  const docs = new Set<string>();
  const upstream = new Map<string, LinkSpec[]>();
  const cursors = new Map(cut?.state.cursors.map(cursor => [cursor.linkId, cursor]));
  for (const link of cut?.state.links ?? []) {
    if (!link.enabled) continue;
    if (!upstream.has(link.target.doc)) upstream.set(link.target.doc, []);
    upstream.get(link.target.doc)!.push(link);
  }
  const selected = new Set<string>();
  if (outcomes.some(record => record.id === target)) {
    const root = await outcomeEdges(outcomes, target, items);
    if (cut && [root.inputCut, root.outputCut].includes(digest(cut))) {
      for (const member of cut.members) docs.add(member.doc);
      for (const [id, use] of records) if (use.inputPins.some(matches)) selected.add(id);
    }
  } else if (records.has(target)) {
    selected.add(target);
  } else {
    docs.add(target);
    for (const [id, use] of records) if (use.inputPins.some(pin => pin.doc === target)) selected.add(id);
  }
  for (const id of selected) {
    const use = records.get(id);
    requireDomain(use, "Use predecessor unavailable");
    predecessor(use, records);
    items.push({ kind: "use", id, report: use.report, outputDigest: use.outputDigest, supersedes: use.supersedes });
    if (use.supersedes !== null) selected.add(use.supersedes);
    for (const pin of use.inputPins) {
      const cutMatch = matches(pin);
      items.push({ kind: "input", id, pin, cutMatch });
      if (cutMatch) docs.add(pin.doc);
    }
  }
  for (const doc of docs) {
    const member = members.get(doc);
    if (member) items.push({ kind: "member", member });
    for (const link of upstream.get(doc) ?? []) {
      items.push({ kind: "binding", ...link, cursor: cursors.get(link.id) ?? null });
      docs.add(link.source.doc);
    }
  }
  requireDomain(items.length, "Lineage unavailable");
  if (cut && docs.size) {
    if (!("digest" in cut.members[0]!)) {
      await new CutCatalog().bind("cli", "lineage", { assurance: "captured", members: cut.members as CommitPin[] });
    }
    const at = cut.members.map(m => "digest" in m ? m : { doc: m.doc, tx: m.tx, digest: m.stateDigest });
    const check = createLink(wasm(linkWasmUrl)).checkCut({ state: cut.state, members: at });
    items.push({ kind: "cut", cutDigest: digest(cut), ...check });
  }
  return { summary: "brain · supplied lineage (not externally pinned)", items, digest: digest(items) };
}
