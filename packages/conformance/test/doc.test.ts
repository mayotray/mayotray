import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { createLink, type Change, type ElementRef, type LinkSpec, type Scalar } from "@mayotray/link";
import { createWorkbook } from "@mayotray/sheet";
import {
  canonical, createDurableHost, createWasmBrainPort, HostError, loadEngine, MemoryStorage, parseCanonical,
  type JournalDiff, type Kit, type Revision, type WasmEngine,
} from "@mayotray/host";

const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const guest = new WebAssembly.Module(readFileSync(new URL(import.meta.resolve("@mayotray/doc/wasm/mayotray_doc.wasm"))));
const doc = loadEngine(guest);
const ledger = loadEngine(readFileSync(new URL(import.meta.resolve("@mayotray/ledger/wasm/ledger.wasm"))));

type State = { engine: string; schema: 1; tx: string; [key: string]: unknown };
type Slot = { slotKey: string; sourceDoc: string; sourceRev: Revision; value: Scalar };
type Diff = JournalDiff & { changedInputs: Change[]; recomputedDependents: Change[] };
type Ast = { nodes: { id: string; blocks: { id: string; rows: {
  text: string; provenance?: Omit<Slot, "value"> & { fallback: boolean };
}[][] }[] }[] };

function call<T>(engine: WasmEngine, op: string, fields: object): T {
  const reply = engine.run({ op, v: 1, ...fields });
  if (!reply.ok) throw new HostError(reply.code, reply.details);
  return reply.value as T;
}

const markdown = (state: State) => call<string>(doc, "renderMarkdown", { state });
const resolved = (state: State) => call<Ast>(doc, "renderResolvedAst", { state });
const literal = (text: string) => ({ kind: "literal", text });
const ref = (slotKey: string, expected: string, options: object = {}) => ({
  kind: "slot", slot: { slotKey, expected, ...options },
});
const bind = (slot: Slot) => ({ op: "bind", slot });
const change = (key: string): Change => ({ element: { named: { key, namespace: "mayotray.doc" } } });
const init = () => call<{ state: State }>(doc, "init", { ctx }).state;
const apply = (state: State, ...edits: object[]) =>
  call<{ state: State; diff: Diff }>(doc, "apply", { state, baseTx: state.tx, edits, ctx });

it("runs the release document guest with no imports and the six universal ABI exports", () => {
  expect(WebAssembly.Module.imports(guest)).toEqual([]);
  expect(WebAssembly.Module.exports(guest).map(e => e.name).sort()).toEqual([
    "__blood_last_trap_ptr", "__wasm_call_ctors", "blood_alloc", "blood_free", "mayotray_run", "memory",
  ]);
  expect(doc.info).toEqual({
    abi: 1, schema: 1, kit: "mayotray.doc", hooks: [],
    capabilities: ["apply", "diffRevisions", "fork", "init", "renderMarkdown", "renderResolvedAst", "transition", "validate"],
  });
  expect(doc.run({ op: "info", v: 1 }, { initialOutputCapacity: 1 })).toEqual({ v: 1, ok: true, value: doc.info });
  expect(init()).toEqual({ doc_nodes: [], doc_root: { kind: "document", theme: [], title: "" },
    doc_slots: [], engine: "mayotray.doc/1", tx: "0", schema: 1 });
});

it("renders typed memo rows and blocks bad scalar tags, unsafe assets and expansion beyond the publication limit", () => {
  const sourceRev = { engine: "mayotray.sheet/1", digest: "a".repeat(64), tx: "1" };
  const input = (slotKey: string, value: Scalar) => bind({ slotKey, sourceDoc: "facts", sourceRev, value });
  const memo = {
    op: "setTemplate", root: { kind: "document", title: "Memo", theme: [{ key: "team", value: "R&D" }] },
    nodes: [{ kind: "section", id: "close", title: "Results", blocks: [
      { kind: "heading", id: "team", rows: [[{ kind: "token", token: "team" }]] },
      { kind: "paragraph", id: "when", rows: [[literal("As of "), ref("when", "date")]] },
      { kind: "bullets", id: "metrics", rows: [[ref("units", "i64")], [ref("rate", "percent_bps")]] },
      { kind: "callout", id: "message", rows: [[ref("note", "text", { fallback: { kind: "text", value: "Awaiting review" } })]] },
      { kind: "table", id: "totals", rows: [[literal("A|B"), literal("Units")], [literal("Actual"), ref("units", "i64")]] },
    ] }],
  };
  const values = [input("when", { kind: "text", value: "2024-02-29" }),
    input("units", { kind: "i64Decimal", value: "9223372036854775807" }), input("rate", { kind: "i64Decimal", value: "-5" })];
  const { state } = apply(init(), memo, ...values);
  expect(apply(init(), ...values.toReversed(), memo).state).toEqual(state);
  expect(doc.run({ v: 1, op: "renderResolvedAst", state }, { initialOutputCapacity: 1 }))
    .toEqual({ v: 1, ok: true, value: resolved(state) });
  expect(markdown(state)).toBe("# Memo\n\n## Results\n\n### R\\&D\n\nAs of 2024-02-29\n\n- 9223372036854775807\n- -0.05%\n\n" +
    "> Awaiting review\n\n| A\\|B | Units |\n| --- | --- |\n| Actual | 9223372036854775807 |\n");
  expect(resolved(state).nodes[0]!.blocks[3]!.rows[0]![0]!.provenance).toEqual({
    slotKey: "note", fallback: true, sourceDoc: null, sourceRev: null,
  });
  const errors: [Scalar, string][] = [
    [{ kind: "bool", value: false }, "TypeMismatch"], [{ kind: "floatBits", value: "8000000000000000" }, "TypeMismatch"],
    [{ kind: "errorCode", value: "#REF!" }, "ErrorValueBlocked"], [{ kind: "text", value: "undefined" }, "TypeMismatch"],
    [{ kind: "i64Decimal", value: "-0" }, "InvalidRequest"], [{ kind: "floatBits", value: "NaN" }, "InvalidRequest"],
  ];
  for (const [value, code] of errors) expect(() => apply(state, input("note", value))).toThrow(code);
  const error = input("note", { kind: "errorCode", value: "#REF!" }).slot;
  const corrupted = { ...state, doc_slots: [error, ...state.doc_slots as Slot[]] };
  for (const op of ["validate", "renderMarkdown", "renderResolvedAst"]) {
    expect(doc.run({ v: 1, op, state: corrupted })).toEqual({
      v: 1, ok: false, code: "ErrorValueBlocked",
      details: { errorCode: "#REF!", location: { nodeId: "close", blockId: "message", slotKey: "note" } },
    });
  }
  expect(() => apply(init(), memo)).toThrow("UnboundSlot");
  const template = (block: object) => ({ ...memo, nodes: [{ ...memo.nodes[0], blocks: [block] }] });
  expect(() => apply(init(), template({ id: "image", kind: "asset_ref", rows: [[ref("logo", "asset_uri")]] }),
    input("logo", { kind: "text", value: "javascript:alert(1)" }))).toThrow("TypeMismatch");
  const rows = Array.from({ length: 64 }, () => Array.from({ length: 12 }, () => ref("note", "text")));
  expect(() => apply(init(), template({ id: "big", kind: "table", rows }),
    input("note", { kind: "text", value: "x".repeat(4096) }))).toThrow("LimitExceeded");
});

function kit(engine: WasmEngine, relations: string[]): Kit<State, object, Diff> {
  return {
    init: ({ ctx }) => call(engine, "init", { ctx }),
    validate: input => call(engine, "validate", input),
    apply: input => call(engine, "apply", input),
    transition: input => call(engine, "transition", input),
    fork: input => call(engine, "fork", input),
    toRows(state) {
      const meta = { ...state };
      const rows = relations.flatMap(relation => {
        delete meta[relation];
        return (state[relation] as object[]).map((item, i) => ({
          relation, key: canonical(relation === "doc_slots" ? (item as Slot).slotKey : String(i).padStart(4, "0")),
          body: canonical(item),
        }));
      });
      return [{ relation: "meta", key: "0", body: canonical(meta) }, ...rows];
    },
    fromRows(rows) {
      const state = parseCanonical(rows.find(row => row.relation === "meta")!.body) as State;
      for (const relation of relations) state[relation] = rows.filter(r => r.relation === relation).map(r => parseCanonical(r.body));
      return state;
    },
  };
}

function deck(title: string) {
  const logo = ref("brand", "asset_uri", { fallback: { kind: "text", value: "brand:default" } });
  const status = ref("status", "text", { fallback: { kind: "text", value: "Pending" } });
  const revenue = ref("revenue", "currency_minor", { format: "USD", fallback: { kind: "i64Decimal", value: "0" } });
  return {
    op: "setTemplate", root: { kind: "deck", title, theme: [{ key: "accent", value: "navy" }] },
    nodes: [
      { id: "cover", kind: "slide", title: "Highlights", blocks: [
        { id: "logo", kind: "asset_ref", rows: [[logo]] },
        { id: "status", kind: "callout", rows: [[status]] },
      ] },
      { id: "finance", kind: "slide", title: "Close", blocks: [
        { id: "amount", kind: "table", rows: [[literal("Revenue")], [revenue]] },
        { id: "note", kind: "paragraph", rows: [[literal("Unaudited")]] },
      ] },
    ],
  };
}

it("fans real Sheet and Ledger revisions out to ten durable decks, rejects #DIV/0! and reverses revenue forward", async () => {
  const sheetModule = new WebAssembly.Module(readFileSync(new URL(import.meta.resolve("@mayotray/sheet/wasm/tier0_calc.wasm"))));
  const link = createLink(readFileSync(new URL(import.meta.resolve("@mayotray/link/wasm/link.wasm"))));
  const brain = createWasmBrainPort(sheetModule);
  const storage = new MemoryStorage();
  const sheetDoc = "brand-sheet", ledgerDoc = "general-ledger";
  const sheet = createWorkbook({ module: sheetModule, doc: sheetDoc, storage, sampleContext: () => ctx });
  const open = (id: string, store = storage) => {
    const books = id === ledgerDoc;
    const tier = books ? "ledger" : "doc";
    return createDurableHost({
      doc: id, brain, storage: store, engine: `mayotray.${tier}/1`, tier, build: `${tier}-test`, actor: "publisher",
      kit: books ? kit(ledger, ["accounts", "entries", "closes"]) : kit(doc, ["doc_nodes", "doc_slots"]),
      sampleContext: () => ctx, authorize: () => true,
    });
  };
  const books = open(ledgerDoc);
  const ids = Array.from({ length: 10 }, (_, i) => `deck-${i}`);
  const cell = (col: number) => ({ col, sheetId: 1, row: 1 });
  const set = (col: number, input: string) => ({ op: "set" as const, ...cell(col), input });
  const specs = ids.flatMap(id => {
    function wire(key: string, sourceDoc: string, element: ElementRef): LinkSpec {
      return { id: `${key}-${id}`, source: { doc: sourceDoc, element }, target: { doc: id, ...change(`slot/${key}`) },
        enabled: true, mode: "push", transform: "" };
    }
    return [wire("brand", sheetDoc, { sheetCell: cell(1) }), wire("status", sheetDoc, { sheetCell: cell(2) }),
      wire("revenue", ledgerDoc, { named: { namespace: "mayotray.ledger", key: "balance/sales" } })];
  });
  let registry = link.add(link.init(), specs.toReversed());
  await sheet.create({ requestId: "create" });
  await books.create({ requestId: "create" });
  for (const id of ids) await open(id).create({ requestId: "create" });

  async function deliver(sourceDoc: string, since: string, key: string, block: string, slide: string, blocked = false) {
    const source = sourceDoc === sheetDoc ? sheet : books;
    const sourceRev = await source.head();
    let changes: Change[];
    let scalar: Scalar;
    if (sourceDoc === sheetDoc) {
      const { diff } = (await sheet.changesSince({ tx: since })).changes[0]!;
      changes = [...diff.changedInputs, ...diff.recomputedDependents].map(({ col, row, sheetId }) =>
        ({ element: { sheetCell: { col, row, sheetId } } }));
      const { rows } = await sheet.read({ at: sourceRev.tx, ...cell(key === "brand" ? 1 : 2), width: 1, height: 1 });
      const value = rows[0]![0]!;
      if (value[0] !== "text" && value[0] !== "error") throw new Error("Unexpected sheet value");
      scalar = { kind: value[0] === "error" ? "errorCode" : "text", value: value[1] };
    } else {
      const { diff } = (await books.changesSince({ tx: since })).changes[0]!;
      changes = [...diff.changedInputs, ...diff.recomputedDependents];
      const { state } = await books.read({ at: sourceRev.tx });
      const { balance } = call<{ balance: string }>(ledger, "explainBalance", { state, accountId: "sales" });
      scalar = { kind: "i64Decimal", value: balance };
    }
    const plan = () => link.plan({ state: registry, sourceDoc, sourceRev, changes });
    const { deliveries } = plan();
    expect(deliveries.map(d => d.link.target.doc)).toEqual(ids);
    expect(plan().deliveries).toEqual(deliveries);
    for (const delivery of deliveries) {
      const { target, id: linkId } = delivery.link;
      expect(target.element).toEqual(change(`slot/${key}`).element);
      const host = open(target.doc);
      const before = await host.read();
      const slot = { slotKey: key, sourceDoc, sourceRev, value: link.validateScalar(scalar) };
      const command = { requestId: delivery.requestId, baseTx: before.revision.tx, edits: [bind(slot)] };
      if (blocked) {
        expect(scalar).toEqual({ kind: "errorCode", value: "#DIV/0!" });
        await expect(host.apply(command)).rejects.toMatchObject({ code: "ErrorValueBlocked", details: {
          errorCode: "#DIV/0!", location: { blockId: block, nodeId: slide, slotKey: key },
        } });
        expect(await host.read()).toEqual(before);
        registry = link.recordDelivery({ state: registry, linkId, sourceRev, outcome: { kind: "deadLetter", reason: "ErrorValueBlocked" } });
        continue;
      }
      const receipt = await host.apply(command);
      expect(await host.apply(command)).toBe(receipt);
      const { state, revision } = await host.read();
      expect(BigInt(revision.tx)).toBe(BigInt(before.revision.tx) + 1n);
      const { diff } = (await host.changesSince({ tx: before.revision.tx })).changes[0]!;
      expect(diff).toEqual({
        v: 1, baseTx: before.revision.tx, tx: revision.tx, blocks: [block], slides: [slide], sections: [],
        changedInputs: [change(`slot/${key}`)], recomputedDependents: [change(`block/${block}`), change(`slide/${slide}`)],
      });
      expect(call(doc, "diffRevisions", { before: before.state, after: state })).toEqual(diff);
      const events = link.projectSearchEvents({ sourceDoc: target.doc, sourceRev: revision,
        changes: [...diff.changedInputs, ...diff.recomputedDependents] });
      expect(events.map(e => e.endpoint.element)).toContainEqual(change(`block/${block}`).element);
      const node = resolved(state).nodes.find(n => n.id === slide)!;
      expect(node.blocks.find(b => b.id === block)!.rows.at(-1)![0]!.provenance).toEqual({
        fallback: false, slotKey: key, sourceDoc, sourceRev,
      });
      registry = link.recordDelivery({ state: registry, linkId, sourceRev, outcome: {
        kind: "applied", targetTx: revision.tx, targetRev: revision, requestId: command.requestId,
      } });
    }
    expect(plan().deliveries).toEqual([]);
  }

  for (const id of ids) {
    await open(id).apply({ requestId: "template", baseTx: "0", edits: [deck(id)] });
  }
  await sheet.apply({ requestId: "mark", baseTx: "0", edits: [set(1, "brand:logo_v1")] });
  await deliver(sheetDoc, "0", "brand", "logo", "cover");
  await sheet.apply({ requestId: "status", baseTx: "1", edits: [set(2, "Approved")] });
  await deliver(sheetDoc, "1", "status", "status", "cover");
  const amount = "9007199254740993";
  await books.apply({ requestId: "sale", baseTx: "0", edits: [
    { op: "createAccount", id: "cash", kind: "asset", currency: "USD" },
    { op: "createAccount", id: "sales", kind: "income", currency: "USD" },
    { op: "post", id: "invoice", date: "2026-04-01", lines: [
      { accountId: "cash", currency: "USD", amount, side: "debit" },
      { accountId: "sales", currency: "USD", amount, side: "credit" },
    ] },
  ] });
  await deliver(ledgerDoc, "0", "revenue", "amount", "finance");
  await sheet.apply({ requestId: "rebrand", baseTx: "2", edits: [set(1, "brand:logo_v2")] });
  await deliver(sheetDoc, "2", "brand", "logo", "cover");
  await sheet.apply({ requestId: "error", baseTx: "3", edits: [set(2, "=1/0")] });
  const published = storage.exportBytes();
  await deliver(sheetDoc, "3", "status", "status", "cover", true);
  expect(storage.exportBytes()).toEqual(published);
  expect(registry.cursors.filter(c => c.retry?.deadLetter)).toHaveLength(10);
  await books.apply({ requestId: "refund", baseTx: "1", edits: [
    { op: "reverse", id: "credit", entryId: "invoice", date: "2026-04-02" },
  ] });
  await deliver(ledgerDoc, "1", "revenue", "amount", "finance");
  const cold = MemoryStorage.importBytes(storage.exportBytes());
  for (const id of ids) {
    const host = open(id, cold);
    const previous = markdown((await host.read({ at: "5" })).state);
    expect(previous).toContain("![logo](brand:logo_v2)");
    expect(previous).toContain("> Approved");
    expect(previous).toContain("| USD 90071992547409.93 |");
    const current = await host.read();
    expect(current.revision.tx).toBe("6");
    expect(markdown(current.state)).toBe(previous.replace("90071992547409.93", "0.00"));
    expect(current).toEqual(await open(id).read());
    const [entry] = await cold.range(id, "5", "6");
    expect(entry!.patch.map(p => p.relation)).toEqual(["doc_slots", "meta"]);
    expect(registry.cursors.find(c => c.linkId === `revenue-${id}`)!.lastApplied).toMatchObject({
      sourceRev: await books.head(), targetRev: current.revision,
    });
  }
}, 60_000);
