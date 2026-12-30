import { readFileSync } from "node:fs";
import { buildDigest, compileBuild, configureWasmCache, createWasmBrainPort, loadEngine } from "@mayotray/host";
import { expect, it } from "vitest";
import { disposeWasm } from "../src/index.js";

const bytes = readFileSync(new URL(import.meta.resolve("@mayotray/brain/wasm/mayotray_brain.wasm")));
const info = { op: "info", v: 1 };

it("evicts least recently used modules without invalidating clients or build identity", async ({ onTestFinished }) => {
  const previous = configureWasmCache();
  onTestFinished(() => { configureWasmCache(previous); });
  configureWasmCache({ maxIdleInstances: 4 });
  const modules = Array.from({ length: 5 }, () => compileBuild(bytes));
  const clients = modules.slice(0, 4).map(module => loadEngine(module));
  const digest = await buildDigest(modules[0]!);
  const first = clients[0]!;
  const before = first.run(info);
  loadEngine(modules[4]!);
  expect(disposeWasm(modules[1]!)).toBe(false);
  expect(first.dispose?.()).toBe(true);
  expect(disposeWasm(modules[0]!)).toBe(false);
  expect(first.run(info)).toStrictEqual(before);
  expect(await buildDigest(modules[0]!)).toBe(digest);
  expect(disposeWasm(modules[0]!)).toBe(true);
  expect(clients[1]!.run(info)).toStrictEqual(before);
});

it("bounds idle linear memory after growth and releases raw Brain ports between bursts", () => {
  const a = new WebAssembly.Module(bytes);
  const b = new WebAssembly.Module(bytes);
  for (const module of [a, b]) {
    expect(loadEngine(module).run(info, { initialOutputCapacity: 8 * 1024 * 1024 }).ok).toBe(true);
  }
  expect(disposeWasm(a)).toBe(false);
  expect(disposeWasm(b)).toBe(true);
  const port = createWasmBrainPort(a);
  for (let i = 0; i < 2; i++) {
    expect(port.window({ after: "0", through: "1" })).toEqual({ after: "0", through: "1", count: 1 });
    expect(disposeWasm(a)).toBe(true);
  }
});
