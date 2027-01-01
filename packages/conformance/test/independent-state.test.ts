import { expect, it } from "vitest";
import { canonical, compileBuild, createRecordHost, CutCatalog, cutProofDigest, MemoryStorage, type CutProof } from "@mayotray/host";
import { createBrain } from "@mayotray/brain";
import { loadBrainWasm } from "@mayotray/brain/node";
import { createHistory } from "@mayotray/history";
import { loadHistoryWasm } from "@mayotray/history/node";
import { createLink, linkModel, registryAt } from "@mayotray/link";
import { loadLinkWasm } from "@mayotray/link/node";
import { createPalette, paletteModel, resolveLens, type SavedLens } from "@mayotray/palette";
import { loadPaletteWasm } from "@mayotray/palette/node";
import { createWorkbook } from "@mayotray/sheet";
import { loadSheetWasm } from "@mayotray/sheet/node";
import { createDurableTable } from "@mayotray/table";
import { loadTableWasm } from "@mayotray/table/node";

const history = createHistory({ wasm: loadHistoryWasm() });
const brain = createBrain({ wasm: loadBrainWasm() });
const linkWasm = compileBuild(loadLinkWasm());
const paletteWasm = compileBuild(loadPaletteWasm());
const link = createLink(linkWasm);
const lens: SavedLens = { id: "outstanding", label: "Invoice review", channel: "outline", priority: 1,
  swatchId: "attention", selection: { doc: "review-selections", id: "unpaid" } };
const endpoint = (doc: string, namespace: string, key: string) => ({ doc, element: { named: { namespace, key } } });
const edge = { id: "owner", enabled: true, mode: "push" as const, transform: "",
  source: endpoint("book", "target", "invoice-1"), target: endpoint("customers", "customer", "North") };

function setup() {
  const storage = new MemoryStorage();
  let now = "1";
  const store = (doc: string, disk = storage) => ({ doc, brain, storage: disk, actor: "alex", authorize: () => true,
    sampleContext: () => ({ clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" }),
    sampleRecordedAtMs: () => now });
  const colors = (doc = "colors", disk = storage) => createRecordHost(store(doc, disk), paletteModel(createPalette({ wasm: paletteWasm })));
  const links = (doc = "links", disk = storage) => createRecordHost(store(doc, disk), linkModel(link));
  const book = createWorkbook({ wasm: loadSheetWasm("tier0_calc"), ...store("book") });
  return { colors, links, book, storage, store, recordAt: (value: string) => { now = value; } };
}

it("restores an earlier lens and relationship even when both tags share the exact same Sheet pin", async () => {
  const { colors, links, book, storage, recordAt } = setup();
  const palette = colors(), registry = links();
  const members = [book, palette, registry] as const;
  for (const app of members) await app.create({ requestId: "init" });
  const base = await book.pin();
  recordAt("2");
  await palette.apply({ requestId: "review", baseTx: "0", edits: [
    { op: "swatch", swatch: { id: "attention", value: "#ff0", version: "1" } },
    { op: "lens", lens },
  ] });
  const active = link.add(link.init(), edge);
  await registry.apply({ requestId: "connect", baseTx: "0", edits: [{ op: "add", links: [edge] }] });
  await history.tag("alex", "before", members);

  recordAt("3");
  await palette.apply({ requestId: "rename", baseTx: "1", edits: [{ op: "lens", lens: { ...lens, label: "Call today" } }] });
  recordAt("4");
  const disabled = link.setEnabled(active, "owner", false);
  await registry.apply({ requestId: "disable", baseTx: "1", edits: [{ op: "setEnabled", linkId: edge.id, enabled: false }] });
  await palette.apply({ requestId: "recolor", baseTx: "2",
    edits: [{ op: "swatch", swatch: { id: "attention", value: "#0f0", version: "2" } }] });
  await history.tag("alex", "after", members);
  expect(await book.pin()).toEqual(base);

  const disk = MemoryStorage.importBytes(storage.exportBytes());
  const reopened = colors("colors", disk);
  const atRename = await history.at(reopened, { recordedAtMs: "3" });
  if (atRename.status !== "Found") throw new Error(atRename.status);
  expect(resolveLens(atRename.point.state, lens.id, [])).toMatchObject({ label: "Call today", color: "#ff0" });
  expect(resolveLens((await reopened.read()).state, lens.id, [])).toMatchObject({ label: "Call today", color: "#0f0" });
  expect(registryAt((await links("links", disk).read()).state)).toEqual(disabled);
  const cuts = await Promise.all(["before", "after"].map(name => history.inspect("alex", name, members)));
  expect(cuts.map(cut => cut.map(row => row.pin.tx))).toEqual([["0", "1", "1"], ["0", "3", "2"]]);
  const ids = new Map([["book", "book-copy"], ["colors", "colors-copy"], ["links", "links-copy"]]);
  const copy = await history.forkWorkspace("alex", "before", members, ids);
  const oldPalette = await colors("colors-copy", copy.storage).read();
  expect(resolveLens(oldPalette.state, lens.id, [])).toMatchObject({ label: "Invoice review", color: "#ff0" });
  expect(registryAt((await links("links-copy", copy.storage).read()).state)).toEqual(active);
  expect(await copy.storage.head("customers")).toBeNull();
  expect(await book.pin()).toEqual(base);

  const start = await palette.pin("0"), end = await palette.pin();
  const slice = await palette.slice("0", end.tx, end);
  expect(slice.tail[1]!.patch.filter(row => row.relation === "record").map(row => row.key))
    .toEqual([canonical("lens/outstanding")]);
  expect((await palette.reexecute(slice, { start, end })).state).toEqual((await palette.read()).state);
  await expect(palette.apply({ requestId: "orphan", baseTx: "3",
    edits: [{ op: "remove", kind: "swatch", id: "attention" }] })).rejects.toThrow("InvalidPalette");
  const resolved = { ...lens, targets: [{ source: "book", id: "A1" }] };
  await expect(palette.apply({ requestId: "materialized", baseTx: "3",
    edits: [{ op: "lens", lens: resolved }] })).rejects.toThrow("InvalidPalette");
  expect(await palette.pin()).toEqual(end);
});

it("checks the tagged registry's graph and cursors at bind and reopen, not just the proof's member list", async () => {
  const { book, links, store } = setup();
  const customers = createWorkbook({ wasm: loadSheetWasm("tier0_calc"), ...store("customers") });
  const registry = links();
  const sources = [book, customers, registry] as const;
  for (const source of sources) await source.create({ requestId: "init" });
  const empty = registryAt((await registry.read()).state);
  await book.apply({ requestId: "edit", baseTx: "0",
    edits: [{ op: "set", sheetId: 1, row: 1, col: 1, input: "North" }] });
  await registry.apply({ requestId: "add", baseTx: "0", edits: [{ op: "add", links: [edge] }] });
  const sourceRev = await book.head();
  await registry.apply({ requestId: "defer", baseTx: "1", edits: [{ op: "recordDeliveries",
    deliveries: [{ linkId: edge.id, sourceRev, outcome: { kind: "deferred", reason: "offline" } }] }] });
  const pending = registryAt((await registry.read()).state);
  const proofs = new Map<string, CutProof>();
  let saved: string | null = null;
  const catalog = new CutCatalog({
    storage: {
      async createOrGet(_scope, _name, value) { return saved ??= value; },
      async get() { return saved; },
    },
    link: { module: linkWasm, async loadProof(_scope, digest) { return proofs.get(digest) ?? null; } },
  });
  const review = createHistory({ wasm: loadHistoryWasm(), catalog });
  async function proof(state: typeof empty) {
    const members = await Promise.all(sources.map(source => source.pin()));
    const proofDigest = await cutProofDigest({ members, state });
    proofs.set(proofDigest, { members, state });
    return { assurance: "settled" as const, proofDigest };
  }
  const tag = (claim: Awaited<ReturnType<typeof proof>>) => review.tag("team", "close", sources, { head: true }, claim);
  await expect(tag(await proof(pending))).rejects.toMatchObject({
    code: "CutNotSettled", details: { blockers: [{ reason: "pending" }] },
  });
  const stale = await proof(empty);
  await expect(tag(stale)).rejects.toThrow("CutProofMismatch");
  expect(saved).toBeNull();
  saved = canonical({ ...stale, members: proofs.get(stale.proofDigest)!.members });
  await expect(review.inspect("team", "close", sources)).rejects.toThrow("CutProofMismatch");
  saved = null;
  await registry.apply({ requestId: "deliver", baseTx: "2", edits: [{ op: "recordDeliveries",
    deliveries: [{ linkId: edge.id, sourceRev, outcome: { kind: "applied", targetTx: "0" } }] }] });
  const settled = registryAt((await registry.read()).state);
  await tag(await proof(settled));
  const restored = await review.inspect("team", "close", sources);
  expect(restored.find(item => item.pin.doc === "links")).toMatchObject({ assurance: "settled", pin: { tx: "3" } });
});

it("keeps Unicode swatches and lens IDs addressable, with immutable versions across removal and revert", async () => {
  const { colors } = setup();
  const host = colors();
  await host.create({ requestId: "init" });
  const id = "été";
  const swatch = (value: string, version: string) => ({ op: "swatch" as const, swatch: { id, value, version } });
  const original = swatch("#ff0", "1");
  await host.apply({ requestId: "yellow", baseTx: "0", edits: [original,
    { op: "lens", lens: { ...lens, id: "été/1", swatchId: id } }] });
  expect(resolveLens((await colors().read()).state, "été/1", []).color).toBe("#ff0");
  const conflict = (baseTx: string, version: string) => host.apply({ requestId: "conflict-" + baseTx, baseTx,
    edits: [swatch("#f00", version)] });
  await expect(conflict("1", "1")).rejects.toThrow("SwatchVersionConflict");
  await host.apply({ requestId: "green", baseTx: "1", edits: [original, swatch("#0f0", "2")] });
  await expect(conflict("2", "1")).rejects.toThrow("SwatchVersionConflict");
  await host.revertTo({ requestId: "undo", baseTx: "2", tx: "1" });
  expect(resolveLens((await host.read()).state, "été/1", []).color).toBe("#ff0");
  await expect(conflict("3", "2")).rejects.toThrow("SwatchVersionConflict");
  await host.apply({ requestId: "remove", baseTx: "3", edits: [
    { op: "remove", kind: "lens", id: "été/1" }, { op: "remove", kind: "swatch", id },
  ] });
  await expect(conflict("4", "1")).rejects.toThrow("SwatchVersionConflict");
});

it("versions Link retries and acknowledgments independently of registry definitions or the source", async () => {
  const { book, links, recordAt, store } = setup();
  const registry = links();
  const customers = createWorkbook({ wasm: loadSheetWasm("tier0_calc"), ...store("customers") });
  await registry.create({ requestId: "init" });
  await book.create({ requestId: "init" });
  await customers.create({ requestId: "init" });
  const edits = [{ op: "set" as const, sheetId: 1, row: 1, col: 1, input: "North" }];
  await book.apply({ requestId: "set", baseTx: "0", edits });
  const sourceRev = await book.head();
  const state = link.add(link.init(), edge);
  await registry.apply({ edits: [{ op: "add", links: [edge] }], requestId: "add", baseTx: "0" });
  // The target commits, but the coordinator loses the reply. The retry reuses the receipt.
  const delivery = { requestId: "delivery-1", baseTx: "0", edits };
  const receipt = await customers.apply(delivery);
  const targetRev = await customers.head();
  const deferred = link.recordDelivery({ state, linkId: edge.id, sourceRev,
    outcome: { kind: "deferred", reason: "offline" } });
  recordAt("2");
  const request = { requestId: "retry", baseTx: "1", edits: [{ op: "recordDeliveries",
    deliveries: [{ linkId: edge.id, sourceRev, outcome: { kind: "deferred", reason: "offline" } }] }]
  } satisfies Parameters<typeof registry.apply>[0];
  expect(await registry.apply(request)).toBe(await registry.apply(request));
  recordAt("3");
  expect(await customers.apply(delivery)).toEqual(receipt);
  const outcome = { kind: "applied" as const, targetTx: targetRev.tx, targetRev,
    requestId: delivery.requestId, mappingVersion: "v1" };
  const applied = link.recordDelivery({ state: deferred, linkId: edge.id, sourceRev, outcome });
  await registry.apply({ requestId: "success", baseTx: "2", edits: [{ op: "recordDeliveries",
    deliveries: [{ linkId: edge.id, sourceRev, outcome }] }] });
  await expect(registry.revertTo({ requestId: "rewind", baseTx: "3", tx: "1" })).rejects.toThrow("ForkRequired");
  const atFailure = await history.at(registry, { recordedAtMs: "2" });
  if (atFailure.status !== "Found") throw new Error(atFailure.status);
  expect(registryAt(atFailure.point.state).cursors[0]?.retry?.reason).toBe("offline");
  expect(registryAt((await registry.read()).state)).toEqual(applied);
  const members = [{ doc: "book", tx: sourceRev.tx, digest: sourceRev.digest },
    { doc: "customers", tx: targetRev.tx, digest: targetRev.digest }];
  expect(link.checkCut({ state: registryAt(atFailure.point.state), members }).settled).toBe(false);
  expect(link.checkCut({ state: registryAt((await registry.read()).state), members }).settled).toBe(true);
  expect(await customers.head()).toEqual(targetRev);
  expect(await book.head()).toEqual(sourceRev);
  const start = await registry.pin("0"), end = await registry.pin();
  const slice = await registry.slice("0", end.tx, end);
  expect((await registry.reexecute(slice, { start, end })).state).toEqual((await registry.read()).state);
});

it("reapplies a pinned declaration across sheets in time and changed declarations to a fixed sheet", async () => {
  const { book, store, colors } = setup();
  // A Table stands in for the declaration owner. History only sees two Brain-backed documents.
  const { doc, id } = lens.selection;
  const rules = createDurableTable({ wasm: compileBuild(loadTableWasm()), store: store(doc) });
  await rules.create({ requestId: "init" });
  await book.create({ requestId: "init" });
  await rules.apply({ requestId: "define", baseTx: "0", edits: [
    { op: "createTable", name: "rules", columns: ["label", "runtime", "equals"].map(name =>
      ({ name, kind: ["text"] as const, required: true })) },
    { op: "insertRow", table: "rules", id, values: {
      label: ["text", "Unpaid"], runtime: ["text", "sheet.firstColumn/1"], equals: ["text", "due"] } },
  ] });
  const original = await rules.pin();
  const palette = colors();
  await palette.create({ requestId: "init" });
  await palette.apply({ requestId: "save", baseTx: "0", edits: [
    { op: "swatch", swatch: { id: "attention", value: "#ff0", version: "1" } },
    { op: "lens", lens: { ...lens, selection: { doc, id, pin: original } } },
  ] });
  const saved = (await palette.read()).state.records["lens/" + lens.id];
  if (saved?.kind !== "lens" || !saved.lens.selection.pin) throw new Error("MissingLens");
  const pin = saved.lens.selection.pin;
  const set = (row: number, input: string) => ({ op: "set" as const, sheetId: 1, row, col: 1, input });
  await book.apply({ requestId: "one", baseTx: "0", edits: [set(1, "due"), set(2, "paid")] });
  await book.apply({ requestId: "two", baseTx: "1", edits: [set(2, "due")] });
  await book.apply({ requestId: "three", baseTx: "2", edits: [set(1, "paid"), set(2, "paid")] });
  expect(await rules.pin()).toEqual(original);
  const sheetPin = await book.pin();
  await rules.apply({ requestId: "rename", baseTx: "1", edits: [
    { op: "updateRow", table: "rules", id, patch: { label: ["text", "Review"] } },
  ] });
  await rules.apply({ requestId: "change", baseTx: "2", edits: [
    { op: "updateRow", table: "rules", id, patch: { equals: ["text", "paid"] } },
  ] });
  const latest = await rules.pin();
  const run = (tx: string | typeof pin, inputs: string[]) => history.reapply(
    typeof tx === "string" ? { source: rules, at: { tx } } : { source: rules, pin: tx },
    book, inputs.map(tx => ({ tx })), (definitions, sheet) => {
      const rule = definitions.tables[0]?.rows.find(row => row.id === id);
      const fields = Object.fromEntries(rule!.cells.map(cell => [cell.column, cell.value[1]]));
      expect(Object.keys(fields).sort()).toEqual(["equals", "label", "runtime"]);
      if (fields.runtime !== "sheet.firstColumn/1") throw new Error("MissingEvaluator");
      const cells = sheet.cells.filter(cell => cell.sheetId === 1 && cell.col === 1 && cell.input === fields.equals);
      return { label: fields.label, matches: cells.map(cell => "A" + cell.row) };
    });
  const past = await run(pin, ["1", "2", "3", "4"]);
  expect(past).toMatchObject({ declaration: { doc, revision: { tx: "1" } }, target: "book", results: [
    { revision: { tx: "1" }, value: { label: "Unpaid", matches: ["A1"] } },
    { revision: { tx: "2" }, value: { label: "Unpaid", matches: ["A1", "A2"] } },
    { revision: { tx: "3" }, value: { label: "Unpaid", matches: [] } },
    { status: "NoMatch" },
  ] });
  expect(await run("2", ["1", "2", "3"])).toMatchObject({ results: [
    { value: { label: "Review", matches: ["A1"] } },
    { value: { label: "Review", matches: ["A1", "A2"] } },
    { value: { label: "Review", matches: [] } },
  ] });
  expect(await run("3", ["1", "2", "3"])).toMatchObject({ results: [
    { value: { label: "Review", matches: ["A2"] } },
    { value: { label: "Review", matches: [] } },
    { value: { label: "Review", matches: ["A1", "A2"] } },
  ] });
  expect(await run("4", ["1"])).toMatchObject({ status: "NoMatch" });
  await expect(run({ ...pin, commitDigest: latest.commitDigest }, ["1"])).rejects.toThrow("Conflict");
  expect(await book.pin()).toEqual(sheetPin);
  expect(await rules.pin()).toEqual(latest);
});
