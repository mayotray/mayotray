import { canonical } from "@mayotray/host";
import { createDoc, docWasmUrl, type Snapshot as Doc, type Edit as DocEdit } from "@mayotray/doc";
import { createDocxCodec } from "@mayotray/doc/docx";
import { loadDocxWasm } from "@mayotray/doc/docx/node";
import { createGraph, graphWasmUrl, type Snapshot as Graph, type Edit as GraphEdit } from "@mayotray/graph";
import { createLedger, ledgerWasmUrl, type Snapshot as Ledger, type Edit as LedgerEdit } from "@mayotray/ledger";
import { createWorkflow, workflowWasmUrl, type Snapshot as Workflow, type Edit as WorkflowEdit } from "@mayotray/workflow";
import { context, digest, json, preview, requireDomain, requireInput, wasm, type Options, type Report, type Row } from "./contract.js";

function changes<T>(relation: string, before: readonly T[], after: readonly T[], key: (entry: T) => string) {
  const previous = new Map(before.map(item => [key(item), item]));
  const current = new Map(after.map(item => [key(item), item]));
  const items = [];
  for (const id of new Set([...previous.keys(), ...current.keys()])) {
    const a = previous.get(id) ?? null;
    const b = current.get(id) ?? null;
    if (canonical(a) !== canonical(b)) items.push({ relation, id, before: a, after: b });
  }
  return items;
}

export function ledger(state: Ledger, args: Options): Report {
  const kit = createLedger({ wasm: wasm(ledgerWasmUrl) });
  kit.validate({ state });
  const counts = { entries: state.entries.length, accounts: state.accounts.length, locks: state.closes.length,
    reversals: state.entries.filter(e => e.reverses).length };
  const base = { summary: `ledger · tx ${state.tx}`, digest: digest(state), counts };
  if (args.verb === "inspect") return { ...base, items: [...state.closes] };
  if (args.verb === "trace" || args.verb === "impact") {
    const target = args.target!;
    const entry = state.entries.find(e => e.id === target);
    const account = state.accounts.find(a => a.id === target);
    const close = state.closes.find(c => c.through === target);
    requireDomain(account || entry || close, "Unknown account, entry or period");
    if (args.verb === "trace" && account) {
      const { postings, ...explanation } = kit.explainBalance({ state, accountId: target });
      return { ...base, summary: "ledger · balance and postings", items: [explanation, ...postings] };
    }
    const entries = state.entries.filter(e => e.id === entry?.id || e.reverses === target ||
      entry?.reverses === e.id || account && e.lines.some(l => l.accountId === target) ||
      close && e.date <= close.through);
    const accounts = new Set(entries.flatMap(e => e.lines.map(line => line.accountId)));
    if (account) accounts.add(target);
    const items: Row[] = entries.map(entry => ({ entry }));
    if (args.verb === "impact") {
      for (const balance of kit.trialBalance({ state }).rows) {
        if (accounts.has(balance.accountId)) items.push({ balance });
      }
    }
    const first = entries.reduce((date, e) => e.date < date ? e.date : date, "9999-12-31");
    for (const lock of state.closes) if (lock === close || lock.through >= first) items.push({ lock });
    return { ...base, summary: `ledger · structural ${args.verb} ${target}`, items };
  }
  const trial = kit.trialBalance({ state });
  if (args.verb === "preview") {
    const { state: next, diff } = kit.apply({ state: structuredClone(state), baseTx: state.tx, ctx: context,
      edits: [json(args.set!) as LedgerEdit] });
    const projected = kit.trialBalance({ state: next });
    return preview(state, diff, () => ledger(next, { ...args, verb: "audit" }), [
      ...changes("accounts", state.accounts, next.accounts, a => a.id),
      ...changes("entries", state.entries, next.entries, e => e.id),
      ...changes("locks", state.closes, next.closes, c => c.through),
      ...changes("balances", trial.rows, projected.rows, b => b.accountId),
    ]);
  }
  const imbalances = trial.totals.filter(t => t.credits !== t.debits).length;
  return { ...base, items: [...trial.totals], counts: { ...counts, imbalances }, ...(imbalances && { severity: "error" }) };
}

export function docx(bytes: Uint8Array, args: Options): Report {
  requireInput(args.verb === "inspect" || args.verb === "audit", "DOCX supports inspect and audit only");
  const codec = createDocxCodec({ wasm: loadDocxWasm() });
  const { snapshot, losses } = codec.import(bytes, { partial: !!args.partial });
  return { ...doc(snapshot, args), losses: [...losses] };
}

export function doc(state: Doc, args: Options): Report {
  const kit = createDoc({ wasm: wasm(docWasmUrl) });
  kit.validate({ state });
  if (args.verb === "preview") {
    const { state: next, diff } = kit.apply({ state: structuredClone(state), baseTx: state.tx, ctx: context,
      edits: [json(args.set!) as DocEdit] });
    return preview(state, diff, () => doc(next, { ...args, verb: "audit" }), [
      ...changes("root", [state.doc_root], [next.doc_root], () => "root"),
      ...changes("nodes", state.doc_nodes, next.doc_nodes, n => n.id),
      ...changes("slots", state.doc_slots, next.doc_slots, s => s.slotKey),
    ]);
  }
  const base = { summary: `doc · tx ${state.tx}`, digest: digest(state),
    counts: { nodes: state.doc_nodes.length, slots: state.doc_slots.length } };
  if (args.verb === "inspect") return { ...base, items: [...state.doc_slots] };
  if (args.verb === "impact") {
    const items = state.doc_nodes.flatMap(node => node.blocks
      .filter(block => node.id === args.target || block.rows.some(row =>
        row.some(part => part.kind === "slot" && part.slot.slotKey === args.target)))
      .map(block => ({ node: node.id, block: block.id })));
    requireDomain(items.length || state.doc_slots.some(slot => slot.slotKey === args.target) ||
      state.doc_nodes.some(node => node.id === args.target), "Unknown slot or node");
    return { ...base, summary: "doc · structural block references", items };
  }
  const ast = kit.renderResolvedAst({ state });
  const items = ast.nodes.flatMap(node => node.blocks.flatMap(block => block.rows.flatMap(row =>
    row.flatMap(part => part.provenance ? [{ node: node.id, block: block.id, ...part.provenance }] : []))));
  if (args.verb === "trace") {
    const slot = state.doc_slots.find(slot => slot.slotKey === args.target);
    const locations = items.filter(item => item.slotKey === args.target);
    requireDomain(slot || locations.length, "Unknown slot");
    return { ...base, summary: "doc · resolved slot provenance", items: [...(slot ? [{ slot }] : []), ...locations] };
  }
  const fallbacks = items.filter(item => item.fallback).length;
  return { ...base, items, counts: { ...base.counts, fallbacks }, ...(fallbacks && { severity: "warning" }) };
}

export function workflow(state: Workflow, args: Options): Report {
  const kit = createWorkflow({ wasm: wasm(workflowWasmUrl) });
  kit.validate({ state });
  const base = { summary: `workflow · tx ${state.tx}`, digest: digest(state) };
  if (args.verb === "inspect") return { ...base, counts: { states: state.blueprint.states.length,
    transitions: state.blueprint.transitions.length, instances: state.instances.length },
    items: state.instances.map(({ id, state, status }) => ({ id, state, status })) };
  if (args.verb === "trace") {
    const instance = state.instances.find(i => i.id === args.target);
    const transitions = new Map(state.blueprint.transitions.map(t => [t.id, t]));
    const items: Row[] = [];
    for (const { id, state: current, status, requester, log } of instance ? [instance] : state.instances) {
      if (instance) items.push({ id, requester, current, status });
      for (const event of log) if (instance || event.key === args.target) {
        items.push({ id, event, transition: transitions.get(event.transition) });
      }
    }
    requireDomain(items.length, "Unknown instance or event");
    return { ...base, summary: "workflow · recorded events and declared guards", items };
  }
  const atUtc = args.time;
  requireInput(atUtc !== undefined, "Workflow audit, impact and preview require --time UTC");
  const checks = kit.checkSlas({ state, atUtc });
  if (args.verb === "impact") {
    const transition = state.blueprint.transitions.find(t => t.id === args.target);
    const sla = new Map(checks.map(c => [c.id, c]));
    const items = state.instances.filter(i => i.id === args.target || i.state === args.target ||
      i.state === transition?.from || i.log.some(e => e.transition === args.target))
      .map(i => ({ id: i.id, state: i.state, status: i.status, sla: sla.get(i.id) ?? null,
        approvals: i.log.flatMap(event => event.approvals) }));
    requireDomain(items.length || transition || state.blueprint.states.some(s => s.id === args.target),
      "Unknown instance, transition or state");
    return { ...base, summary: "workflow · structural candidates and current SLA", items };
  }
  const breached = new Set(checks.filter(c => c.status === "breached").map(c => c.id));
  if (args.verb === "preview") {
    const { state: next, diff } = kit.apply({ state: structuredClone(state), baseTx: state.tx, ctx: state.ctx,
      edits: [json(args.set!) as WorkflowEdit] });
    return preview(state, diff, () => workflow(next, { ...args, verb: "audit" }),
      changes("instances", state.instances, next.instances, i => i.id));
  }
  const warnings = checks.filter(c => c.status === "warning").length;
  return { ...base, items: checks, counts: { breaches: breached.size, warnings },
    ...(breached.size || warnings ? { severity: breached.size ? "error" : "warning" } : {}) };
}

export function graph(state: Graph, args: Options): Report {
  const kit = createGraph({ wasm: wasm(graphWasmUrl) });
  kit.validate({ state });
  const base = { summary: `graph · tx ${state.tx}`, digest: digest(state) };
  if (args.verb === "impact" || args.verb === "trace") {
    const filter = args.query ? json(args.query) : {};
    requireInput(Object.keys(filter).every(key => key === "edgeKinds") &&
      (!("edgeKinds" in filter) || Array.isArray(filter.edgeKinds) && filter.edgeKinds.every(k => typeof k === "string")),
      "Expected --query {\"edgeKinds\":[...]}");
    const query = { ...filter, state, nodeIds: [args.target!], ...(args.explicitDepth && { maxDepth: args.depth }) };
    if (args.verb === "trace") {
      const { ancestors, roots } = kit.upstreamLineage(query);
      const ids = new Set(roots.map(v => v.nodeId));
      return { ...base, summary: "graph · upstream lineage", counts: { roots: roots.length },
        items: ancestors.map(visit => ({ ...visit, root: ids.has(visit.nodeId) })) };
    }
    const items = kit.blastRadius(query);
    return { ...base, items, counts: { direct: items.filter(v => v.distance === 1).length } };
  }
  if (args.verb === "preview") {
    const { state: next, diff } = kit.apply({ state: structuredClone(state), baseTx: state.tx, ctx: state.ctx,
      edits: [json(args.set!) as GraphEdit] });
    return preview(state, diff, () => graph(next, { ...args, verb: "audit" }),
      [...diff.nodes, ...diff.edges, ...diff.constraints]);
  }
  return { ...base, items: [...state.nodes], counts: { nodes: state.nodes.length, edges: state.edges.length,
    constraints: state.constraints.length } };
}
