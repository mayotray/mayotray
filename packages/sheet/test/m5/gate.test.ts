import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { compareSuite } from "./compare.js";
import type { FixtureCase, Tier } from "./compare.js";
import { compareFrames, native, packaged, wasm } from "./peer.js";

const tiers = ["tier0_calc", "tier1_table", "tier2_finance", "tier3_full"] as const;
const counts = {
  registration: [1491, 1491, 1491, 1491],
  refinement: [192, 192, 192, 192],
  "wasm-corpus": [43, 47, 48, 58],
  acyclic: [18, 44, 48, 48],
  admission: [8, 11, 18, 19],
  cancellation: [22, 23, 23, 23],
  cycles: [14, 26, 26, 85],
  "cycle-graphs": [192, 384, 576, 768],
  depth: [17, 17, 17, 17],
} as const;

function rows<T>(file: string): T[] {
  const text = readFileSync(new URL(`fixtures/${file}.jsonl`, import.meta.url), "utf8");
  return text.trimEnd().split("\n").map((line) => JSON.parse(line) as T);
}

const catalog = rows<{ name: string; minTier: Tier }>("catalog");

function pinSystemParity(cases: FixtureCase[], file: string) {
  // INFO("system") intentionally follows the Wasm oracle on both targets.
  // The raw fixture controls still pin Linux and all target-specific math.
  if (file === "registration") {
    const info = cases.find(c => c.id === "registration/3/INFO")!;
    for (const prefix of info.prefixes.slice(1)) {
      expect(prefix.nativeExpected).toBeDefined();
      delete prefix.nativeExpected;
    }
  } else if (file === "wasm-corpus") {
    const prefix = cases.find(c => c.id === "wasm")!.prefixes[0]!;
    const guest = prefix.expected.resp;
    const peer = prefix.nativeExpected!.resp;
    if (!guest.ok || !peer.ok) throw new Error("Expected successful system probes");
    const system = ({ sheetId, row, col }: { sheetId: number; row: number; col: number }) =>
      sheetId === 1 && row === 1 && col === 1;
    const cell = guest.value.state.cells.find(system)!;
    expect(cell.input).toBe('=INFO("system")');
    expect(cell.value).toEqual(["text", "browser"]);
    peer.value.state.cells.find(system)!.value = cell.value;
    peer.value.diff.changedInputs.find(system)!.after = guest.value.diff.changedInputs.find(system)!.after;
  }
}

describe.each([0, 1, 2, 3] as const)("m5-t%i", (tier) => {
  let module: WebAssembly.Module;
  beforeAll(() => {
    module = packaged(tiers[tier]);
  });
  it.each(Object.entries(counts))("%s: every prefix on Wasm and native", { timeout: 90_000 }, (file, expected) => {
    const cases = rows<FixtureCase>(file).filter((c) => c.tier === tier || (c.minTier !== undefined && c.minTier <= tier));
    if (tier === 3) pinSystemParity(cases, file);
    expect(cases.flatMap((c) => c.prefixes)).toHaveLength(expected[tier]);
    const guest = wasm(module, cases);
    compareSuite(cases, guest.results, "wasm");
    const peer = native(tiers[tier], cases);
    compareSuite(cases, peer.results, "native");
    compareFrames(cases, guest.frames, peer.frames);
    if (tier === 3 && (file === "registration" || file === "wasm-corpus")) {
      const systemValues = (results: typeof guest.results) => results.flatMap(c => c.prefixes.flatMap(({ resp }) =>
        resp.ok ? resp.value.state.cells.filter(cell => cell.input === '=INFO("system")').map(cell => cell.value) : []));
      expect(systemValues(guest.results)).toHaveLength(file === "registration" ? 2 : 1);
      expect(systemValues(peer.results)).toEqual(systemValues(guest.results));
    }
    if (file === "registration") {
      expect(catalog).toHaveLength(497);
      expect(cases.map((c) => c.function)).toEqual(catalog.map((row) => row.name));
      const probes = guest.results.map((c) => c.prefixes[1]!.resp);
      expect(probes.filter((r) => r.ok)).toHaveLength(([6, 48, 105, 497] as const)[tier]);
      expect(probes.filter((r) => !r.ok)).toHaveLength(([491, 449, 392, 0] as const)[tier]);
      for (const [i, { minTier }] of catalog.entries()) {
        const probe = probes[i]!;
        if (minTier <= tier) expect(probe.ok).toBe(true);
        else expect(probe).toEqual({
          v: 1, ok: false, code: "CapabilityNotInstalled", details: { editIndex: 2, requiredTier: tiers[minTier] },
        });
      }
    }
  });
});
