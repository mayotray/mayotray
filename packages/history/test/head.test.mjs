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

async function counter(doc) {
  const entries = new Map();
  let tx = 0;
  const durable = createDurableHost({
    doc, kit, brain, storage: new MemoryStorage(), engine: "counter/1", build: "test", tier: "full", actor: "test",
    requireBuild: true, authorize: () => true, sampleRecordedAtMs: () => String(tx),
    sampleContext: () => ({ clockMs: String(tx), seed: "1", timeZone: "UTC", tzVersion: "2026e" }),
    archive: { async put(key, value) { entries.set(key, value); }, async get(key) { return entries.get(key) ?? null; } },
  });
  const host = { ...durable, kit };
  await host.create({ requestId: "create" });
  function overtakenAt(method) {
    let once = true;
    return { ...host, async [method](...args) {
      if (once) {
        once = false;
        await host.apply({ requestId: `edit-${tx}`, baseTx: String(tx++), edits: [] });
        await host.sealAndCompactThrough(String(tx));
      }
      return host[method](...args);
    } };
  }
  return { host, overtakenAt };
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

it.each(["revisionAt", "pin", "slice"])("recaptures a head overtaken during tag %s", async method => {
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
