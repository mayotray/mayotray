import { createBrain } from "@mayotray/brain";
import { loadBrainWasm } from "@mayotray/brain/node";
import { createWorkerHost } from "@mayotray/cloudflare";
import { createSession, MemoryStorage } from "@mayotray/host";
import { createDurableTimeTravel } from "@mayotray/timetravel";
import { loadTimetravelWasm } from "@mayotray/timetravel/node";
import { expect, it } from "vitest";
import { durableFixtures, loadFixtureSdk, recordFixtures } from "./durable-fixtures.mjs";

const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const brain = createBrain({ wasm: loadBrainWasm() });

/** An own, permissive authorize must never hide a stricter authorizeOperation that lives on the prototype. */
class Store {
  doc = "sales";
  actor = "alex";
  brain = brain;
  storage = new MemoryStorage();
  requireBuild = true;
  authorize = () => true;
  seen = [];
  #denied = "request";
  permit(denied) { this.#denied = denied; }
  authorizeOperation(input) {
    this.seen.push(input);
    return input.phase !== this.#denied;
  }
  sampleContext() { return ctx; }
}

async function verify(store, host, engine, { init, edits, ops }) {
  const create = { requestId: "init", ...init };
  await expect(host.create(create)).rejects.toMatchObject({ code: "Forbidden" });
  store.permit("commit");
  await expect(host.create(create)).rejects.toMatchObject({ code: "Forbidden" });
  expect(await store.storage.head(store.doc)).toBeNull();
  store.permit("none");
  await host.create(create);
  const change = { requestId: "change", baseTx: "0", edits };
  store.permit("commit");
  await expect(host.apply(change)).rejects.toMatchObject({ code: "Forbidden" });
  expect((await store.storage.head(store.doc)).tx).toBe("0");
  store.permit("none");
  store.seen.length = 0;
  await host.apply(change);
  const [request, commit] = store.seen;
  expect(store.seen).toHaveLength(2);
  expect(request).toEqual({ actor: "alex", doc: "sales", action: "apply", phase: "request", engine, effects: ["write"],
    editOps: ops, resources: [{ doc: "sales" }], scope: { kind: "document" }, base: null, origin: "sdk", tool: null });
  const [entry] = await store.storage.range(store.doc, "0", "1");
  expect(commit).toEqual({ ...request, phase: "commit", base: await host.pin("0"), scope: { kind: "listed", complete: true },
    resources: entry.patch.map(({ relation, key }) => ({ doc: "sales", namespace: relation, key })) });
}

const factories = { ...durableFixtures, ...recordFixtures };
it.each(Object.keys(factories))("%s enforces a prototype authorizeOperation on direct and session stores", async name => {
  const fixture = factories[name];
  const { sdk, wasm } = await loadFixtureSdk(name);
  const factory = sdk["createDurable" + name[0].toUpperCase() + name.slice(1)];
  const extra = fixture.statelessInit && ["plan", "workflow"].includes(name) ? fixture.statelessInit(sdk) : {};
  const edits = fixture.edits(sdk);
  const ops = [...new Set(edits.map(edit => edit.op ?? edit.action))];
  const opened = [
    store => factory({ wasm, store, ...extra }),
    store => createSession(store).open(store.doc, factory, { wasm, ...extra }),
  ];
  if (name === "sheet") opened.push(store => sdk.createWorkbook(Object.assign(store, { wasm })));
  for (const open of opened) {
    const store = new Store();
    const host = open(store);
    const engine = name === "sheet" ? host.info().engine : "mayotray." + name + "/1";
    await verify(store, host, engine, { init: fixture.init?.(sdk), edits, ops });
  }
  for (const missing of [{}, { authorizeOperation: undefined }, { authorizeOperation: true }]) {
    const { authorize: _, ...store } = { ...new Store(), sampleContext: () => ctx, ...missing };
    expect(() => factory({ wasm, store, ...extra })).toThrow(/InvalidSession|InvalidRequest/);
  }
});

it("timetravel names the clock command and forwards attribution", async () => {
  const store = new Store();
  const clock = createDurableTimeTravel({ wasm: loadTimetravelWasm(), store });
  const origin = { clockId: "close", runId: "base", positionMs: "0", timeZone: "UTC", tzVersion: "2026e" };
  await expect(clock.create({ requestId: "init", origin })).rejects.toMatchObject({ code: "Forbidden" });
  store.permit("none");
  await clock.create({ requestId: "init", origin });
  store.seen.length = 0;
  const advance = { requestId: "go", expectedStep: "0", command: { op: "advanceBy", elapsedMs: "5" }, events: [] };
  await clock.send(advance, { origin: "gateway" });
  expect(store.seen).toMatchObject(["request", "commit"].map(phase =>
    ({ phase, engine: "mayotray.timetravel/1", editOps: ["advanceBy"], origin: "gateway" })));
  store.permit("commit");
  await expect(clock.send(advance)).rejects.toMatchObject({ code: "Forbidden" });
});

it("createWorkerHost keeps a prototype authorizeOperation", async () => {
  const { sdk, wasm } = await loadFixtureSdk("ledger");
  const store = Object.assign(new Store(), { kit: sdk.createLedger({ wasm }), engine: "mayotray.ledger/1", tier: "full", build: "test" });
  const host = createWorkerHost(new WebAssembly.Module(loadBrainWasm()), store);
  await expect(host.create({ requestId: "init" })).rejects.toMatchObject({ code: "Forbidden" });
  expect(store.seen).toMatchObject([{ action: "create", phase: "request" }]);
});

it("names action edits by their engine's own discriminant", async () => {
  for (const [name, edit] of [
    ["inventory", { ...durableFixtures.inventory.edits()[0], op: "read" }],
    ["commitments", { ...durableFixtures.commitments.edits()[0], kind: "read" }],
  ]) {
    const { sdk, wasm } = await loadFixtureSdk(name);
    const store = new Store();
    store.permit("none");
    const host = durableFixtures[name].open(sdk, wasm, store);
    await host.create({ requestId: "init" });
    await expect(host.apply({ requestId: "spoof", baseTx: "0", edits: [edit] })).rejects.toThrow();
    expect(store.seen.at(-1)).toMatchObject({ action: "apply", phase: "request", editOps: [edit.action] });
    expect((await host.head()).tx).toBe("0");
  }
});

it("keeps a workbook permissive only when no policy was supplied", async () => {
  const { sdk, wasm } = await loadFixtureSdk("sheet");
  await sdk.createWorkbook({ wasm }).create({ requestId: "init" });
  expect(() => sdk.createWorkbook({ wasm, authorizeOperation: undefined })).toThrow("InvalidRequest");
  await expect(sdk.createWorkbook({ wasm, authorizeOperation: () => false }).create({ requestId: "init" })).rejects.toThrow("Forbidden");
});
