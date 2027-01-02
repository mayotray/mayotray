import { readFileSync } from "node:fs";
import { canonical, compileBuild, createDurableHost, HostError, loadEngine, MemoryStorage } from "@mayotray/host";
import { expect, it } from "vitest";
import { createHistory } from "../src/index.ts";

const wasm = readFileSync(new URL(import.meta.resolve("@mayotray/history/wasm/mayotray_history.wasm")));
const guest = loadEngine(compileBuild(wasm), { kit: "mayotray.history" });
const stateAt = tx => {
  guest.run({ op: "history.select", v: 1, times: [], cutoff: "0" });
  return { tx };
};
const kit = {
  init: () => ({ state: stateAt("0") }),
  apply: ({ baseTx }) => {
    const tx = String(BigInt(baseTx) + 1n);
    return { state: stateAt(tx), diff: { v: 1, baseTx, tx } };
  },
  validate: ({ state }) => stateAt(state.tx),
  toRows: state => [{ relation: "counter", key: "0", body: canonical(state) }],
  fromRows: rows => JSON.parse(rows[0].body),
};
const brain = {
  plan: ({ baseTx, at }) => ({
    action: "stage", baseTx, at, tx: baseTx === null ? "0" : String(BigInt(baseTx) + 1n), checkpoint: baseTx === null,
  }),
  checkRead: ({ floor, at }) => {
    if (BigInt(at) < BigInt(floor)) throw new HostError("BelowFloor", { floor });
    return { tx: at };
  },
  window: ({ after, through }) => ({ after, through, count: Number(BigInt(through) - BigInt(after)) }),
  verify: ({ end }) => end,
  verifyRetained: ({ end }) => end,
};

async function counter(doc, authorize = () => true) {
  const entries = new Map();
  let tx = 0;
  const durable = createDurableHost({
    doc, kit, brain, storage: new MemoryStorage(), engine: "counter/1", build: "test", tier: "full", actor: "test",
    requireBuild: true, authorize, sampleRecordedAtMs: () => String(tx),
    sampleContext: () => ({ clockMs: String(tx), seed: "1", timeZone: "UTC", tzVersion: "2026e" }),
    archive: { async put(key, value) { entries.set(key, value); }, async get(key) { return entries.get(key) ?? null; } },
  });
  const host = { ...durable, kit };
  await host.create({ requestId: "create" });
  async function advance(compact = true) {
    await host.apply({ requestId: `edit-${tx}`, baseTx: String(tx++), edits: [] });
    if (compact) await host.sealAndCompactThrough(String(tx));
  }
  function overtakenAt(method) {
    let once = true;
    return { ...host, ...(method !== "captureSlice" && { captureSlice: undefined }), async [method](...args) {
      if (once) {
        once = false;
        await advance();
      }
      return host[method](...args);
    } };
  }
  return { host, advance, overtakenAt };
}

it("resamples an overtaken head for at, align, and reapply", async () => {
  const history = createHistory({ wasm });
  const live = await counter("live");
  const stable = await counter("stable");
  expect(await history.at(live.overtakenAt("revisionAt")))
    .toMatchObject({ status: "Found", head: { tx: "1" }, floor: "1", point: { revision: { tx: "1" } } });
  expect(await history.align([stable.host, live.overtakenAt("revisionAt")])).toMatchObject([
    { doc: "stable", status: "Found", point: { revision: { tx: "0" } } },
    { doc: "live", status: "Found", floor: "2", point: { revision: { tx: "2" } } },
  ]);
  expect(await history.reapply({ source: stable.host, at: { head: true } },
    live.overtakenAt("revisionAt"), [{ head: true }], (rule, state) => `${rule.tx}/${state.tx}`))
    .toMatchObject({ status: "Found", results: [{ status: "Found", revision: { tx: "3" }, value: "0/3" }] });
  expect(await history.at(live.host, { tx: "2" })).toMatchObject({ status: "BelowFloor" });
  expect(await history.at(live.host, { recordedAtMs: "2" })).toMatchObject({ status: "BelowFloor" });
});

it("restarts a recording-time search when compaction overtakes its probe without advancing the head", async () => {
  const history = createHistory({ wasm });
  const { host, advance } = await counter("live");
  for (let i = 0; i < 5; i++) await advance(false);
  let compact = true;
  const source = { ...host, async recording(tx) {
    if (compact) {
      compact = false;
      await host.sealAndCompactThrough("4");
    }
    return host.recording(tx);
  } };
  expect(await history.at(source, { recordedAtMs: "4" })).toMatchObject({
    status: "Found", head: { tx: "5" }, floor: "4", point: { revision: { tx: "4" } },
  });
  expect(await history.at(source, { recordedAtMs: "2" })).toMatchObject({ status: "BelowFloor", floor: "4" });
});

it.each(["revisionAt", "pin", "slice", "captureSlice"])("recaptures a head overtaken during tag %s", async method => {
  const history = createHistory({ wasm });
  const live = await counter("live");
  const stable = await counter("stable");
  await history.tag("ws", "live", [live.overtakenAt(method), stable.host]);
  expect(await history.inspect("ws", "live", [live.host, stable.host])).toMatchObject([
    { pin: { doc: "live", tx: "1" }, state: { tx: "1" } },
    { pin: { doc: "stable", tx: "0" }, state: { tx: "0" } },
  ]);

  await expect(history.tag("ws", "exact", [live.overtakenAt(method)], { tx: "1" }))
    .rejects.toMatchObject({ code: "BelowFloor" });
});

it("uses one verified slice capture without following a concurrent append", async () => {
  const history = createHistory({ wasm });
  const { host, advance } = await counter("live");
  const captures = [];
  const unexpected = () => { throw new Error("Redundant source read"); };
  const source = { ...host, revisionAt: unexpected, pin: unexpected, slice: unexpected,
    async captureSlice(tx) {
      captures.push(tx);
      if (captures.length === 1) await advance(false);
      return host.captureSlice(tx);
    },
  };
  await history.tag("ws", "head", [source]);
  await history.tag("ws", "exact", [source], { tx: "0" });
  await history.tag("ws", "timed", [source], { recordedAtMs: "0" });
  expect(captures).toEqual(["0", "0", "0"]);
  expect(await host.historyBounds()).toMatchObject({ head: { tx: "1" } });
  await host.sealAndCompactThrough("1");
  for (const name of ["head", "exact", "timed"]) {
    expect(await history.inspect("ws", name, [source])).toMatchObject([{ pin: { tx: "0" }, state: { tx: "0" } }]);
  }
  await expect(history.tag("ws", "pruned", [source], { tx: "0" })).rejects.toMatchObject({ code: "BelowFloor" });
  await expect(history.tag("ws", "pruned", [source], { recordedAtMs: "0" })).rejects.toMatchObject({ code: "BelowFloor" });
  await expect(history.tag("ws", "future", [source], { tx: "2" })).rejects.toMatchObject({ code: "NoMatch" });
  expect(captures).toEqual(["0", "0", "0"]);
});

it("refuses a recording cutoff if the captured timestamp disagrees with the winning probe", async () => {
  const history = createHistory({ wasm });
  const { host, advance } = await counter("live");
  await advance(false);
  const source = { ...host, async recording() { return { recordedAtMs: "0" }; } };
  await expect(history.tag("ws", "after-cutoff", [source], { recordedAtMs: "0" }))
    .rejects.toMatchObject({ code: "Conflict" });
  await expect(history.inspect("ws", "after-cutoff", [host])).rejects.toMatchObject({ code: "UnknownTag" });
});

it("reports an undated predecessor without requiring an executable pin", async () => {
  const history = createHistory({ wasm });
  const { host } = await counter("live");
  const source = { ...host,
    async recording() { return { recordedAtMs: null }; },
    async revisionAt(tx) { return { ...await host.revisionAt(tx), recordedAtMs: null }; },
    async captureSlice() { throw new HostError("BuildUnavailable"); },
  };
  await expect(history.tag("ws", "undated", [source], { recordedAtMs: "0" }))
    .rejects.toMatchObject({ code: "TimeUnavailable" });
});

it("refuses a captured pin that differs from the sampled head", async () => {
  const history = createHistory({ wasm });
  const { host, advance } = await counter("live");
  const source = { ...host, async captureSlice() {
    await advance(false);
    return host.captureSlice("1");
  } };
  await expect(history.tag("ws", "raced", [source])).rejects.toMatchObject({ code: "Conflict" });
  await expect(history.inspect("ws", "raced", [host])).rejects.toMatchObject({ code: "UnknownTag" });
});

it.each(["CorruptHistory", "Forbidden"])("rejects %s before binding an archived cut", async code => {
  let allowed = true;
  let stored;
  const { host } = await counter("live", () => allowed);
  const history = createHistory({ wasm, archive: {
    async put(_scope, _key, slice) { stored = structuredClone(slice); },
    async get() {
      const copy = structuredClone(stored);
      if (code === "CorruptHistory") copy.anchor.state.tx = "7";
      else allowed = false;
      return copy;
    },
  } });
  await expect(history.tag("ws", "unpublished", [host])).rejects.toMatchObject({ code });
  allowed = true;
  await expect(history.inspect("ws", "unpublished", [host])).rejects.toMatchObject({ code: "UnknownTag" });
});
