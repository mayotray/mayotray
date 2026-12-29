import { createBrain } from "@mayotray/brain";
import { loadBrainWasm } from "@mayotray/brain/node";
import { createDiagram, DiagramError } from "@mayotray/diagram";
import { loadDiagramWasm } from "@mayotray/diagram/node";
import { createDoc, DocError } from "@mayotray/doc";
import { loadDocWasm } from "@mayotray/doc/node";
import { createGraph, GraphError } from "@mayotray/graph";
import { loadGraphWasm } from "@mayotray/graph/node";
import { compileBuild, MemoryStorage } from "@mayotray/host";
import { createDurableTable } from "@mayotray/table";
import { loadTableWasm } from "@mayotray/table/node";
import { createVideo, VideoError } from "@mayotray/video";
import { loadVideoWasm } from "@mayotray/video/node";
import { createWorkflow, selectWorkflow, WorkflowError, workflowRef } from "@mayotray/workflow";
import { loadWorkflowWasm } from "@mayotray/workflow/node";
import { durableFixtures } from "./durable-fixtures.mjs";

const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const apply = (sdk, state, edits, context = ctx) => sdk.apply({ state, baseTx: state.tx, ctx: context, edits });
const snapshot = state => ({ kind: "snapshot", snapshot: state });
const request = (state, fields) => ({ source: snapshot(state), limit: 2, skip: 0, ...fields });
const measure = (items, { limit, skip }, key = "rows") => {
  const page = items.slice(skip, skip + limit);
  return { [key]: page, total: items.length, omitted: items.length - page.length };
};
const page = (tx, rows, input) => ({ tx, ...measure(rows, input) });

function domain(ErrorType, evaluate, onRefusal) {
  try {
    return evaluate();
  } catch (error) {
    if (!(error instanceof ErrorType)) throw error;
    return onRefusal({ code: error.code, details: error.details });
  }
}

function report(input, state, ErrorType, evaluate) {
  const output = domain(ErrorType, evaluate, refusal => ({ tx: state.tx, refusal }));
  return { input, output };
}

function audit(state, input, ErrorType, check) {
  const { tx } = state;
  return domain(ErrorType, () => {
    const { clean, findings } = check();
    return { tx, clean, ...measure(findings, input, "findings") };
  }, refusal => ({ tx, clean: false, ...measure([{ kind: "refusal", refusal }], input, "findings") }));
}

const validate = (sdk, state) => {
  sdk.validate({ state });
  return { clean: true, findings: [] };
};

function preview(input, sdk, state, ErrorType, check = validate) {
  return report(input, state, ErrorType, () => {
    const candidate = apply(sdk, state, input.edits, input.ctx);
    return {
      tx: candidate.state.tx,
      diff: candidate.diff,
      audit: audit(candidate.state, input, ErrorType, () => check(sdk, candidate.state, input)),
    };
  });
}

function graphSetup() {
  const sdk = createGraph({ wasm: loadGraphWasm() });
  const { state } = apply(sdk, sdk.init({ ctx }).state, [
    { op: "setConstraint", constraint: { kind: "depends", acyclic: true } },
    { op: "addNode", node: { id: "ledger", kind: "source", properties: [
      { key: "size", value: { kind: "int", value: Number.MAX_SAFE_INTEGER } },
    ] } },
    { op: "addNode", node: { id: "statement", kind: "report" } },
    { op: "addNode", node: { id: "deck", kind: "report" } },
    { op: "addEdge", edge: { id: "posts", kind: "depends", from: "ledger", to: "statement", weight: 2 } },
    { op: "addEdge", edge: { id: "renders", kind: "depends", from: "statement", to: "deck" } },
  ]);
  return { sdk, state };
}

const editGraph = [
  { op: "addNode", node: { id: "memo", kind: "report" } },
  { op: "addEdge", edge: { id: "quotes", kind: "depends", from: "deck", to: "memo" } },
];

function docEvidence(sdk, state) {
  const ast = sdk.renderResolvedAst({ state });
  const rows = ast.nodes.flatMap(node => node.blocks.flatMap(block => block.rows.flatMap(row => row
    .filter(part => part.provenance)
    .map(({ text, provenance }) => ({
      location: { nodeId: node.id, blockId: block.id, slotKey: provenance.slotKey }, text, provenance,
    })))));
  return { ast, rows };
}

function checkDoc(sdk, state) {
  sdk.validate({ state });
  const findings = docEvidence(sdk, state).rows
    .filter(row => row.provenance.fallback)
    .map(({ location, provenance }) => ({ kind: "fallback", location, provenance }));
  return { clean: true, findings };
}

async function docSetup() {
  const sdk = createDoc({ wasm: loadDocWasm() });
  const sourceDoc = "conformance/table-tools";
  const host = createDurableTable({ wasm: compileBuild(loadTableWasm()), store: {
    doc: sourceDoc, actor: "runner", storage: new MemoryStorage(), requireBuild: true,
    brain: createBrain({ wasm: loadBrainWasm() }),
    sampleContext: () => ctx, authorize: () => true,
  } });
  const value = { kind: "i64Decimal", value: "9007199254740993" };
  await host.create({ requestId: "create" });
  await host.apply({ requestId: "seed", baseTx: "0", edits: [
    { op: "createTable", name: "totals", columns: [{ name: "amount", kind: ["int64"], required: true }] },
    { op: "insertRow", table: "totals", id: "total", values: { amount: ["int64", value.value] } },
  ] });
  const pin = await host.pin();
  const { revision } = await host.read({ at: pin.tx });
  if (pin.stateDigest !== revision.digest) throw new Error("Table fixture proof did not bind the read");
  const binding = { slotKey: "amount", expected: "currency_minor", format: "USD", fallback: { kind: "i64Decimal", value: "0" } };
  const template = {
    op: "setTemplate",
    root: { kind: "deck", title: "Quarterly review", theme: [{ key: "accent", value: "navy" }] },
    nodes: [{ kind: "slide", id: "pipeline", title: "Pipeline", blocks: [
      { id: "amount", kind: "paragraph", rows: [[{ kind: "literal", text: "Amount: " }, { kind: "slot", slot: binding }]] },
      { id: "theme", kind: "paragraph", rows: [[{ kind: "token", token: "accent" }]] },
    ] }],
  };
  const { state: fallback } = apply(sdk, sdk.init({ ctx }).state, [template]);
  const bind = { op: "bind", slot: { slotKey: "amount", sourceDoc, sourceRev: revision, value } };
  const { state } = apply(sdk, fallback, [bind]);
  return { sdk, state, fallback, bind };
}

function workflowSetup() {
  const sdk = createWorkflow({ wasm: loadWorkflowWasm() });
  const blueprint = {
    id: "purchase",
    states: [
      { id: "draft", kind: "initial" },
      { id: "pending", kind: "intermediate", sla: { durationMs: 100, warningMs: 60, escalationTargets: ["ops"] } },
      { id: "paid", kind: "terminal" },
    ],
    transitions: [
      { id: "submit", from: "draft", to: "pending" },
      { id: "pay", from: "pending", to: "paid", required: ["amount"],
        guards: [{ field: "amount", op: "gt", value: { kind: "integer", value: 0 } }],
        quorum: { k: 1, roles: ["finance"], distinctFromRequester: true } },
    ],
  };
  const { state } = apply(sdk, sdk.init({ ctx, blueprint }).state, ["order-1", "order-2"].flatMap(id => [
    { op: "start", id, requester: "buyer", atUtc: 0 },
    { op: "advance", id, event: { key: "submit", transition: "submit", actor: "buyer", cause: "new-order", atUtc: 10 } },
  ]));
  const pay = { op: "advance", id: "order-1", event: {
    key: "payment", transition: "pay", actor: "agent", cause: "invoice", atUtc: 110,
    fields: [{ name: "amount", value: { kind: "integer", value: 500 } }],
    approvals: [{ actor: "reviewer", role: "finance", atUtc: 110 }],
  } };
  return { sdk, state, pay };
}

function checkWorkflow(sdk, state, { atUtc }) {
  sdk.validate({ state });
  const checks = sdk.checkSlas({ state, atUtc });
  return {
    clean: !checks.some(check => check.status === "breached"),
    findings: checks.filter(check => check.status !== "on_track").map(check => ({ kind: "sla", check })),
  };
}

function workflowImpact(sdk, state, input) {
  const { target, atUtc } = input;
  const next = input.edits ? apply(sdk, state, input.edits, input.ctx).state : null;
  const toEffects = state => {
    sdk.validate({ state });
    const checks = new Map(sdk.checkSlas({ state, atUtc }).map(check => [check.id, check]));
    const sourceState = target.kind === "transition" ? state.blueprint.transitions.find(t => t.id === target.id)?.from : target.id;
    return new Map(state.instances.flatMap(({ id, state: instanceState }) => {
      const match = target.kind === "instance" ? id === target.id : instanceState === sourceState;
      return match ? [[id, {
        state: selectWorkflow(state, workflowRef("state", id)).value,
        status: selectWorkflow(state, workflowRef("approval", id)).value,
        sla: checks.get(id) ?? null,
      }]] : [];
    }));
  };
  const before = toEffects(state), after = next ? toEffects(next) : null;
  const rows = [...new Set([...before.keys(), ...(after?.keys() ?? [])])].map(id => ({
    id, before: before.get(id) ?? null, ...(after && { after: after.get(id) ?? null }),
  }));
  return page(next?.tx ?? state.tx, rows, input);
}

const cached = setup => {
  let fixtures;
  return () => fixtures ??= Promise.resolve().then(setup);
};
const diagram = cached(() => {
  const sdk = createDiagram({ wasm: loadDiagramWasm() });
  const { state } = apply(sdk, sdk.init({ ctx }).state, [
    { op: "addNode", node: { nodeId: "draft", label: "Draft" } },
    { op: "addNode", node: { nodeId: "send", label: "Send" } },
    { op: "connect", edge: { edgeId: "next", from: "draft", to: "send" } },
  ]);
  const rows = [...state.nodes.map(node => ({ kind: "node", node })), ...state.edges.map(edge => ({ kind: "edge", edge }))];
  return { sdk, state, rows };
});
const graph = cached(graphSetup);
const video = cached(() => {
  const sdk = createVideo({ wasm: loadVideoWasm() });
  const { state } = apply(sdk, sdk.init({ ctx }).state, durableFixtures.video.edits());
  return { sdk, state };
});
const doc = cached(docSetup);
const workflow = cached(workflowSetup);

export const fixtures = {
  "mayotray.diagram.inspect": async () => {
    const { sdk, state, rows } = await diagram();
    const input = request(state);
    const { tx } = sdk.validate({ state });
    return [{ input, output: { ...page(tx, rows, input), counts: { nodes: state.nodes.length, edges: state.edges.length, groups: 0 } } }];
  },
  "mayotray.diagram.audit": async () => {
    const { sdk, state } = await diagram();
    return [state, { ...state, nodes: state.nodes.slice(1) }].map(candidate => {
      const input = request(candidate);
      return { input, output: audit(candidate, input, DiagramError, () => validate(sdk, candidate)) };
    });
  },
  "mayotray.diagram.trace": async () => {
    const { state, rows } = await diagram();
    const input = request(state, { target: { kind: "node", id: "send" } });
    return [{ input, output: page(state.tx, rows, input) }];
  },
  "mayotray.diagram.impact": async () => {
    const { state, rows } = await diagram();
    const input = request(state, { target: { kind: "node", id: "draft" } });
    return [{ input, output: page(state.tx, rows.slice(1), input) }];
  },
  "mayotray.diagram.preview": async () => {
    const { sdk, state } = await diagram();
    return ["next", "missing"].map(edgeId => preview(request(state, { ctx, edits: [
      { op: "splitEdge", edgeId, node: { nodeId: "check", label: "Check" }, newEdgeId: "release" },
    ] }), sdk, state, DiagramError));
  },
  "mayotray.graph.inspect": async () => {
    const { sdk, state } = await graph();
    const input = request(state, { skip: 2 });
    const { tx } = sdk.validate({ state });
    const counts = { nodes: state.nodes.length, edges: state.edges.length, constraints: state.constraints.length };
    const rows = [
      ...state.nodes.map(node => ({ kind: "node", node })),
      ...state.edges.map(edge => ({ kind: "edge", edge })),
      ...state.constraints.map(constraint => ({ kind: "constraint", constraint })),
    ];
    return [{ input, output: { counts, ...page(tx, rows, input) } }];
  },
  "mayotray.graph.audit": async () => {
    const { sdk, state } = await graph();
    const invalid = { ...state, nodes: state.nodes.filter(node => node.id !== "ledger") };
    return [state, invalid].map(candidate => {
      const input = request(candidate);
      return { input, output: audit(candidate, input, GraphError, () => validate(sdk, candidate)) };
    });
  },
  "mayotray.graph.trace": async () => {
    const { sdk, state } = await graph();
    const query = { nodeIds: ["deck"], edgeKinds: ["depends"], maxDepth: 3 };
    const input = request(state, query);
    const { ancestors, roots } = sdk.upstreamLineage({ state, ...query });
    return [{ input, output: { tx: state.tx, ancestors: measure(ancestors, input), roots: measure(roots, input) } }];
  },
  "mayotray.graph.impact": async () => {
    const { sdk, state } = await graph();
    const query = { nodeIds: ["ledger"], edgeKinds: ["depends"], maxDepth: 2 };
    const input = request(state, { ...query, limit: 1, skip: 1 });
    return [{ input, output: page(state.tx, sdk.blastRadius({ state, ...query }), input) }];
  },
  "mayotray.graph.preview": async () => {
    const { sdk, state } = await graph();
    return [editGraph, [{ op: "addEdge", edge: { id: "cycle", kind: "depends", from: "deck", to: "ledger" } }]]
      .map(edits => preview(request(state, { ctx, edits }), sdk, state, GraphError));
  },
  "mayotray.graph.shortestPath": async () => {
    const { sdk, state } = await graph();
    return [{ from: "ledger", to: "deck" }, { from: "deck", to: "ledger" }].map(query => {
      const input = request(state, query);
      const result = sdk.shortestPath({ state, ...query });
      const rows = result?.path.nodes.map((nodeId, i) => ({ nodeId, viaEdgeId: result.path.edges[i - 1] ?? null })) ?? [];
      return { input, output: { ...page(state.tx, rows, input), cost: result?.cost ?? null } };
    });
  },
  "mayotray.video.inspect": async () => {
    const { sdk, state } = await video();
    const input = request(state, { limit: 3 });
    const { tx } = sdk.validate({ state });
    const counts = { assets: state.assets.length, clips: state.clips.length, markers: state.markers.length };
    const rows = [
      ...state.assets.map(asset => ({ kind: "asset", asset })),
      ...state.clips.map(clip => ({ kind: "clip", clip })),
      ...state.markers.map(marker => ({ kind: "marker", marker })),
    ];
    return [{ input, output: { counts, ...page(tx, rows, input) } }];
  },
  "mayotray.video.audit": async () => {
    const { sdk, state } = await video();
    return [state, { ...state, assets: [] }].map(candidate => {
      const input = request(candidate);
      return { input, output: audit(candidate, input, VideoError, () => validate(sdk, candidate)) };
    });
  },
  "mayotray.video.trace": async () => {
    const { sdk, state } = await video();
    return [{ from: "timeline", at: 11 }, { from: "source", at: 31 }].map(fields => {
      const query = { id: "intro", ...fields };
      return { input: request(state, query), output: { tx: state.tx, time: sdk.mapTime({ state, ...query }) } };
    });
  },
  "mayotray.video.impact": async () => {
    const { sdk, state } = await video();
    const query = { digest: state.assets[0].digest, sourceIn: 31, sourceOut: 331 };
    const input = request(state, query);
    return [{ input, output: page(state.tx, sdk.affectedRanges({ state, ...query }), input) }];
  },
  "mayotray.video.preview": async () => {
    const { sdk, state } = await video();
    return [110, 11].map(at => {
      const edits = [{ op: "split", id: "intro", rightId: "outro", at }];
      return preview(request(state, { ctx, edits }), sdk, state, VideoError);
    });
  },
  "mayotray.video.compile": async () => {
    const { sdk, state } = await video();
    const profile = { fps: { num: 24000, den: 1001 }, sampleRate: 48000, rounding: "nearest" };
    const input = request(state, { profile });
    const { segments, ticksPerSecond } = sdk.compile({ state, profile });
    return [{ input, output: { ...page(state.tx, segments, input), profile, ticksPerSecond } }];
  },
  "mayotray.doc.inspect": async () => {
    const { sdk, state } = await doc();
    const input = request(state);
    const { tx } = sdk.validate({ state });
    const rows = [
      ...state.doc_nodes.map(node => ({ kind: "node", id: node.id, nodeKind: node.kind, title: node.title, blocks: node.blocks.length })),
      ...state.doc_slots.map(({ slotKey, sourceDoc, sourceRev }) => ({ kind: "slot", slotKey, sourceDoc, sourceRev })),
    ];
    const counts = {
      nodes: state.doc_nodes.length, blocks: state.doc_nodes.reduce((sum, node) => sum + node.blocks.length, 0), slots: state.doc_slots.length,
    };
    return [{ input, output: { title: state.doc_root.title, rootKind: state.doc_root.kind, counts, ...page(tx, rows, input) } }];
  },
  "mayotray.doc.audit": async () => {
    const { sdk, fallback } = await doc();
    const input = request(fallback);
    return [{ input, output: audit(fallback, input, DocError, () => checkDoc(sdk, fallback)) }];
  },
  "mayotray.doc.trace": async () => {
    const { sdk, state } = await doc();
    const input = request(state, { slotKey: "amount" });
    const { ast, rows } = docEvidence(sdk, state);
    return [{ input, output: page(ast.tx, rows.filter(row => row.location.slotKey === input.slotKey), input) }];
  },
  "mayotray.doc.impact": async () => {
    const { sdk, state } = await doc();
    const { tx } = sdk.validate({ state });
    return [{ kind: "slot", slotKey: "amount" }, { kind: "node", nodeId: "pipeline" }].map(target => {
      const input = request(state, { target });
      const rows = state.doc_nodes.flatMap(node => {
        if (target.kind === "node" && node.id !== target.nodeId) return [];
        const base = { nodeId: node.id, nodeKind: node.kind };
        if (target.kind === "node" && !node.blocks.length) return [{ ...base, blockId: null, slotKeys: [] }];
        return node.blocks.flatMap(block => {
          const slotKeys = [...new Set(block.rows.flatMap(row => row.filter(part => part.kind === "slot").map(part => part.slot.slotKey)))];
          return target.kind === "node" || slotKeys.includes(target.slotKey) ? [{ ...base, blockId: block.id, slotKeys }] : [];
        });
      });
      return { input, output: page(tx, rows, input) };
    });
  },
  "mayotray.doc.preview": async () => {
    const { sdk, fallback, bind } = await doc();
    const blocked = { ...bind, slot: { ...bind.slot, value: { kind: "errorCode", value: "#DIV/0!" } } };
    return [[bind], [blocked]].map(edits => preview(request(fallback, { ctx, edits }), sdk, fallback, DocError, checkDoc));
  },
  "mayotray.doc.renderResolvedAst": async () => {
    const { sdk, state } = await doc();
    const input = request(state);
    const { root, nodes, tx } = sdk.renderResolvedAst({ state });
    return [{ input, output: { root, ...page(tx, nodes, input) } }];
  },
  "mayotray.doc.renderMarkdown": async () => {
    const { sdk, state } = await doc();
    const input = request(state, { limit: 1 });
    const markdown = sdk.renderMarkdown({ state });
    return [{ input, output: page(state.tx, [{ mediaType: "text/markdown", markdown }], input) }];
  },
  "mayotray.workflow.inspect": async () => {
    const { sdk, state } = await workflow();
    const input = request(state);
    const { tx } = sdk.validate({ state });
    return [{ input, output: {
      ...page(tx, state.instances.map(({ log: _log, ...row }) => row), input), blueprintId: state.blueprint.id,
      counts: { states: state.blueprint.states.length, transitions: state.blueprint.transitions.length, instances: state.instances.length },
    } }];
  },
  "mayotray.workflow.audit": async () => {
    const { sdk, state } = await workflow();
    return [{ atUtc: 90 }, { atUtc: 120, skip: 1, limit: 1 }].map(fields => {
      const input = request(state, fields);
      return { input, output: audit(state, input, WorkflowError, () => checkWorkflow(sdk, state, input)) };
    });
  },
  "mayotray.workflow.trace": async () => {
    const { sdk, state, pay } = await workflow();
    const candidate = apply(sdk, state, [pay]).state;
    const input = request(candidate, { instanceId: "order-1", eventKey: "payment" });
    const { tx } = sdk.validate({ state: candidate });
    const { id, requester, state: instanceState, status, log } = candidate.instances.find(instance => instance.id === input.instanceId);
    const rows = log.filter(event => event.key === input.eventKey).map(event => ({
      event, transition: candidate.blueprint.transitions.find(transition => transition.id === event.transition),
    }));
    return [{ input, output: { instance: { id, requester, state: instanceState, status }, ...page(tx, rows, input) } }];
  },
  "mayotray.workflow.impact": async () => {
    const { sdk, state, pay } = await workflow();
    return [{}, { edits: [pay], ctx }].map(change => {
      const input = request(state, { target: { kind: "transition", id: "pay" }, atUtc: 120, ...change });
      return { input, output: workflowImpact(sdk, state, input) };
    });
  },
  "mayotray.workflow.preview": async () => {
    const { sdk, state, pay } = await workflow();
    const input = request(state, { ctx, edits: [pay], atUtc: 120, skip: 1 });
    return [preview(input, sdk, state, WorkflowError, checkWorkflow)];
  },
  "mayotray.workflow.checkSlas": async () => {
    const { sdk, state } = await workflow();
    const input = request(state, { atUtc: 10, limit: 1 });
    return [{ input, output: page(state.tx, sdk.checkSlas({ state, atUtc: input.atUtc }), input) }];
  },
};
