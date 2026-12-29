import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { canonical, compileBuild, encodeSortableKey, MemoryStorage, restoreSlice, UseLog } from "@mayotray/host";
import { createBrain } from "@mayotray/brain";
import { loadBrainWasm } from "@mayotray/brain/node";
import { createWorkbook } from "@mayotray/sheet";
import { assertFact, fact } from "@mayotray/facts";
import { setVocabulary } from "./policy.mjs";

const ctx = { clockMs: "0", seed: "0", timeZone: "UTC", tzVersion: "2026e" };
const blueprint = {
  id: "request", states: [{ id: "open", kind: "initial" }, { id: "closed", kind: "terminal" }],
  transitions: [{ id: "close", from: "open", to: "closed" }],
};
const edits = {
  sheet: { op: "set", sheetId: 1, row: 1, col: 1, input: "42" },
  ledger: { op: "createAccount", id: "cash", kind: "asset", currency: "USD" },
  emulate: { op: "bindInput", service: "stripe", name: "price", value: { kind: "i64Decimal", value: "5400" } },
  workflow: { op: "start", id: "laptop", requester: "ops", atUtc: 0 },
  pipeline: { op: "setDefinition", definition: {
    name: "Collect", version: 1, nodes: [{ id: "start", kind: "trigger" }, { id: "done", kind: "sink" }],
    edges: [{ from: "start", to: "done" }],
  } },
  doc: { op: "setTemplate", root: { kind: "document", title: "Draft" },
    nodes: [{ id: "sec", kind: "section", title: "Summary", blocks: [] }] },
  slides: { op: "setDeck", deck: { title: "Quarterly" }, slides: [{ id: "summary" }] },
  calendar: { op: "createCalendar", calendar: { id: "standup", name: "Standup" } },
  config: { op: "setKey", schema: { key: "features.export", type: "bool", flag: true } },
  diagram: { op: "addNode", node: { nodeId: "request", label: "Request" } },
  graph: { op: "addNode", node: { id: "news", kind: "source" } },
  table: { op: "createTable", name: "team", columns: [{ name: "member", kind: ["text"], required: true }] },
  facts: assertFact(fact("member", "Ada")),
  plan: { op: "upsertTask", task: { id: "draft", durationHours: 1 } },
  policy: setVocabulary,
  inventory: { action: "receive", id: "lot", sku: "pen", location: "store", currency: "USD", quantity: "1", unitCost: "42" },
  search: { op: "upsert", document: { id: "intro", title: "Start here", body: "", tags: "", facets: [] } },
};

const stringKey = value => encodeSortableKey([{ kind: "str", value }]);
const next = {
  diagram: ["node", canonical(["review"]), { op: "addNode", node: { nodeId: "review", label: "Review" },
    at: { x: 4096, y: 4096 } }],
  doc: ["node", stringKey("appendix"), { ...edits.doc, nodes: [...edits.doc.nodes,
    { id: "appendix", kind: "section", title: "Appendix", blocks: [] }] }],
  inventory: ["event", encodeSortableKey([{ kind: "int", value: "1" }]), { ...edits.inventory, id: "another" }],
  ledger: ["account", canonical("bank"), { ...edits.ledger, id: "bank" }],
  search: ["document", stringKey("appendix"), { ...edits.search, document: { ...edits.search.document, id: "appendix" } }],
  table: ["schema", canonical(["backlog"]), { ...edits.table, name: "backlog" }],
};

const loadSdk = {
  sheet: () => import("@mayotray/sheet"),
  ledger: () => import("@mayotray/ledger"),
  emulate: () => import("@mayotray/emulate"),
  workflow: () => import("@mayotray/workflow"),
  pipeline: () => import("@mayotray/pipeline"),
  doc: () => import("@mayotray/doc"),
  slides: () => import("@mayotray/slides"),
  calendar: () => import("@mayotray/calendar"),
  config: () => import("@mayotray/config"),
  diagram: () => import("@mayotray/diagram"),
  graph: () => import("@mayotray/graph"),
  table: () => import("@mayotray/table"),
  facts: () => import("@mayotray/facts"),
  plan: () => import("@mayotray/plan"),
  policy: () => import("@mayotray/policy"),
  inventory: () => import("@mayotray/inventory"),
  search: () => import("@mayotray/search"),
};

export async function measured(run, save) {
  const sheet = compileBuild(readFileSync(new URL(import.meta.resolve("@mayotray/sheet/wasm/tier3_full.wasm"))));
  const brain = createBrain({ wasm: loadBrainWasm() });
  for (const [name, edit] of Object.entries(edits)) {
    const store = { storage: new MemoryStorage(), doc: name, actor: "cli", sampleContext: () => ctx,
      brain, authorize: () => true, requireBuild: true };
    const sdk = await loadSdk[name]();
    const wasm = name === "sheet" ? sheet : compileBuild(readFileSync(sdk[`${name}WasmUrl`]));
    const open = sdk[`createDurable${name[0].toUpperCase()}${name.slice(1)}`];
    const host = name === "sheet" ? createWorkbook({ ...store, module: sheet })
      : ["table", "facts", "calendar"].includes(name) ? open(wasm, store)
      : open({ wasm, store, blueprint, calendar: { start: { year: 2026, month: 1, day: 1 } } });
    const init = name === "emulate" ? { names: [{ blueprint: sdk.stripeBlueprint, seed: sdk.stripeSeed }] } : {};
    await host.create({ requestId: "create", ...init });
    await host.apply({ requestId: "edit", baseTx: "0", edits: [edit] });
    const start = await host.pin("0"), middle = await host.pin();
    const additional = next[name];
    if (additional) await host.apply({ requestId: "add", baseTx: "1", edits: [additional[2]] });
    const end = await host.pin();
    const slice = await host.slice("0");
    const bounds = { start, end };
    const pins = ["--pins", save(`${name}.pins`, bounds)];
    assert.equal(run(["verify", "-", ...pins], slice).digest, end.stateDigest);
    if (name === "diagram") {
      assert.equal(run(["log", "-", ...pins], slice).counts.commits, 3);
      assert.equal(run(["replay", "-", ...pins], slice).items[0].assurance, "exact");
      const { id, use } = await new UseLog().publish({ report: "review", inputPins: [end] },
        () => ({ output: "published", builds: [end.buildDigest], checks: {} }));
      const report = run(["lineage", "-", "--target", name], { uses: [{ id, use }] });
      assert.deepEqual(report.items.find(item => item.kind === "input").pin, end);
      for (const verb of ["trace", "impact", "audit"]) {
        const target = verb === "audit" ? [] : ["--target", "request"];
        assert.equal(run([verb, "-", ...target, "--at", "1", ...pins], slice).digest, middle.stateDigest);
      }
    }
    const restored = run(["replay", "-", "--restore", ...pins], slice);
    assert.equal(restored.severity, "warning");
    assert.deepEqual(restored.items, [{ grade: "restore", assurance: "degraded", doc: name, revision: await host.head() }]);
    if (additional) {
      const [relation, key] = additional;
      const { state, revision } = await host.snapshot();
      assert.deepEqual(sdk.fromRows(sdk.toRows(state).reverse()), state);
      assert.deepEqual(host.kit.toRows(state), sdk.toRows(state));
      assert.deepEqual(await restoreSlice(slice, bounds, sdk), { grade: "restore", state, revision });
      const diff = run(["diff", "-", "1..2", ...pins], slice);
      const row = sdk.toRows(state).find(row => row.relation === relation && row.key === key);
      assert.ok(row, `missing ${name} ${relation} row ${key}`);
      assert.deepEqual(diff.items.filter(item => item.relation !== "meta"), [{ relation, key, before: null, after: row.body }]);
    }
    const flags = ["--kind", name, "--at", "0", ...pins];
    assert.equal(run(["inspect", "-", ...flags], slice).digest, start.stateDigest);
    const file = save(`${name}.slice`, slice);
    const time = ["calendar", "workflow"].includes(name) ? ["--time", "0"] : [];
    const report = run(["preview", file, ...flags, ...time, "--set", name === "sheet" ? "A1=42" : canonical(edit)], "");
    assert.equal(report.digest, start.stateDigest);
    assert.equal(report.diff.tx, "1");
    assert.equal(report.audit.digest, middle.stateDigest);
    assert.equal(report.audit.ok, true);
  }
}
