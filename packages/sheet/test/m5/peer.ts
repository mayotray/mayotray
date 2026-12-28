import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { canonical, parseCanonical, run } from "@mayotray/host";
import { compareResp } from "./compare.js";
import type { FixtureCase, Observation, Resp, Snapshot } from "./compare.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const validate = { v: 1, op: "validate" };
const integrity = { v: 1, op: "integrity" };

export function packaged(tier: string) {
  return new WebAssembly.Module(readFileSync(new URL(`../../dist/wasm/${tier}.wasm`, import.meta.url)));
}

export function wasm(module: WebAssembly.Module, cases: FixtureCase[]) {
  return observe(cases, (request, state) => {
    const frame = canonical(state ? { ...request, state } : request);
    return decoder.decode(run(module, encoder.encode(frame)));
  });
}

export function native(tier: string, cases: FixtureCase[]) {
  const program = fileURLToPath(new URL(`../../../../.blood/sheet-peers/${tier}`, import.meta.url));
  const requests = cases.flatMap(({ initial, prefixes }) => [
    initial.request, ...prefixes.flatMap(({ request }) => [request, validate, integrity]),
  ]);
  const bytes = execFileSync(program, {
    input: requests.map(canonical).join("\n") + "\n",
    maxBuffer: 32 * 1024 * 1024,
    timeout: 60_000,
  });
  const lines = decoder.decode(bytes).split("\n");
  if (lines.pop() !== "" || lines.length !== requests.length) throw new Error("Incomplete native JSONL transcript");
  let i = 0;
  return observe(cases, () => lines[i++]!);
}

export function compareFrames(cases: FixtureCase[], guest: string[], peer: string[]) {
  let index = 0;
  function shared(path: string) {
    if (guest[index] !== peer[index]) throw new Error(`${path}: native and Wasm response bytes differ`);
    index++;
  }
  for (const history of cases) {
    shared(`${history.id}.init`);
    for (const [i, { expected, nativeExpected }] of history.prefixes.entries()) {
      const path = `${history.id}[${i}]`;
      if (nativeExpected) {
        if (guest[index] !== canonical(expected.resp) || peer[index] !== canonical(nativeExpected.resp)) {
          throw new Error(`${path}.apply: incorrect target-specific response bytes`);
        }
        index++;
      } else {
        shared(`${path}.apply`);
      }
      shared(`${path}.validate`);
      shared(`${path}.integrity`);
    }
  }
  if (index !== guest.length || index !== peer.length) throw new Error("Unexpected response count");
}

function observe(cases: FixtureCase[], send: (request: object, state?: Snapshot) => string) {
  const frames: string[] = [];
  function call<T>(request: object, state?: Snapshot): T {
    const frame = send(request, state);
    frames.push(frame);
    return parseCanonical(frame) as T;
  }
  const results = cases.map((history) => {
    const initial = call<Resp<{ state: Snapshot }>>(history.initial.request);
    if (!initial.ok) throw new Error(`${history.id}: init refused with ${initial.code}`);
    let { state } = initial.value;
    const prefixes = history.prefixes.map(({ request }, i): Observation => {
      const resp = call<Observation["resp"]>(request, state);
      if (resp.ok) state = resp.value.state;
      const checked = call<Resp<{ tx: string }>>(validate, state);
      compareResp({ v: 1, ok: true, value: { tx: state.tx } }, checked, `${history.id}[${i}].validate`);
      return { resp, headTx: state.tx, integrity: call(integrity, state) };
    });
    return { id: history.id, initial, prefixes };
  });
  return { results, frames };
}
