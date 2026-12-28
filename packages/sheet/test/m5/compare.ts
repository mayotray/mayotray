export type Tier = 0 | 1 | 2 | 3;
export type Target = "wasm" | "native";
export type TierName = "tier0_calc" | "tier1_table" | "tier2_finance" | "tier3_full";
export type Addr = { sheetId: number; row: number; col: number };
export type Value =
  | ["blank"]
  | ["boolean", boolean]
  | ["text", string]
  | ["error", string]
  | ["number", string];
export type Context = { clockMs: string; seed: string; timeZone: string; tzVersion: string };
export type Sheet = { sheetId: number; name: string };
export type Name = { name: string; formula: string };
export type Cell = Addr & {
  input: string | null;
  kind: "literal" | "formula" | "spill";
  value: Value;
  anchor: Addr | null;
};
export type Spill = Addr & { height: number; width: number };
export type Snapshot = {
  schema: 1;
  engine: "mayotray.sheet/1";
  tx: string;
  calcTx: string;
  ctx: Context;
  locale: "en";
  dateSystem: "1900";
  sheets: Sheet[];
  names: Name[];
  cells: Cell[];
  spills: Spill[];
};
export type Change = Addr & { before: Value; after: Value; formulaHash: string | null };
export type MutationDiff = {
  v: 1;
  baseTx: string;
  tx: string;
  changedInputs: Change[];
  recomputedDependents: Change[];
  sheetsBefore: Sheet[];
  sheetsAfter: Sheet[];
  namesBefore: Name[];
  namesAfter: Name[];
};
export type Resp<T> =
  | { v: 1; ok: true; value: T }
  | { v: 1; ok: false; code: string; details: Record<string, unknown> };
export type Integrity = { cycles: Addr[][] };
export type Edit = ({ op: "addSheet" } & Sheet) | ({ op: "set"; input: string } & Addr);
export type Apply = { v: 1; op: "apply"; baseTx: string; ctx: Context; edits: Edit[] };
export type Init = { v: 1; op: "init"; names: Name[]; ctx: Context };
export type Observation = {
  resp: Resp<{ state: Snapshot; diff: MutationDiff }>;
  headTx: string;
  integrity: Resp<Integrity>;
};
export type FixtureCase = {
  id: string;
  initial: { request: Init; resp: Resp<{ state: Snapshot }> };
  prefixes: { request: Apply; expected: Observation; nativeExpected?: Observation }[];
  sourceCases?: string[];
  function?: string;
  sample?: unknown;
} & ({ tier: Tier; minTier?: never } | { minTier: Tier; tier?: never });

function mismatch(path: string, reason: string): never {
  throw new Error(`${path}: ${reason}`);
}

function jsonObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function render(value: unknown): string {
  if (typeof value === "bigint") return `${value}n`;
  if (typeof value === "number" && Object.is(value, -0)) return "-0";
  return JSON.stringify(value) ?? String(value);
}

function exact(expected: unknown, actual: unknown, path: string): void {
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual)) mismatch(path, "expected an array");
    if (actual.length !== expected.length) {
      mismatch(path, `expected ${expected.length} entries, got ${actual.length}`);
    }
    for (let i = 0; i < expected.length; i++) {
      const child = `${path}[${i}]`;
      if (!Object.hasOwn(actual, i)) mismatch(child, "missing array entry");
      exact(expected[i], actual[i], child);
    }
    return;
  }
  if (jsonObject(expected)) {
    if (!jsonObject(actual)) mismatch(path, "expected a JSON object");
    for (const [key, value] of Object.entries(expected)) {
      const child = `${path}.${key}`;
      if (!Object.hasOwn(actual, key)) mismatch(child, "missing field");
      exact(value, actual[key], child);
    }
    for (const key of Object.keys(actual)) {
      if (!Object.hasOwn(expected, key)) mismatch(`${path}.${key}`, "unexpected field");
    }
    return;
  }
  if (!Object.is(expected, actual)) mismatch(path, `expected ${render(expected)}, got ${render(actual)}`);
}

export function compareSnapshot(expected: Snapshot, actual: unknown, path = "state"): void {
  exact(expected, actual, path);
}

export function compareMutationDiff(expected: MutationDiff, actual: unknown, path = "diff"): void {
  exact(expected, actual, path);
}

export function compareResp<T>(expected: Resp<T>, actual: unknown, path = "resp"): void {
  exact(expected, actual, path);
}

export function compareIntegrity(expected: Resp<Integrity>, actual: unknown, path = "integrity"): void {
  exact(expected, actual, path);
}

export function comparePrefix(expected: Observation, actual: unknown, path = "prefix"): void {
  exact(expected, actual, path);
}

export function compareCase(expected: FixtureCase, actual: unknown, target: Target = "wasm"): void {
  exact({
    id: expected.id,
    initial: expected.initial.resp,
    prefixes: expected.prefixes.map((p) => target === "native" ? p.nativeExpected ?? p.expected : p.expected),
  }, actual, `${target}/${expected.id}`);
}

export function compareSuite(expected: readonly FixtureCase[], actual: unknown, target: Target = "wasm"): void {
  if (expected.length === 0) mismatch("suite", "no frozen cases");
  if (!Array.isArray(actual)) mismatch("suite", "expected case observations");
  if (actual.length !== expected.length) {
    mismatch("suite", `expected ${expected.length} cases, got ${actual.length}`);
  }
  for (const [i, fixture] of expected.entries()) {
    compareCase(fixture, actual[i], target);
  }
}
