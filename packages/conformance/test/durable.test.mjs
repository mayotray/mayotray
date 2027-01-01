import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { createBrain } from "@mayotray/brain";
import { buildDigest, canonical, compileBuild, MemoryStorage, parseCanonical } from "@mayotray/host";
import { expect, it } from "vitest";
import { durableFixtures, recordFixtures } from "./durable-fixtures.mjs";

const strictFixtures = { ...durableFixtures, ...recordFixtures };
const scope = "@mayotray/";
const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const hash = input => createHash("sha256").update(input).digest("hex");
const wasmBytes = (kit, name) => readFileSync(new URL(import.meta.resolve(`${scope}${kit}/wasm/${name}`)));

it("classifies every public Wasm SDK, with no missing or stale durable fixtures", () => {
  const packages = new URL("../../", import.meta.url);
  const discovered = [];
  const exceptions = new Map();
  for (const dir of readdirSync(packages, { withFileTypes: true })) {
    if (!dir.isDirectory()) continue;
    const path = new URL(`${dir.name}/package.json`, packages);
    if (!existsSync(path)) continue;
    const manifest = JSON.parse(readFileSync(path, "utf8"));
    if (manifest.private || !manifest.name?.startsWith(scope)) continue;
    const wasm = Object.keys(manifest.exports ?? {}).filter(key => key.endsWith(".wasm"));
    const dist = new URL("dist/", path);
    const shipsWasm = existsSync(dist) && readdirSync(dist, { recursive: true }).some(file => file.endsWith(".wasm"));
    if (wasm.length === 0 && !shipsWasm) continue;
    const kit = manifest.name.slice(scope.length);
    if (["cloudflare", "brain", "pdf", "history", "timetravel"].includes(kit)) exceptions.set(kit, wasm);
    else discovered.push(kit);
  }
  expect(discovered.sort()).toEqual(Object.keys(strictFixtures).sort());
  expect(exceptions).toEqual(new Map([
    ["brain", ["./wasm/*.wasm"]],
    ["cloudflare", ["./wasm/sheet_xlsx.wasm"]],
    ["history", ["./wasm/*.wasm"]],
    ["timetravel", ["./wasm/*.wasm"]],
    ["pdf", ["./wasm/*.wasm"]],
  ]));
});

for (const tzVersion of ["2026e", "2026f"]) {
  const shared = Object.freeze({ ...ctx, tzVersion });
  it.each(Object.entries(durableFixtures))(`%s round-trips the shared ${tzVersion} context`, async (kit, fixture) => {
    const sdk = await import(`${scope}${kit}`);
    const wasm = compileBuild(wasmBytes(kit, fixture.wasm ?? `${kit}.wasm`));
    const storage = new MemoryStorage();
    const doc = `ctx/${kit}`;
    const live = fixture.open(sdk, wasm, {
      storage, doc, actor: "runner", build: "ctx",
      brain: createBrain({ wasm: wasmBytes("brain", "mayotray_brain.wasm") }),
      sampleContext: () => shared, authorize: () => true,
    });
    expect(parseCanonical(await live.create({ requestId: "create", ...fixture.init?.(sdk) }))).toMatchObject({ ok: true });
    const applied = await live.apply({ requestId: "edit", baseTx: "0", edits: fixture.edits(sdk) });
    expect(parseCanonical(applied)).toMatchObject({ ok: true, value: { tx: "1" } });
    expect((await storage.range(doc, "0", "1"))[0].context).toBe(canonical(shared));
    const { state } = await live.snapshot();
    if (Object.hasOwn(state, "ctx")) expect(state.ctx).toEqual(shared);
  });
}

it.each(Object.entries(strictFixtures))("%s commits measured builds and reexecutes a detached slice", async (kit, fixture) => {
  const sdk = await import(`${scope}${kit}`);
  const bytes = wasmBytes(kit, fixture.wasm ?? `${kit}.wasm`);
  const digest = hash(bytes);
  const wasm = compileBuild(bytes);
  expect(await buildDigest(wasm)).toBe(digest);

  const storage = new MemoryStorage();
  const archived = new Map();
  const archiveReads = [];
  const archive = {
    async put(key, value) { archived.set(key, value); },
    async get(key) {
      archiveReads.push(key);
      return archived.get(key) ?? null;
    },
  };
  const store = {
    storage, doc: `conformance/${kit}`, actor: "runner", requireBuild: true, archive,
    build: fixture.model ? fixture.model(sdk, wasm).build : "strict-fixture",
    brain: createBrain({ wasm: wasmBytes("brain", "mayotray_brain.wasm") }),
    sampleContext: () => ctx, authorize: () => true,
  };

  const empty = storage.exportBytes();
  const opaque = fixture.open(sdk, new WebAssembly.Module(bytes), store);
  await expect(opaque.create({ requestId: "unmeasured" })).rejects.toMatchObject({ code: "BuildUnavailable" });
  expect(storage.exportBytes()).toEqual(empty);

  const live = fixture.open(sdk, wasm, store);
  const created = parseCanonical(await live.create({ requestId: "create", ...fixture.init?.(sdk) }));
  const start = await live.pin("0");
  expect(created).toMatchObject({ ok: true, value: { tx: "0", digest: start.stateDigest } });
  expect(start).toMatchObject({ doc: store.doc, tx: "0", buildDigest: digest });

  const edits = fixture.edits(sdk);
  const applied = parseCanonical(await live.apply({ requestId: "edit", baseTx: "0", edits, txMeta: { cause: "event" } }));
  const end = await live.pin();
  const snapshot = fixture.model ? await live.read() : await live.snapshot();
  expect(applied).toMatchObject({
    ok: true, value: { tx: "1", digest: end.stateDigest, truncated: false, changes: { v: 1, baseTx: "0", tx: "1" } },
  });
  expect(end).toMatchObject({ doc: store.doc, tx: "1", buildDigest: digest, stateDigest: hash(canonical(snapshot.state)) });
  expect(end.commitDigest).not.toBe(start.commitDigest);
  expect(end.commitDigest).not.toBe(end.stateDigest);

  const slice = await live.slice(start.tx, end.tx, end);
  expect(slice.schema).toBe("mayotray.slice/1");
  expect(slice.end).toEqual(end);
  expect(slice.anchor.commit).toMatchObject({ commitDigest: start.commitDigest, header: { buildDigest: digest } });
  expect(hash(canonical(slice.anchor.state))).toBe(start.stateDigest);
  expect(slice.tail).toHaveLength(1);
  const [entry] = slice.tail;
  expect(entry.commit).toMatchObject({
    commitDigest: end.commitDigest,
    header: { build: store.build, buildDigest: digest, parentCommitDigest: start.commitDigest },
  });
  expect(parseCanonical(entry.operation)).toEqual({ op: "apply", edits });
  expect(parseCanonical(entry.diff)).toEqual(applied.value.changes);
  expect(entry.patch.some(row => row.relation !== "meta")).toBe(true);

  const before = storage.exportBytes();
  const bounds = { start, end };
  const detachedStorage = new MemoryStorage();
  const beforeDetached = detachedStorage.exportBytes();
  const detachedStore = {
    ...store, storage: detachedStorage,
    authorize() { throw new Error("Detached replay must not authorize against live state"); },
  };
  const { reexecute } = fixture.open(sdk, wasm, detachedStore);
  const replay = await reexecute(slice, bounds);
  expect(replay).toEqual({ grade: "re-execute", ...snapshot });
  expect(hash(canonical(replay.state))).toBe(end.stateDigest);
  await expect(reexecute(slice, { start: { ...start, commitDigest: end.commitDigest }, end }))
    .rejects.toMatchObject({ code: "CorruptHistory" });

  const resolved = [];
  const unavailable = new Error("fixture resolver refused the measured build");
  const { reexecute: resolveExternally } = fixture.open(sdk, wasm, {
    ...detachedStore,
    resolveKit(build) {
      resolved.push(build);
      throw unavailable;
    },
  });
  await expect(resolveExternally(slice, bounds)).rejects.toBe(unavailable);
  expect(resolved).toEqual([digest]);
  expect(detachedStorage.exportBytes()).toEqual(beforeDetached);
  expect(storage.exportBytes()).toEqual(before);

  const sealed = await live.seal(end.tx);
  expect(sealed).toEqual({ key: expect.any(String), start, end });
  expect(archiveReads).toEqual([sealed.key]);
  const record = archived.get(sealed.key);
  expect(record.slice).toEqual(slice);
  expect(Object.keys(record.builds)).toEqual([digest]);
  expect(hash(record.builds[digest])).toBe(digest);
  expect(storage.exportBytes()).toEqual(before);
});

it("requires the standalone Brain identity, not a domain guest with embedded history", () => {
  for (const bytes of [wasmBytes("sheet", "tier3_full.wasm"), wasmBytes("sheet", "tier0_calc.wasm")]) {
    expect(() => createBrain({ wasm: bytes })).toThrow("EngineProtocol");
  }
});

it("classifies legacy Link as explicit registry orchestration rather than a document wrapper", async () => {
  const sdk = await import("@mayotray/link");
  expect(sdk.createDurableLink).toBeUndefined();
  const link = sdk.createLink(wasmBytes("link", "link.wasm"));
  const empty = link.init();
  const cell = col => ({ sheetCell: { sheetId: 1, row: 1, col } });
  const spec = {
    id: "publish",
    source: { doc: "input", element: cell(1) },
    target: { doc: "report", element: cell(2) },
    enabled: true, mode: "push", transform: "",
  };
  const state = link.add(empty, spec);
  const sourceRev = { engine: "mayotray.sheet/1", tx: "1", digest: "a".repeat(64) };
  const { deliveries } = link.plan({ state, sourceDoc: spec.source.doc, sourceRev, changes: [{ element: cell(1) }] });
  expect(deliveries).toMatchObject([{ action: "deliver", link: spec }]);
  const recorded = link.recordDelivery({
    state, linkId: spec.id, sourceRev, outcome: { kind: "applied", targetTx: "2", requestId: deliveries[0].requestId },
  });
  expect(recorded.cursors[0]).toMatchObject({ linkId: spec.id, lastApplied: { sourceRev, targetTx: "2" } });
  expect(empty).toEqual({ schema: 1, links: [], cursors: [] });
  expect(state.cursors.every(cursor => cursor.lastApplied === null)).toBe(true);
});

it("renders byte-identical PDFs from live and detached verified snapshots without a new journal", async () => {
  const sdk = await import("@mayotray/pdf");
  const { createDurableDoc } = await import("@mayotray/doc");
  expect(sdk.createDurablePdf).toBeUndefined();
  const pdf = sdk.createPdf({ wasm: compileBuild(wasmBytes("pdf", "mayotray_pdf.wasm")) });
  const wasm = compileBuild(wasmBytes("doc", "mayotray_doc.wasm"));
  const storage = new MemoryStorage();
  const open = storage => createDurableDoc({ wasm, store: {
    storage, doc: "memo", actor: "editor", requireBuild: true, sampleContext: () => ctx,
    authorize: () => true, brain: createBrain({ wasm: wasmBytes("brain", "mayotray_brain.wasm") }),
  } });
  const live = open(storage);
  await live.create({ requestId: "open" });
  const start = await live.pin();
  await live.apply({ requestId: "write", baseTx: "0", edits: [{
    op: "setTemplate", root: { kind: "document", title: "Status" },
    nodes: [{ kind: "section", id: "review", title: "Q1", blocks: [
      { kind: "paragraph", id: "status", rows: [[{ kind: "literal", text: "Reviewed" }]] },
    ] }],
  }] });
  const end = await live.pin();
  expect(end.tx).toBe("1");
  const { state } = await live.snapshot();
  const before = storage.exportBytes();
  const detached = new MemoryStorage();
  const empty = detached.exportBytes();
  const replay = await open(detached).reexecute(await live.slice("0"), { start, end });
  expect(replay.grade).toBe("re-execute");
  const expected = pdf.render({ kind: "doc", snapshot: state });
  expect(pdf.render({ kind: "doc", snapshot: replay.state })).toEqual(expected);
  expect(pdf.inspect({ kind: "doc", snapshot: state })).toEqual({ pages: 1, bytes: expected.bytes.length });
  expect(storage.exportBytes()).toEqual(before);
  expect(detached.exportBytes()).toEqual(empty);
});

it("classifies Sheet's XLSX subpath as a stateless codec", async () => {
  const { createSheetKit } = await import("@mayotray/sheet");
  const sdk = await import("@mayotray/sheet/xlsx");
  const module = new WebAssembly.Module(wasmBytes("sheet", "sheet_xlsx.wasm"));
  const codec = sdk.createXlsxCodec(module);
  const sheet = createSheetKit(compileBuild(wasmBytes("sheet", "tier0_calc.wasm")));
  const { state } = sheet.init({ ctx, names: [] });
  const { state: edited } = sheet.apply({ state, ctx, baseTx: "0", edits: durableFixtures.sheet.edits() });
  const file = codec.export(edited);
  const imported = sdk.createXlsxCodec(module).import(file, ctx);
  expect(sdk.createDurableXlsx).toBeUndefined();
  expect(imported.snapshot.cells).toEqual(edited.cells);
  expect(imported.staleFormulaCells).toEqual([]);
});
