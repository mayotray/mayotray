import { expect, it, vi } from "vitest";
import { canonical, parseCanonical } from "../src/canonical.js";
import { compareText, orderedRows, patchRows, stageRows } from "../src/history.js";
import type { Patch, Row } from "../src/types.js";

function legacyPatch(before: Row[], after: Row[]): Patch[] {
  function index(rows: Row[]) {
    return new Map(rows.map(row => {
      parseCanonical(row.key);
      parseCanonical(row.body);
      return [canonical([row.relation, row.key]), row];
    }));
  }
  const previous = index(before);
  const next = index(orderedRows(after));
  const patch: Patch[] = [];
  for (const [id, { relation, key, body }] of previous) {
    const updated = next.get(id)?.body ?? null;
    if (body !== updated) patch.push({ relation, key, before: body, after: updated });
  }
  for (const [id, { relation, key, body }] of next) {
    if (!previous.has(id)) patch.push({ relation, key, before: null, after: body });
  }
  return patch.sort((a, b) => compareText(a.relation, b.relation) || compareText(a.key, b.key));
}

it.each([1_000, 10_000])("limits canonical row parsing to dirty rows in a %i-row projection", size => {
  const before = orderedRows(Array.from({ length: size }, (_, i) => ({
    relation: "records", key: canonical([i]), body: canonical({ label: `record-${i}`, value: i }),
  })));
  const proposed = before.slice(1).reverse().map(row => ({ ...row }));
  proposed[0]!.body = canonical({ label: "changed", value: 1 });
  proposed.push({ relation: "records", key: canonical([-1]), body: canonical({ label: "inserted", value: 0 }) });
  const baselineStart = performance.now();
  const expected = legacyPatch(before, proposed);
  const baselineMs = performance.now() - baselineStart;
  const start = performance.now();
  const timed = stageRows(before, proposed);
  const elapsed = performance.now() - start;
  const parse = vi.spyOn(JSON, "parse");
  let parses: number;
  let staged;
  try {
    legacyPatch(before, proposed);
    expect(parse.mock.calls).toHaveLength(6 * size);
    parse.mockClear();
    staged = stageRows(before, proposed);
    parses = parse.mock.calls.length;
  } finally {
    parse.mockRestore();
  }
  expect(parses).toBe(3);
  expect(timed).toStrictEqual(staged);
  expect(staged.patch).toHaveLength(3);
  expect(staged.patch).toStrictEqual(expected);
  expect(patchRows(before, staged.patch)).toStrictEqual(staged.rows);
  console.info(`${size} rows: legacy comparison ${baselineMs.toFixed(2)} ms; dirty merge ${elapsed.toFixed(2)} ms; ` +
    `canonical row parses ${6 * size} → ${parses}`);
});

const row = (value: unknown): Row => ({ relation: "records", key: canonical([value]), body: canonical(value) });
const corrupt = { code: "CorruptHistory" };

it("matches the legacy byte order for Unicode, insertions, deletions and unchanged rows", () => {
  const before = orderedRows([row("😀"), row("\uFFFF"), row("\u0000"), row("é"), row("removed")]);
  const proposed = [row("😀"), row("é"), { ...row("\uFFFF"), body: "null" }, row("\u0000"), row("added")];
  const staged = stageRows(before, proposed);
  expect(staged.patch).toStrictEqual(legacyPatch(before, proposed));
  expect(staged.rows.at(-1)).toStrictEqual(row("😀"));
  expect(patchRows(before, staged.patch)).toStrictEqual(staged.rows);
});

it("detaches caller-owned rows and rejects malformed projections even when the base is verified", () => {
  const original = row("original");
  const before = orderedRows([original]);
  const next = { ...original, body: "123" };
  const staged = stageRows(before, [next]);
  next.body = "456";
  expect(staged.rows[0]!.body).toBe("123");
  for (const proposed of [
    [original, { ...original, body: "null" }],
    [{ ...original, body: " 1" }],
    [{ ...original, key: "[\"\\u0061\"]" }],
    [{ ...original, relation: "\ud800" }],
    [{ ...original, extra: true }],
    [{ ...original, get body(): string { throw Error("accessor invoked"); } }],
    Array<Row>(1),
  ]) {
    expect(() => stageRows(before, proposed)).toThrow(expect.objectContaining(corrupt));
  }
});

it("enforces before-images, canonical JSON, order and exclusivity during patch replay", () => {
  const before = orderedRows([row("a"), row("b"), row("z")]);
  const { patch, rows } = stageRows(before, [row("d"), row("a"), { ...row("b"), body: "1" }]);
  expect(patchRows(before, patch)).toStrictEqual(rows);
  for (const tampered of [
    [...patch].reverse(),
    [patch[0]!, ...patch],
    [{ ...patch[0]!, before: '"wrong"' }],
    [{ ...patch[0]!, after: " 1" }],
    [{ ...patch[0]!, after: patch[0]!.before }],
    [{ ...patch[0]!, extra: true }],
    [{ ...patch[1]!, key: '["\\u0064"]' }],
  ]) {
    expect(() => patchRows(before, tampered)).toThrow(expect.objectContaining(corrupt));
  }
});
