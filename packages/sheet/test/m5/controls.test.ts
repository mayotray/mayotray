import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { compareCase, comparePrefix, compareSuite } from "./compare.js";
import type { FixtureCase, Observation, Resp, Snapshot, Tier } from "./compare.js";

type CatalogRow = { name: string; minTier: Tier };
type CatalogCase = FixtureCase & { tier: Tier; function: string };

function rows<T>(file: string): T[] {
  const raw = readFileSync(new URL(`fixtures/${file}.jsonl`, import.meta.url), "utf8");
  expect(raw.endsWith("\n")).toBe(true);
  return raw.slice(0, -1).split("\n").map((line) => JSON.parse(line) as T);
}

function accepted<T>(resp: Resp<T>): T {
  if (!resp.ok) throw new Error(`expected acceptance, got ${resp.code}`);
  return resp.value;
}

function pick(cases: FixtureCase[], id: string): FixtureCase {
  const hit = cases.find((c) => c.id === id);
  if (!hit) throw new Error(`fixture not found: ${id}`);
  return hit;
}

function prefix(cases: FixtureCase[], id: string, index = 0): Observation {
  const hit = pick(cases, id).prefixes[index];
  if (!hit) throw new Error(`prefix not found: ${id}[${index}]`);
  return hit.expected;
}

function cell(state: Snapshot, row: number, col = 1, sheetId = 1) {
  const hit = state.cells.find((c) => c.sheetId === sheetId && c.row === row && c.col === col);
  if (!hit) throw new Error(`missing fixture cell ${sheetId}:${row}:${col}`);
  return hit;
}

function observation(fixture: FixtureCase) {
  return structuredClone({
    id: fixture.id,
    initial: fixture.initial.resp,
    prefixes: fixture.prefixes.map(({ expected }) => expected),
  });
}

const catalog = rows<CatalogRow>("catalog");
const registration = rows<CatalogCase>("registration");
const refinement = rows<CatalogCase & { sample: number[] }>("refinement");
const corpus = rows<FixtureCase>("wasm-corpus");
const cycles = rows<FixtureCase>("cycles");
const graphs = rows<FixtureCase>("cycle-graphs");
const cancellation = rows<FixtureCase>("cancellation");
const depth = rows<FixtureCase>("depth");
const acyclic = rows<FixtureCase>("acyclic");
const admission = rows<FixtureCase>("admission");
const all = [...registration, ...refinement, ...corpus, ...cycles, ...graphs, ...cancellation,
  ...depth, ...acyclic, ...admission];
const tierNames = ["tier0_calc", "tier1_table", "tier2_finance", "tier3_full"] as const;

describe("frozen M5 provenance and coverage", () => {
  test("pins the entire fixture directory by content and exact inventory", () => {
    const root = new URL("fixtures/", import.meta.url);
    const pins = JSON.parse(readFileSync(new URL("pins.json", import.meta.url), "utf8")) as {
      format: number;
      source: { commit: string };
      ironCalcCommit: string;
      oracleInventory: { files: number; sha256: string };
      upstreamWasmResponsesSha256: string;
      generatorSeed: number;
      targetProfiles: Record<string, string>;
      fixtures: Record<string, string>;
    };
    expect(pins.format).toBe(2);
    expect(pins.source.commit).toBe("d82a8a791e327e404055edc72307a8a3f981c4e6");
    expect(pins.ironCalcCommit).toBe("4a720464316d49ab6f00dd0365c59e8f79db8cf5");
    expect(pins.oracleInventory).toMatchObject({
      files: 1068, sha256: "cdf18b93889328d9c29516037d3b5d122873536898e18773eb36f658e280fb9b",
    });
    expect(pins.upstreamWasmResponsesSha256).toBe("7afc164e0d8e695e5e8f921510d36c39d1b8edba0099d86f0fbeeedb1f6bd1e5");
    expect(pins.generatorSeed).toBe(49158621578);
    expect(pins.targetProfiles).toMatchObject({
      wasmValueOracle: "wasm32-unknown-unknown/release/Node",
      nativeValueOracle: "x86_64-unknown-linux-gnu/release",
      cycleCutOracle: "x86_64-unknown-linux-gnu/debug",
    });
    const files = readdirSync(root).sort();
    expect(files).toEqual(Object.keys(pins.fixtures).sort());
    expect(files).toEqual(["acyclic", "admission", "cancellation", "catalog", "cycle-graphs", "cycles",
      "depth", "refinement", "registration", "wasm-corpus"].map((f) => `${f}.jsonl`));
    for (const file of files) {
      const actual = createHash("sha256").update(readFileSync(new URL(file, root))).digest("hex");
      expect(actual, file).toBe(pins.fixtures[file]);
    }
  });

  test("covers all 497 unique names, with independently pinned minimum tiers", () => {
    const names = catalog.map(({ name }) => name);
    expect(names).toHaveLength(497);
    expect(names).toEqual([...new Set(names)].sort());
    expect([0, 1, 2, 3].map((t) => catalog.filter((row) => row.minTier <= t).length)).toEqual([6, 48, 105, 497]);
    expect(catalog.filter(({ minTier }) => minTier === 0).map(({ name }) => name)).toEqual(
      ["AVERAGE", "IF", "MAX", "MIN", "ROUND", "SUM"],
    );
  });

  test("preserves the exact Tier 0–2 fixture bytes when appending Tier 3 histories", () => {
    const oldDigests = {
      admission: "a1b36bb438dd8d11f8ecf499ca82f93a6d9166f21845fd209f41f32d5e46aa0e",
      "cycle-graphs": "babbeeb07c097475247255fe0343839b5b098f4b5561a4de8647f3f8b40d57dc",
      cycles: "98701796bb4d36f5948c78c4e6d711be14a88bcbd5dff9ceb54428ad4b78d96b",
      refinement: "f0b70a83aef55fce1d2c61ff4dea82b6c329c4687a97bd69d3e15fc5a3c4acad",
      registration: "4e50f7caf8f6555bcfa8fd598c2a1c827c660fbb6e27e61da1c18cedbca47c72",
      "wasm-corpus": "b06a8f9d24887dde4add6774751b6256c853251e83e7790a1514a54e19e1f464",
    };
    for (const [file, digest] of Object.entries(oldDigests)) {
      const lines = readFileSync(new URL(`fixtures/${file}.jsonl`, import.meta.url), "utf8").trimEnd().split("\n");
      const tier3 = lines.findIndex((line) => {
        const c = JSON.parse(line) as FixtureCase;
        return (c.tier ?? c.minTier) === 3;
      });
      expect(tier3).toBeGreaterThan(0);
      expect(createHash("sha256").update(lines.slice(0, tier3).join("\n") + "\n").digest("hex"), file).toBe(digest);
    }
  });

  test.each([0, 1, 2, 3] as const)("freezes all 497 registration histories and 64 refinement histories for tier %s", (tier) => {
    const forced = registration.filter((c) => c.tier === tier);
    const generated = refinement.filter((c) => c.tier === tier);
    expect(forced.map((c) => c.function)).toEqual(catalog.map(({ name }) => name));
    expect(generated).toHaveLength(64);
    expect(generated.map((c) => c.id)).toEqual(Array.from({ length: 64 }, (_, i) => `refinement/${tier}/${i}`));
    const enabled = catalog.filter(({ minTier }) => minTier <= tier);
    const minima = new Map(catalog.map(({ name, minTier }) => [name, minTier]));
    expect(forced.filter((c) => c.prefixes[1]?.expected.resp.ok)).toHaveLength(([6, 48, 105, 497] as const)[tier]);
    expect(forced.filter((c) => !c.prefixes[1]?.expected.resp.ok)).toHaveLength(([491, 449, 392, 0] as const)[tier]);
    for (const c of forced.filter((row) => row.prefixes[1]?.expected.resp.ok && minima.get(row.function) !== 3)) {
      for (const { expected, nativeExpected } of c.prefixes.slice(1)) {
        expect(cell(accepted(expected.resp).state, 12, 5).value[0], c.id).not.toBe("error");
        if (nativeExpected) expect(cell(accepted(nativeExpected.resp).state, 12, 5).value[0], c.id).not.toBe("error");
      }
    }
    expect(generated.some((c) => c.prefixes[1]?.expected.resp.ok)).toBe(true);
    expect(generated.filter((c) => !c.prefixes[1]?.expected.resp.ok)).toHaveLength(([35, 27, 28, 0] as const)[tier]);
    for (const c of generated) {
      const [index, x, y, shape, offset] = c.sample as [number, number, number, number, number];
      expect(index).toBeGreaterThanOrEqual(0);
      expect(index).toBeLessThan(497);
      expect(x).toBeGreaterThanOrEqual(-500);
      expect(x).toBeLessThan(500);
      expect(y).toBeGreaterThanOrEqual(1);
      expect(y).toBeLessThanOrEqual(16);
      expect(shape).toBeGreaterThanOrEqual(0);
      expect(shape).toBeLessThan(6);
      expect(offset).toBeGreaterThanOrEqual(1);
      expect(offset).toBeLessThanOrEqual(95);
      const eligible = shape % 2 === 0 ? enabled : catalog;
      expect(c.function).toBe(eligible[index % eligible.length]?.name);
    }
    for (const c of [...forced, ...generated]) {
      expect(c.prefixes, c.id).toHaveLength(3);
      const [, middle, last] = c.prefixes as [unknown, FixtureCase["prefixes"][number], FixtureCase["prefixes"][number]];
      const minimum = minima.get(c.function);
      if (minimum === undefined) throw new Error(`unexpected function ${c.function}`);
      if (minimum <= tier) {
        expect(middle.expected.resp.ok, c.id).toBe(true);
        expect(accepted(last.expected.resp).state.sheets).toEqual([{ sheetId: 1, name: "Sheet1" },
          { sheetId: 37, name: "Side" }]);
        expect(last.expected.headTx).toBe("3");
      } else {
        expect(middle.expected.resp).toEqual({ v: 1, ok: false, code: "CapabilityNotInstalled",
          details: { requiredTier: tierNames[minimum], editIndex: 2 } });
        expect(last.expected.headTx).toBe("2");
        expect(accepted(last.expected.resp).state.sheets).toEqual([{ sheetId: 1, name: "Sheet1" }]);
      }
    }
  });

  test("includes every applicable Wasm corpus snapshot and all its transaction prefixes", () => {
    for (const [tier, sourceCount, comparisons] of [[0, 41, 43], [1, 45, 47], [2, 46, 48], [3, 56, 58]] as const) {
      const applicable = corpus.filter((c) => (c.minTier ?? 3) <= tier);
      expect(new Set(applicable.flatMap((c) => c.sourceCases ?? [])).size).toBe(sourceCount);
      expect(applicable.flatMap((c) => c.prefixes)).toHaveLength(comparisons);
    }
    const state = accepted(prefix(corpus, "spill", 1).resp).state;
    expect(state.spills).toEqual([
      { sheetId: 1, row: 1, col: 2, height: 3, width: 1 },
      { sheetId: 1, row: 1, col: 3, height: 4, width: 1 },
      { sheetId: 1, row: 1, col: 4, height: 2, width: 1 },
    ]);
    expect(prefix(corpus, "nest65", 1).resp).toEqual({
      v: 1, ok: false, code: "FormulaNestingExceeded", details: { editIndex: 1 },
    });
  });

  test("distinguishes Tier 3 formula errors, scalars, singleton arrays and multi-cell spills", () => {
    for (const i of [1, 2]) {
      const outcomes: Record<string, number> = {};
      const singletons: string[] = [];
      for (const c of registration.filter((r) => r.tier === 3)) {
        const { state } = accepted(c.prefixes[i]!.expected.resp);
        const value = cell(state, 12, 5).value;
        const kind = value[0] === "error" ? value[1] : value[0];
        outcomes[kind] = (outcomes[kind] ?? 0) + 1;
        if (state.spills.some((s) => s.height === 1 && s.width === 1)) singletons.push(c.function);
      }
      expect(outcomes).toEqual({
        number: 183, text: 42, boolean: 17, "#ERROR!": 192, "#NUM!": 33, "#DIV/0!": 9,
        "#VALUE!": 8, "#N/A": 7, "#N/IMPL!": 5, "#REF!": 1,
      });
      expect(singletons).toEqual(["HSTACK", "MINVERSE", "TOCOL", "TOROW", "TRANSPOSE", "TREND", "TRIMRANGE", "VSTACK"]);
      expect(accepted(prefix(refinement, "refinement/3/16", i).resp).state.spills).toEqual([
        { sheetId: 1, row: 64, col: 5, height: 1, width: 1 },
      ]);
      expect(accepted(prefix(refinement, "refinement/3/49", i).resp).state.spills).toEqual([]);
      const matrix = accepted(prefix(registration, "registration/3/MUNIT", i).resp).state;
      expect(matrix.spills).toEqual([{ sheetId: 1, row: 12, col: 5, height: 3, width: 3 }]);
      expect(cell(matrix, 14, 7)).toMatchObject({
        kind: "spill", anchor: { sheetId: 1, row: 12, col: 5 }, value: ["number", "3ff0000000000000"],
      });
    }
  });

  test("pins live clocks, case-insensitive names, bad zones and post-transition local dates", () => {
    const first = accepted(prefix(corpus, "clock").resp);
    const next = accepted(prefix(corpus, "clock", 1).resp);
    expect([first.state.ctx.clockMs, next.state.ctx.clockMs]).toEqual(["1711846800000", "1730000000000"]);
    expect(cell(first.state, 3).value).toEqual(["number", "40e628c8aaaaaaab"]);
    expect(cell(next.state, 3).value).toEqual(["number", "40e6430c12f684be"]);
    expect(cell(next.state, 7).value).toEqual(["error", "#VALUE!"]);
    expect(next.diff.recomputedDependents.map((d) => d.row)).toEqual([1, 2, 3, 4, 5, 6]);
    const zones = accepted(prefix(corpus, "zone-case").resp).state;
    expect(zones.cells.map((c) => c.value)).toEqual(Array(3).fill(["number", "40e628baaaaaaaab"]));
    for (const [id, bits] of [["vancouver-winter-midnight", "40e6a2a000000000"],
      ["new-york-midnight-after-2100-spring-forward", "40f1da4000000000"]] as const) {
      expect(cell(accepted(prefix(corpus, id).resp).state, 1).value).toEqual(["number", bits]);
    }
  });

  test("exercises all 16 nonvolatile Tier 3 date functions with live numeric results", () => {
    const functions = new Set<string>();
    for (const [name, dependents] of [["date-intervals", 11], ["time-parts", 4], ["work-calendar", 6]] as const) {
      const c = pick(admission, `admit/${name}`);
      expect(c.tier).toBe(3);
      expect(c.prefixes).toHaveLength(2);
      for (const { expected, nativeExpected } of c.prefixes) {
        expect(nativeExpected).toBeUndefined();
        for (const input of accepted(expected.resp).state.cells) {
          expect(input.value[0], input.input ?? c.id).toBe("number");
          const direct = /^=([A-Z0-9.]+)\(/.exec(input.input ?? "")?.[1];
          if (direct && direct !== "DATE") functions.add(direct);
        }
      }
      expect(accepted(c.prefixes[1]!.expected.resp).diff.recomputedDependents).toHaveLength(dependents);
    }
    expect([...functions].sort()).toEqual([
      "DATEDIF", "DATEVALUE", "DAYS", "DAYS360", "HOUR", "ISOWEEKNUM", "MINUTE", "NETWORKDAYS", "NETWORKDAYS.INTL",
      "SECOND", "TIME", "TIMEVALUE", "WEEKNUM", "WORKDAY", "WORKDAY.INTL", "YEARFRAC",
    ]);
    const dates = accepted(prefix(admission, "admit/date-intervals").resp).state;
    expect(cell(dates, 1).value).toEqual(["number", "40e624e000000000"]);
    expect(cell(dates, 6, 2).value).toEqual(["number", "404a800000000000"]);
    expect(dates.cells.filter((c) => c.col === 3).map((c) => c.value)).toEqual([
      "3ff160b60b60b60b", "3ff155ccdebb0274", "3ff199999999999a", "3ff15be123c515be", "3ff160b60b60b60b",
    ].map((bits) => ["number", bits]));
    const parts = accepted(prefix(admission, "admit/time-parts", 1).resp).state;
    expect(cell(parts, 2).value).toEqual(["number", "3f6c71c71c71c71c"]);
    expect(cell(parts, 4, 2).value).toEqual(["number", "0000000000000000"]);
    const holiday = accepted(prefix(admission, "admit/work-calendar", 1).resp);
    expect(holiday.diff.changedInputs.map((c) => [c.row, c.col])).toEqual([[1, 2]]);
    expect(holiday.diff.recomputedDependents.map((c) => c.after)).toEqual([
      "40e634a000000000", "40e634a000000000", "4022000000000000", "4020000000000000", "40e6346000000000", "c020000000000000",
    ].map((bits) => ["number", bits]));
  });

  test("pins row-major keyed draws, sibling independence and rollback of the transaction key", () => {
    const random = accepted(prefix(corpus, "random0").resp).state;
    expect(random.cells.map((c) => c.value)).toEqual([
      "3fc7acbcbcb2fa8c", "3febfe959d43f27b", "3fb4ed46d63d32d0",
      "4055000000000000", "3fb8eef70f1de7f0", "3fdab1dbc5942b2e",
    ].map((bits) => ["number", bits]));
    const baseline = pick(cycles, "entropy/sibling=False").prefixes;
    const sibling = pick(cycles, "entropy/sibling=True").prefixes;
    expect(baseline.map((p) => p.request.ctx.seed)).toEqual([
      "8065326436671898401", "8065326436671898401", "0", "9223372036854775807",
    ]);
    for (const [i, p] of baseline.entries()) {
      const withSibling = accepted(sibling[i]!.expected.resp).state;
      expect(withSibling.cells.slice(1)).toEqual(accepted(p.expected.resp).state.cells);
    }
    const failed = "entropy/failed-batch-preserves-tx-key";
    expect(prefix(cycles, failed, 1)).toMatchObject({
      headTx: "1", resp: { ok: false, code: "FormulaNestingExceeded", details: { editIndex: 1 } },
    });
    const after = prefix(cycles, failed, 2);
    expect(after).toEqual(baseline[1]!.expected);
    expect(cell(accepted(after.resp).state, 1, 2, 3700400123).value).toEqual(["number", "3fd62dca5115433e"]);
  });

  test("dynamic value reads can pin loops without creating static SCCs", () => {
    const retarget = pick(cycles, "retarget").prefixes;
    expect(retarget.map((p) => accepted(p.expected.integrity).cycles)).toEqual([[], [], [], []]);
    expect(retarget.map((p) => cell(accepted(p.expected.resp).state, 1).value)).toEqual([
      ["error", "#CIRC!"], ["number", "402a000000000000"], ["number", "4031000000000000"], ["error", "#CIRC!"],
    ]);
    const range = pick(cycles, "range-interior").prefixes;
    expect(range.map((p) => cell(accepted(p.expected.resp).state, 1).value)).toEqual([
      ["error", "#CIRC!"], ["error", "#CIRC!"], ["number", "402c000000000000"],
    ]);
    expect(cell(accepted(prefix(cycles, "dynamic-reference-metadata").resp).state, 1).value)
      .toEqual(["number", "3ff0000000000000"]);
    expect(cell(accepted(prefix(corpus, "masked-dynamic").resp).state, 1).value).toEqual(["error", "#CIRC!"]);
    expect(cell(accepted(prefix(corpus, "masked-inactive").resp).state, 1).value).toEqual(["number", "401c000000000000"]);
  });

  test("limits target differences to pinned numeric and system cells and their corresponding diff values", () => {
    const differences = all.flatMap(({ id, prefixes }) =>
      prefixes.flatMap((p, i) => p.nativeExpected ? [`${id}/${i + 1}`] : []));
    const checked: string[] = [];
    type Witness = [row: number, col: number, wasm: string, native: string, kind?: "number" | "text"];
    function witness(id: string, tx: number, ...values: Witness[]) {
      const { expected, nativeExpected } = pick(all, id).prefixes[tx - 1]!;
      const alternate = structuredClone(expected);
      const { state, diff } = accepted(alternate.resp);
      for (const [row, col, wasm, native, kind = "number"] of values) {
        const input = cell(state, row, col);
        expect(input.value, id).toEqual([kind, wasm]);
        input.value = kind === "text" ? ["text", native] : ["number", native];
        for (const change of [...diff.changedInputs, ...diff.recomputedDependents]) {
          if (change.sheetId === 1 && change.row === row && change.col === col) {
            expect(change.after, id).toEqual([kind, wasm]);
            change.after = input.value;
          }
        }
      }
      expect(nativeExpected, `${id}/${tx}`).toEqual(alternate);
      checked.push(`${id}/${tx}`);
    }
    for (const [name, wasm, native] of [
      ["CUMIPMT", "c04bbf9099c93976", "c04bbf9099c93975"],
      ["CUMPRINC", "c06c85d47f15a458", "c06c85d47f15a45e"],
      ["FV", "4070c3de63f9a7c0", "4070c3de63f9a7bc"],
      ["IPMT", "c03282413eda0789", "c03282413eda0788"],
      ["ODDFYIELD", "3fb4a9dffc779cca", "3fb4a9dffc779ccb"],
      ["PMT", "3ffe425278c5edd5", "3ffe425278c5edda"],
      ["PPMT", "c05303401ea41fec", "c05303401ea41ff0"],
      ["PV", "406a7037e7d7b33d", "406a7037e7d7b339"],
      ["YIELD", "3faca072a574f621", "3faca072a574f62a"],
    ] as const) {
      for (const tx of [2, 3]) {
        witness(`registration/2/${name}`, tx, [12, 5, wasm, native]);
        witness(`registration/3/${name}`, tx, [12, 5, wasm, native]);
        if (name === "ODDFYIELD") witness("refinement/2/44", tx, [35, 5, wasm, native]);
        if (name === "YIELD") witness("refinement/2/62", tx, [31, 5, wasm, native]);
      }
    }
    witness("registration/2/XIRR", 3, [12, 5, "3ff4b921ca2a19a6", "3ff4b921ca2a19a5"]);
    witness("registration/3/XIRR", 3, [12, 5, "3ff4b921ca2a19a6", "3ff4b921ca2a19a5"]);
    for (const tx of [2, 3]) {
      witness("registration/3/COS", tx, [12, 5, "bfdcad3cf5de6a66", "bfdcad3cf5de6a65"]);
      witness("registration/3/COT", tx, [12, 5, "3fe009da6b690594", "3fe009da6b690593"]);
      witness("registration/3/INFO", tx, [12, 5, "browser", "linux", "text"]);
    }
    witness("wasm", 1, [1, 1, "browser", "linux", "text"], [3, 1, "402114580b45d475", "402114580b45d474"],
      [6, 1, "3ffcffd73bfbf615", "3ffcffd73bfbf619"]);
    witness("finance", 1, [6, 1, "3fc39ca6daf49579", "3fc39ca6daf49578"],
      [7, 1, "3f7953c754e246d2", "3f7953c754e242fe"]);
    witness("controls", 1, [2, 1, "3fc39ca6daf49579", "3fc39ca6daf49578"]);
    expect(differences.sort()).toEqual(checked.sort());
  });

  test("covers T2 lexical rollback, local bindings and workbook names", () => {
    for (const [id, i, editIndex] of [["dead-first-lexical-t2", 1, 1], ["ordered-paste", 0, 2]] as const) {
      const refused = prefix(admission, `admit/${id}`, i);
      expect(refused.resp).toEqual({ v: 1, ok: false, code: "CapabilityNotInstalled",
        details: { editIndex, requiredTier: "tier3_full" } });
      expect(refused.headTx).toBe(String(i));
      expect(prefix(admission, `admit/${id}`, i + 1).headTx).toBe(String(i + 1));
    }
    const local = accepted(prefix(admission, "admit/local-bindings").resp).state;
    expect(local.cells.map((c) => c.value)).toEqual([
      ...Array(3).fill(["number", "4014000000000000"]), ["error", "#NAME?"], ["text", 'a "PI(" label'],
    ]);
    const signed = accepted(prefix(admission, "admit/ordered-paste", 1).resp);
    expect(cell(signed.state, 12, 5)).toMatchObject({
      input: "+sLn\t(12,0,2)", kind: "formula", value: ["number", "4018000000000000"],
    });
    expect(signed.diff.changedInputs[0]?.formulaHash).toBeNull();
    const grouped = accepted(prefix(admission, "admit/reference-grouping").resp).state;
    expect(cell(grouped, 12, 5).value).toEqual(["number", "c04b000000000000"]);
    expect(cell(grouped, 13, 5).value).toEqual(["error", "#VALUE!"]);
    for (const [id, bits] of [["payout", "4020000000000000"], ["lambda", "4018000000000000"],
      ["budget", "4014000000000000"]] as const) {
      const fixture = pick(admission, `admit/name-${id}`);
      const { state, diff } = accepted(fixture.prefixes[0]!.expected.resp);
      expect(state.names.length).toBeGreaterThan(0);
      expect([state.names, diff.namesBefore, diff.namesAfter]).toEqual(Array(3).fill(fixture.initial.request.names));
      expect(cell(state, 2).value).toEqual(["number", bits]);
    }
  });

  test("distinguishes dormant, executed, recovered, and erased SCCs", () => {
    expect(cycles).toHaveLength(52);
    expect(cycles.filter((c) => c.minTier !== 3)).toHaveLength(9);
    expect(graphs).toHaveLength(256);
    expect(graphs.filter((g) => g.minTier === 0)).toHaveLength(64);
    expect(graphs.filter((g) => g.minTier === 1)).toHaveLength(64);
    expect(graphs.filter((g) => g.minTier === 2)).toHaveLength(64);
    expect(graphs.filter((g) => g.minTier === 3)).toHaveLength(64);
    for (const graph of graphs) {
      expect(graph.prefixes).toHaveLength(3);
      const findings = graph.prefixes.map((p) => accepted(p.expected.integrity).cycles);
      expect(findings[0]?.length).toBeGreaterThanOrEqual(3);
      expect(findings[1]).toEqual(findings[0]);
      expect(findings[2]).toEqual(findings[0]);
      if (graph.minTier === 2) {
        const states = graph.prefixes.map((p) => accepted(p.expected.resp).state);
        const row = (graph.sample as [number, ...unknown[]])[0];
        expect(states.map((s) => cell(s, 3, 11).value)).toEqual([["text", "No"], ["text", "Yes"], ["text", "No"]]);
        expect(cell(states[0]!, row, 13).input).toMatch(/^=LET\(rate,0.1,NPV\(rate,(Sheet1|West)!A\d+\)\)$/);
        expect(states.map((s) => cell(s, row, 13).value[0])).toEqual(["number", "error", "number"]);
        expect(cell(states[1]!, row, 13).value).toEqual(["error", "#CIRC!"]);
        expect(states.map((s) => cell(s, row, 14).value)).toEqual(Array(3).fill(["error", "#CIRC!"]));
        expect(states[2]?.cells).toEqual(states[0]?.cells);
      }
      if (graph.minTier === 3) {
        const states = graph.prefixes.map((p) => accepted(p.expected.resp).state);
        const row = (graph.sample as [number, ...unknown[]])[0];
        expect(states.map((s) => cell(s, row, 13).value)).toEqual([
          ["boolean", false], ["error", "#CIRC!"], ["boolean", false],
        ]);
        expect(states.map((s) => cell(s, row, 14).value)).toEqual(Array(3).fill(["boolean", true]));
        expect(states[2]?.cells).toEqual(states[0]?.cells);
      }
    }
    const caught = pick(cycles, "member-pin").prefixes.map(({ expected }) => expected);
    expect(caught.map((p) => accepted(p.integrity).cycles)).toEqual([
      [{ sheetId: 1, row: 1, col: 1 }], [{ sheetId: 1, row: 1, col: 1 }],
      [{ sheetId: 1, row: 1, col: 1 }], [],
    ].map((group) => group.length ? [group] : []));
    expect(caught.map((p) => cell(accepted(p.resp).state, 1).value)).toEqual([
      ["number", "401c000000000000"], ["error", "#CIRC!"], ["number", "401c000000000000"],
      ["number", "401c000000000000"],
    ]);
    expect(cell(accepted(prefix(cycles, "member-pin", 1).resp).state, 1, 2).value).toEqual(
      ["number", "4045000000000000"],
    );
  });

  test("pins cancellation modes, signed zero, nesting limits and acyclic DAG prefixes", () => {
    expect(cancellation).toHaveLength(23);
    const signed = accepted(prefix(cancellation, "cancel/signed").resp).state;
    expect(cell(signed, 1).value).toEqual(["number", "8000000000000000"]);
    expect(cell(signed, 3).value).toEqual(["number", "0000000000000000"]);
    expect(cell(signed, 4).value).toEqual(["number", "3c90000000000000"]);
    expect(depth).toHaveLength(7);
    for (const name of ["calls", "groups", "unary", "binary-tree", "mixed"]) {
      const fixture = pick(depth, `depth/${name}`);
      expect(fixture.prefixes).toHaveLength(3);
      expect(cell(accepted(prefix(depth, fixture.id).resp).state, 1).value).toEqual(["number", "401c000000000000"]);
      expect(prefix(depth, fixture.id, 1).resp).toEqual({
        v: 1, ok: false, code: "FormulaNestingExceeded", details: { editIndex: 1 },
      });
      const after = accepted(prefix(depth, fixture.id, 2).resp).state;
      expect(after.tx).toBe("2");
      expect(cell(after, 1, 3).value).toEqual(["number", "4039000000000000"]);
    }
    expect(acyclic.filter((c) => c.minTier === 0).flatMap((c) => c.prefixes)).toHaveLength(18);
    expect(acyclic.filter((c) => c.minTier !== 2).flatMap((c) => c.prefixes)).toHaveLength(44);
    expect(acyclic.flatMap((c) => c.prefixes)).toHaveLength(48);
    const loans = pick(acyclic, "amortization").prefixes;
    expect(loans).toHaveLength(3);
    for (const { expected } of loans) {
      const { state } = accepted(expected.resp);
      expect(state.cells).toHaveLength(115);
      expect(cell(state, 1, 4).input).toBe("=-PMT(B1/12,C1,A1)");
      expect(cell(state, 38, 1).input).toBe("=A37-C37");
      expect(cell(state, 1, 6).value).toEqual(["boolean", true]);
    }
    for (const c of acyclic) {
      expect(c.prefixes.every((p) => accepted(p.expected.integrity).cycles.length === 0)).toBe(true);
    }
  });

  test("pins typed binary64, versioned tx progression, exact no-op and dependent diffs", () => {
    expect(new Set(all.map(({ id }) => id)).size).toBe(all.length);
    for (const fixture of all) {
      let head = 0n;
      expect(accepted(fixture.initial.resp).state.tx).toBe("0");
      expect(fixture.prefixes.length).toBeGreaterThan(0);
      for (const { request, expected } of fixture.prefixes) {
        expect(request.baseTx, fixture.id).toBe(String(head));
        if (expected.resp.ok) {
          const { diff, state } = expected.resp.value;
          expect(diff.baseTx, fixture.id).toBe(String(head));
          head++;
          expect([diff.tx, state.tx, state.calcTx], fixture.id).toEqual(Array(3).fill(String(head)));
          for (const { value } of state.cells) {
            if (value[0] === "number" && !/^[0-9a-f]{16}$/.test(value[1])) {
              throw new Error(`${fixture.id}: non-binary64 number ${JSON.stringify(value)}`);
            }
          }
        }
        expect(expected.headTx, fixture.id).toBe(String(head));
      }
    }
    const noops = accepted(prefix(admission, "apply/sparse-noops", 1).resp).diff;
    expect(noops.changedInputs).toHaveLength(3);
    expect(noops.changedInputs.every(({ before, after }) => JSON.stringify(before) === JSON.stringify(after))).toBe(true);
    expect(noops.changedInputs[1]?.formulaHash).toBe("78963ea477c45e2a");
    expect(noops.recomputedDependents).toEqual([]);
    expect(accepted(prefix(admission, "apply/sparse-noops", 2).resp).diff.recomputedDependents).toEqual([
      { sheetId: 1, row: 1, col: 2, before: ["number", "4008000000000000"], after: ["number", "4010000000000000"],
        formulaHash: "78963ea477c45e2a" },
    ]);
  });
});

describe("strict comparison rejects real fixture mutants", () => {
  test("rejects a native answer on Wasm and vice versa, even at one ULP", () => {
    const fixture = pick(acyclic, "controls");
    const guest = observation(fixture);
    const peer = observation(fixture);
    peer.prefixes[0] = structuredClone(fixture.prefixes[0]!.nativeExpected!);
    compareSuite([fixture], [guest], "wasm");
    compareSuite([fixture], [peer], "native");
    expect(() => compareSuite([fixture], [peer], "wasm")).toThrow(/3fc39ca6daf49579.*3fc39ca6daf49578/);
    expect(() => compareSuite([fixture], [guest], "native")).toThrow(/3fc39ca6daf49578.*3fc39ca6daf49579/);
    accepted(peer.prefixes[0].resp).diff.changedInputs[1]!.after = ["number", "3fc39ca6daf49579"];
    expect(() => compareSuite([fixture], [peer], "native")).toThrow(/diff\.changedInputs\[1\]\.after/);
  });

  function mutate(name: string, get: () => Observation, change: (actual: Observation) => void, at: RegExp) {
    test(name, () => {
      const expected = get();
      const actual = structuredClone(expected);
      expect(() => comparePrefix(expected, actual)).not.toThrow();
      change(actual);
      expect(() => comparePrefix(expected, actual)).toThrow(at);
    });
  }
  const arith = () => prefix(corpus, "arith");
  const spill = () => prefix(corpus, "spill");
  const signed = () => prefix(cancellation, "cancel/signed");
  const refusal = () => prefix(registration, "registration/0/XLOOKUP", 1);

  mutate("rejects a Tier 3 formula error turned into a capability refusal",
    () => prefix(registration, "registration/3/PI", 1), (m) => {
      m.resp = { v: 1, ok: false, code: "CapabilityNotInstalled", details: { requiredTier: "tier3_full", editIndex: 2 } };
    }, /resp\.ok: expected true, got false/);
  mutate("rejects native system identification on Wasm", () => prefix(corpus, "wasm"), (m) => {
    cell(accepted(m.resp).state, 1).value = ["text", "linux"];
  }, /value\[1\].*browser.*linux/);
  mutate("rejects a scalar substituted for a singleton result", () => prefix(refinement, "refinement/3/16", 1), (m) => {
    accepted(m.resp).state.spills.pop();
  }, /state\.spills: expected 1 entries, got 0/);
  mutate("rejects the stale native Vancouver offset", () => prefix(corpus, "vancouver-winter-midnight"), (m) => {
    cell(accepted(m.resp).state, 1).value = ["number", "40e6a28000000000"];
  }, /value\[1\].*40e6a2a000000000.*40e6a28000000000/);
  mutate("rejects the previous clock's dependent value", () => prefix(corpus, "clock", 1), (m) => {
    const update = accepted(m.resp).diff.recomputedDependents[2]!;
    update.after = update.before;
  }, /recomputedDependents\[2\]\.after/);
  mutate("rejects an ignored holiday edit", () => prefix(admission, "admit/work-calendar", 1), (m) => {
    const { state, diff } = accepted(m.resp);
    cell(state, 4, 3).value = diff.recomputedDependents[3]!.before;
  }, /value\[1\].*4020000000000000.*401c000000000000/);
  mutate("rejects a draw keyed by a consumed refusal", () => prefix(cycles, "entropy/failed-batch-preserves-tx-key", 2), (m) => {
    cell(accepted(m.resp).state, 1, 2, 3700400123).value = ["number", "3fd37b907d52cfba"];
  }, /value\[1\].*3fd62dca5115433e/);
  mutate("rejects column-major RANDARRAY consumption", () => prefix(corpus, "random0"), (m) => {
    const { state } = accepted(m.resp);
    const c1 = cell(state, 1, 3);
    const b2 = cell(state, 2, 2);
    [c1.value, b2.value] = [b2.value, c1.value];
  }, /value\[1\].*3fb4ed46d63d32d0.*3fb8eef70f1de7f0/);
  mutate("rejects treating a dynamic loop as a static finding", () => prefix(corpus, "masked-dynamic"), (m) => {
    accepted(m.integrity).cycles.push([{ sheetId: 1, row: 1, col: 1 }]);
  }, /integrity\.value\.cycles: expected 0 entries, got 1/);
  mutate("rejects a stale INDIRECT destination", () => prefix(cycles, "retarget", 2), (m) => {
    cell(accepted(m.resp).state, 1).value = ["error", "#CIRC!"];
  }, /value\[0\].*number.*error/);
  mutate("rejects a one-ULP binary64 bit flip", arith, (m) => {
    cell(accepted(m.resp).state, 7).value = ["number", "3fd3333333333335"];
  }, /\.value\[1\].*3fd3333333333334.*3fd3333333333335/);
  mutate("rejects +0 substituted for -0", signed, (m) => {
    cell(accepted(m.resp).state, 1).value = ["number", "0000000000000000"];
  }, /\.value\[1\].*8000000000000000.*0000000000000000/);
  mutate("rejects the wrong formula error", arith, (m) => {
    cell(accepted(m.resp).state, 6).value = ["error", "#VALUE!"];
  }, /\.value\[1\].*#DIV\/0!.*#VALUE!/);
  mutate("rejects the wrong required tier", refusal, (m) => {
    if (m.resp.ok) throw new Error("expected refusal");
    m.resp.details.requiredTier = "tier2_finance";
  }, /resp\.details\.requiredTier/);
  mutate("rejects the wrong refusal code", refusal, (m) => {
    if (m.resp.ok) throw new Error("expected refusal");
    m.resp.code = "FormulaNestingExceeded";
  }, /resp\.code/);
  mutate("rejects a dropped spill rectangle", spill, (m) => {
    accepted(m.resp).state.spills.pop();
  }, /state\.spills: expected 3 entries, got 2/);
  mutate("rejects a changed spill anchor", spill, (m) => {
    cell(accepted(m.resp).state, 2, 2).anchor = { sheetId: 1, row: 1, col: 4 };
  }, /state\.cells\[\d+\]\.anchor\.col/);
  mutate("rejects an extra cell", arith, (m) => {
    const { state } = accepted(m.resp);
    state.cells.push({ ...cell(state, 1), row: 100 });
  }, /state\.cells: expected 13 entries, got 14/);
  mutate("rejects a missing cell", arith, (m) => {
    accepted(m.resp).state.cells.pop();
  }, /state\.cells: expected 13 entries, got 12/);
  mutate("rejects reordered tabs even with identical sheet IDs and cells", () => prefix(acyclic, "spill-tabs-False"), (m) => {
    accepted(m.resp).state.sheets.reverse();
  }, /state\.sheets\[0\]\.sheetId/);
  mutate("rejects a missing diff entry", () => prefix(corpus, "arith", 1), (m) => {
    accepted(m.resp).diff.recomputedDependents.pop();
  }, /diff\.recomputedDependents: expected \d+ entries/);
  mutate("rejects a wrong diff entry", arith, (m) => {
    const hit = accepted(m.resp).diff.changedInputs[0];
    if (!hit) throw new Error("missing fixture diff entry");
    hit.before = ["text", ""];
  }, /diff\.changedInputs\[0\]\.before/);
  mutate("rejects a wrong FNV-1a formula hash", arith, (m) => {
    const change = accepted(m.resp).diff.changedInputs.find((r) => r.formulaHash !== null);
    if (!change) throw new Error("missing fixture formula hash");
    change.formulaHash = "0000000000000000";
  }, /diff\.changedInputs\[\d+\]\.formulaHash/);
  mutate("rejects a tx consumed by a refusal", refusal, (m) => {
    m.headTx = "2";
  }, /headTx: expected "1", got "2"/);
  mutate("rejects dropped dormant integrity findings", () => prefix(cycles, "member-pin"), (m) => {
    accepted(m.integrity).cycles.pop();
  }, /integrity\.value\.cycles: expected 1 entries, got 0/);
  mutate("rejects undocumented response fields", refusal, (m) => {
    if (m.resp.ok) throw new Error("expected refusal");
    m.resp.details.message = "not part of the v1 expected refusal";
  }, /resp\.details\.message: unexpected field/);

  test("rejects a later success on a tx advanced by refusal", () => {
    const fixture = pick(depth, "depth/calls");
    const actual = observation(fixture);
    compareCase(fixture, actual);
    const next = actual.prefixes[2];
    if (!next) throw new Error("missing fixture follow-up");
    const { state, diff } = accepted(next.resp);
    state.tx = state.calcTx = diff.tx = next.headTx = "3";
    expect(() => compareCase(fixture, actual)).toThrow(/prefixes\[2\]\.resp\.value\.state\.tx/);
  });

  test("rejects unexpectedly skipped cases or prefixes, including a hole", () => {
    const fixture = pick(corpus, "arith");
    const other = pick(corpus, "sheets");
    const expected = [fixture, other];
    const actual = expected.map(observation);
    compareSuite(expected, actual);
    expect(() => compareSuite(expected, actual.slice(1))).toThrow(/suite: expected 2 cases, got 1/);
    expect(() => compareSuite([], [])).toThrow(/no frozen cases/);
    const candidate = observation(fixture);
    candidate.prefixes.pop();
    expect(() => compareCase(fixture, candidate)).toThrow(/prefixes: expected 2 entries, got 1/);
    const sparse = observation(fixture);
    Reflect.deleteProperty(sparse.prefixes, 0);
    expect(() => compareCase(fixture, sparse)).toThrow(/prefixes\[0\]: missing array entry/);
  });
});
