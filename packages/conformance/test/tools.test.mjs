import { existsSync, readFileSync, readdirSync } from "node:fs";
import Ajv2020 from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";
import { requiresToolCatalog } from "../../../scripts/check-fast.contracts.mjs";

const domains = {
  allocations: { getSchedule: "read", toLedgerPostings: "export" },
  calendar: { expand: "read", proposeSlots: "read" },
  commitments: {
    positions: "read", standing: "read", exposure: "read", toLedgerMovements: "export",
    receive: "inspect", inspectAccept: "inspect", inspectReject: "inspect", returnGoods: "inspect",
    invoice: "inspect", bill: "inspect", creditMemo: "inspect", placeHold: "inspect", releaseHold: "inspect",
  },
  config: { resolveEnumMember: "read" },
  diagram: {},
  doc: { renderResolvedAst: "read", renderMarkdown: "export" },
  emulate: {},
  facts: { query: "read", derived: "read" },
  graph: { shortestPath: "read" },
  inventory: { stock: "read", explode: "read", checkReorders: "read" },
  ledger: { trialBalance: "read", accountLedger: "read" },
  markdown: { parse: "read", ast: "read", extract: "read", renderHtml: "export", renderMarkdown: "export" },
  pipeline: {},
  plan: { schedule: "read", compare: "read" },
  policy: {},
  queue: { dispatch: "read", metrics: "read", sla: "read" },
  rates: { evaluateQuote: "read", evaluateTax: "read" },
  reconcile: { proposeMatches: "read", certificate: "read", toLedgerPostings: "export" },
  schedule: { solve: "read", whatIfDelay: "read", whatIfOutage: "read" },
  search: { query: "read" },
  sheet: { read: "read" },
  slides: { renderSlideSvg: "export", renderDeckSvg: "export" },
  sql: { query: "read", explain: "inspect" },
  table: { query: "read", queryView: "read" },
  timesheets: { summarizePeriod: "read", jobCostSummary: "read" },
  todos: { query: "read", tree: "read", summary: "read" },
  video: { compile: "read" },
  workflow: { checkSlas: "read" },
};
const modes = (mode, verbs) => Object.fromEntries(verbs.map(verb => [verb, mode]));
const core = modes("inspect", ["inspect", "audit", "trace", "impact", "preview"]);
const fixtureCatalog = {
  ...Object.fromEntries(Object.entries(domains).map(([kit, extensions]) => [kit, { ...core, ...extensions }])),
  history: { select: "inspect" },
  timetravel: { advance: "inspect" },
  palette: { inspect: "inspect" },
  host: modes("inspect", ["log", "diff", "replay", "verify", "lineage"]),
  brain: modes("inspect", ["plan", "window", "verify", "checkRead", "verifyRetained"]),
  pdf: { inspect: "inspect", render: "export" },
  link: {
    ...modes("inspect", ["plan", "checkCut"]),
    ...modes("read", ["linksFrom", "linksTo", "staleTargets"]),
    ackObserved: "mutate",
  },
  "sheet/xlsx": { importXlsx: "read", exportXlsx: "export" },
  "sheet/csv": { importCsv: "read", exportCsv: "export", scanCsv: "read" },
  "pipeline/n8n": { importN8n: "read", exportN8n: "export" },
  "slides/pptx": { importPptx: "read", exportPptx: "export" },
  "table/csv": { importCsv: "read", exportCsv: "export", scanCsv: "read" },
  "doc/docx": { importDocx: "read", exportDocx: "export" },
  "calendar/ics": { importIcs: "read", exportIcs: "export" },
};
const schemaDialect = "https://json-schema.org/draft/2020-12/schema";
const directory = new URL(".", import.meta.url);
const packages = new URL("../../", directory);
const parse = file => JSON.parse(readFileSync(file, "utf8"));
const schemas = new Ajv2020({ allErrors: true, strictSchema: true, strictRequired: true, strictTypes: false, strictTuples: false });
const published = readdirSync(packages, { withFileTypes: true }).filter(entry => entry.isDirectory())
  .map(entry => new URL(`${entry.name}/package.json`, packages)).filter(existsSync).map(parse)
  .filter(pkg => !pkg.private);
const catalogs = published.flatMap(pkg => Object.entries(pkg.exports ?? {})
  .filter(([key]) => key.startsWith("./") && (key === "./tools.json" || key.endsWith("/tools.json")))
  .map(([key, target]) => {
    const pkgDir = pkg.name.split("/")[1];
    const kit = pkgDir + key.slice(1, -"/tools.json".length);
    return { kit, key, target, file: new URL(`${pkgDir}/${key.slice(2)}`, packages) };
  }));

const fixtures = new Map();
for (const file of readdirSync(directory).filter(name => /^tool-fixtures-.+\.mjs$/.test(name)).sort()) {
  const module = await import(new URL(file, directory).href);
  for (const [name, run] of Object.entries(module.fixtures)) {
    if (fixtures.has(name)) throw new Error(`${file}: duplicate fixture for ${name}`);
    fixtures.set(name, run);
  }
}

const names = Object.entries(fixtureCatalog).flatMap(([kit, verbs]) =>
  Object.keys(verbs).map(verb => `mayotray.${kit.replaceAll("/", ".")}.${verb}`));

it("discovers required SDK catalogs and matches every registered verb to a fixture", () => {
  const required = published.filter(requiresToolCatalog).map(pkg => pkg.name.split("/")[1]);
  expect(Object.keys(fixtureCatalog).filter(kit => !kit.includes("/")).sort()).toEqual(required.sort());
  expect(catalogs.map(({ kit }) => kit)).toEqual(expect.arrayContaining(Object.keys(fixtureCatalog)));
  expect([...fixtures.keys()].sort()).toEqual(names.sort());
});

function assertClosedDtos(schema, label) {
  if (!schema || typeof schema !== "object") return;
  if (schema.type === "object" && Object.hasOwn(schema, "properties")) {
    expect(schema.additionalProperties, `${label}: DTO permits unknown fields`).toBe(false);
  }
  for (const key of ["$defs", "properties", "patternProperties", "dependentSchemas", "allOf", "anyOf", "oneOf", "prefixItems"]) {
    for (const [name, child] of Object.entries(schema[key] ?? {})) assertClosedDtos(child, `${label}/${key}/${name}`);
  }
  for (const key of ["items", "contains", "additionalProperties", "propertyNames", "not", "if", "then", "else",
    "unevaluatedItems", "unevaluatedProperties", "contentSchema"]) {
    if (Object.hasOwn(schema, key)) assertClosedDtos(schema[key], `${label}/${key}`);
  }
}

function compile(schema, label) {
  expect(schema, label).toBeTypeOf("object");
  expect(Array.isArray(schema), label).toBe(false);
  expect(schema.$schema ?? schemaDialect, label).toBe(schemaDialect);
  expect(schemas.validateSchema(schema), `${label}: ${schemas.errorsText()}`).toBe(true);
  assertClosedDtos(schema, label);
  return schemas.compile(schema);
}

function checkFixture(validate, value, label) {
  expect(JSON.parse(JSON.stringify(value)), `${label} is not JSON data`).toStrictEqual(value);
  expect(validate(value), `${label}: ${schemas.errorsText(validate.errors)}`).toBe(true);
}

it("constrains PDF layout dimensions, content and source tags", () => {
  for (const tool of parse(new URL("pdf/tools.json", packages))) {
    const validate = compile(tool.inputSchema, tool.name);
    const accepts = block => validate({ document: { kind: "layout", blocks: [block] } });
    expect(accepts({ kind: "text", text: "Page 1", size: 48 })).toBe(true);
    for (const block of [
      { kind: "text", text: "Page 1", size: 49 }, { kind: "text", text: "Page 1", font: "Unknown" },
      { kind: "rule", text: "" }, { kind: "rect", width: 517, height: 1 },
      { kind: "bars", labels: ["x"], values: [-1] }, { kind: "bars", labels: ["x"], values: [1.5] },
      { kind: "table", headers: Array(11).fill("Column"), rows: [] },
    ]) expect(accepts(block)).toBe(false);
    expect(validate({ document: { kind: "layout", blocks: [], snapshot: {} } })).toBe(false);
    expect(validate({ document: { kind: "doc", snapshot: { engine: "mayotray.sheet/1" } } })).toBe(false);
  }
});

it("keeps Markdown metadata recursive but arrays scalar and edit tags exclusive", () => {
  const preview = parse(new URL("markdown/tools.json", packages)).find(tool => tool.name === "mayotray.markdown.preview");
  const validate = compile(preview.inputSchema, preview.name);
  const [{ input }] = fixtures.get(preview.name)();
  const accepts = edit => validate({ ...input, edits: [edit] });
  const set = value => ({ op: "setFrontmatterKey", key: "review", value });
  expect(accepts(set({ team: { members: ["a", "b"], count: 2 }, approved: true }))).toBe(true);
  for (const value of [null, 1.5, Number.MAX_SAFE_INTEGER + 1, [[1]], [{ nested: 1 }]]) {
    expect(accepts(set(value))).toBe(false);
  }
  expect(accepts({ op: "toggleTask", taskIndex: 0, checked: "false" })).toBe(false);
  expect(accepts({ op: "deleteBlock", blockIndex: 0, markdown: "extra" })).toBe(false);
});

it("keeps policy references, tagged values and approval edits strict below the request envelope", () => {
  const tools = parse(new URL("policy/tools.json", packages));
  const validator = verb => compile(tools.find(tool => tool.name === `mayotray.policy.${verb}`).inputSchema, verb);
  const trace = validator("trace");
  const [{ input }] = fixtures.get("mayotray.policy.trace")();
  const request = fields => ({ ...input, request: { ...input.request, ...fields } });
  const handle = { kind: "secret_ref", scope: "quotes", key: "signing" };
  expect(trace(request({ resource: handle }))).toBe(true);
  expect(trace(request({ resource: { ...handle, value: "inline" } }))).toBe(false);
  expect(trace(request({ resource: { kind: "blank" } }))).toBe(false);
  expect(trace(request({ principal: "Rep" }))).toBe(false);
  expect(trace(request({ action: "*" }))).toBe(false);
  for (const value of ["9223372036854775808", "-0", 123]) {
    const context = [{ name: "sheet_margin", value: { kind: "i64Decimal", value } }];
    expect(trace(request({ context }))).toBe(false);
  }

  const impact = validator("impact");
  const [{ input: batch }] = fixtures.get("mayotray.policy.impact")();
  const { rule } = batch.edits[0];
  const edit = fields => ({ ...batch, edits: [{ op: "putRule", rule: { ...rule, ...fields } }] });
  expect(impact(edit({ priority: 2147483648 }))).toBe(false);
  expect(impact(edit({ obligations: [{ ...rule.obligations[0], quorum: 0 }] }))).toBe(false);
  expect(impact({ ...batch, requests: Array(129).fill(input.request) })).toBe(false);
});

it("keeps SQL trace targets exclusive and cells tagged in edits and query results", () => {
  const tools = parse(new URL("sql/tools.json", packages));
  const validator = (verb, key) => compile(tools.find(tool => tool.name === `mayotray.sql.${verb}`)[key], verb);
  const trace = validator("trace", "inputSchema");
  const [{ input: named }] = fixtures.get("mayotray.sql.trace")();
  expect(trace({ ...named, sql: "SELECT cents FROM orders" })).toBe(false);
  const preview = validator("preview", "inputSchema");
  const [{ input }] = fixtures.get("mayotray.sql.preview")();
  const query = validator("query", "outputSchema");
  const [{ output }] = fixtures.get("mayotray.sql.query")();
  const upsert = cell => ({ ...input, edits: [{ op: "upsert", table: "orders", row: { id: "o1", values: [cell] } }] });
  expect(preview(upsert({ kind: "i64Decimal", value: "9007199254740993" }))).toBe(true);
  expect(query({ ...output, rows: [[{ kind: "decimal", value: "-1.25" }]] })).toBe(true);
  for (const cell of [42, { kind: "decimal", value: 1.25 }, { kind: "bool", value: "false" },
    { kind: "blank", value: null }, { kind: "i64Decimal", value: 42 }]) {
    expect(preview(upsert(cell))).toBe(false);
    expect(query({ ...output, rows: [[cell]] })).toBe(false);
  }
});

it("keeps video clocks exact and source references content-addressed", async () => {
  const tools = parse(new URL("video/tools.json", packages));
  const validator = (verb, key) => compile(tools.find(tool => tool.name === `mayotray.video.${verb}`)[key], verb);
  const trace = validator("trace", "inputSchema");
  const time = validator("trace", "outputSchema");
  const [{ input, output }] = await fixtures.get("mayotray.video.trace")();
  for (const at of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1]) expect(trace({ ...input, at })).toBe(false);
  expect(time({ ...output, time: { num: 3, den: 2 } })).toBe(false);
  expect(time({ ...output, time: { num: "3", den: "0" } })).toBe(false);
  const impact = validator("impact", "inputSchema");
  const [{ input: range }] = await fixtures.get("mayotray.video.impact")();
  for (const digest of ["local.mov", "a".repeat(64), `sha256:${"A".repeat(64)}`]) {
    expect(impact({ ...range, digest })).toBe(false);
  }
  const render = validator("compile", "inputSchema");
  const [{ input: job }] = await fixtures.get("mayotray.video.compile")();
  for (const fields of [{ fps: { num: 24, den: 0 } }, { sampleRate: 0 }, { rounding: "auto" }]) {
    expect(render({ ...job, profile: { ...job.profile, ...fields } })).toBe(false);
  }
});

it("restricts config assignments to tagged values, exact integers and opaque secret handles", () => {
  const preview = parse(new URL("config/tools.json", packages)).find(tool => tool.name === "mayotray.config.preview");
  const input = compile(preview.inputSchema, preview.name);
  const [{ input: request }] = fixtures.get(preview.name)();
  const accepts = value => input({ ...request, edits: [{ op: "set", assignment: { layer: "org", key: "billing.key", value } }] });
  const handle = { kind: "secret_ref", scope: "billing", key: "payment_key" };
  expect(accepts(handle)).toBe(true);
  expect(accepts({ ...handle, value: "not-a-handle" })).toBe(false);
  expect(accepts({ ...handle, scope: "" })).toBe(false);
  expect(accepts({ ...handle, key: "sk_live_fixture" })).toBe(false);
  expect(accepts({ ...handle, scope: "billing production" })).toBe(false);
  expect(accepts({ kind: "enum_ref", member: "Rep" })).toBe(false);
  expect(accepts({ kind: "bool", value: "true" })).toBe(false);
  for (const kind of ["i64", "decimal_bps"]) {
    expect(accepts({ kind, value: "-9223372036854775808" })).toBe(true);
    for (const value of [1, "1.5", "-0", "01", "9223372036854775808"]) expect(accepts({ kind, value })).toBe(false);
  }
});

it("restricts JSONL scale to decimal columns and requires columns for bare rows", () => {
  const tools = parse(new URL("table/jsonl/tools.json", packages));
  const validator = verb => compile(tools.find(tool => tool.name === `mayotray.table.jsonl.${verb}`).inputSchema, verb);
  const importInput = validator("importJsonl");
  const exportInput = validator("exportJsonl");
  const page = { limit: 1, skip: 0 };
  const bytes = { ...page, bytesRef: "raw" };
  const rows = { ...page, source: { kind: "rows", ref: "raw" } };
  expect(importInput(bytes)).toBe(true);
  expect(exportInput(rows)).toBe(false);
  for (const kind of ["table", "snapshot"]) {
    expect(exportInput({ ...rows, source: { ...rows.source, kind } })).toBe(true);
  }
  for (const [validate, request] of [[importInput, bytes], [exportInput, rows]]) {
    for (const column of [{ kind: "text" }, { kind: "decimal" }, { kind: "decimal", scale: 0 }, { kind: "decimal", scale: 28 }]) {
      expect(validate({ ...request, columns: [{ name: "value", ...column }] })).toBe(true);
    }
    for (const column of [{ kind: "text", scale: 0 }, { kind: "decimal", scale: -1 }, { kind: "decimal", scale: 29 },
      { kind: "decimal", scale: 1.5 }, { kind: "decimal", scale: "2" }]) {
      expect(validate({ ...request, columns: [{ name: "value", ...column }] })).toBe(false);
    }
  }
});

for (const { kit, key, target, file } of catalogs) {
  describe(kit, () => {
    const verbs = fixtureCatalog[kit];
    let entries;
    const manifest = () => entries ??= parse(file);
    const prefix = `mayotray.${kit.replaceAll("/", ".")}.`;

    it("publishes strict schemas with exact descriptor keys, namespace and modes", () => {
      expect(target).toBe(key);
      const entries = manifest();
      expect(Array.isArray(entries)).toBe(true);
      expect(entries.length).toBeGreaterThan(0);
      expect(new Set(entries.map(tool => tool.name)).size).toBe(entries.length);
      if (verbs) {
        expect(entries.map(tool => tool.name).sort()).toEqual(Object.keys(verbs).map(verb => `${prefix}${verb}`).sort());
      }
      for (const tool of entries) {
        expect(Object.keys(tool).sort()).toEqual(["description", "inputSchema", "mode", "name", "outputSchema"]);
        expect(tool.name.startsWith(prefix)).toBe(true);
        const verb = tool.name.slice(prefix.length);
        expect(verb).toMatch(/^[a-z][A-Za-z0-9]*$/);
        expect(tool.description).toBeTypeOf("string");
        expect(tool.description.trim()).not.toBe("");
        if (verbs) expect(tool.mode).toBe(verbs[verb]);
        else expect(["read", "inspect", "mutate", "export"]).toContain(tool.mode);
        compile(tool.inputSchema, `${tool.name} inputSchema`);
        compile(tool.outputSchema, `${tool.name} outputSchema`);
      }
    });

    for (const verb of Object.keys(verbs ?? {})) {
      const name = `${prefix}${verb}`;
      it(`${verb} accepts real SDK results and rejects out-of-contract requests`, async () => {
        const descriptor = manifest().find(tool => tool.name === name);
        expect(descriptor).toBeDefined();
        const input = compile(descriptor.inputSchema, `${name} inputSchema`);
        const output = compile(descriptor.outputSchema, `${name} outputSchema`);
        const run = fixtures.get(name);
        expect(run, name).toBeTypeOf("function");
        const examples = await run();
        expect(examples.length).toBeGreaterThan(0);
        for (const fixture of examples) {
          checkFixture(input, fixture.input, `${name} input`);
          checkFixture(output, fixture.output, `${name} output`);
          expect(input({ ...fixture.input, unexpectedField: true }), "request accepts unknown keys").toBe(false);
          if (fixture.output && typeof fixture.output === "object" && !Array.isArray(fixture.output)) {
            expect(output({ ...fixture.output, unexpectedField: true }), "fixed response accepts unknown keys").toBe(false);
          }
          for (const paging of [{ limit: 0 }, { limit: 257 }, { limit: 1.5 }, { skip: -1 }, { skip: 0.5 }]) {
            expect(input({ ...fixture.input, ...paging }), `invalid page: ${JSON.stringify(paging)}`).toBe(false);
          }
          if (kit === "host" || kit === "link") {
            for (const key of ["limit", "skip"]) {
              const missing = { ...fixture.input };
              delete missing[key];
              expect(input(missing), `request requires ${key}`).toBe(false);
            }
          }
          if (Object.hasOwn(domains, kit) || Object.hasOwn(fixture.input, "limit")) {
            checkFixture(input, { ...fixture.input, limit: 1, skip: 0 }, `${name} smallest page`);
            checkFixture(input, { ...fixture.input, limit: 256, skip: 17 }, `${name} largest page`);
          }
          if (kit === "emulate" && verb === "preview") {
            expect(input({ ...fixture.input, edits: [] })).toBe(false);
            expect(input({ ...fixture.input, edits: [...fixture.input.edits, ...fixture.input.edits] })).toBe(false);
          }
          if (kit === "inventory" && verb === "preview") {
            const checkpoint = { action: "checkpoint", archive: "eventIds" };
            expect(input({ ...fixture.input, edits: [checkpoint] })).toBe(true);
            expect(input({ ...fixture.input, edits: [...fixture.input.edits, checkpoint] })).toBe(false);
            expect(input({ ...fixture.input, edits: [{ ...checkpoint, archive: true }] })).toBe(false);
          }
          if (kit.endsWith("/csv")) {
            expect(input({ ...fixture.input, partial: "true" })).toBe(false);
            expect(input({ ...fixture.input, delimiter: "|" })).toBe(false);
            expect(output({ ...fixture.output, losses: [{ code: "RaggedRow" }] })).toBe(false);
            if (kit === "table/csv" && verb !== "scanCsv") {
              const column = { name: "value", kind: "decimal" };
              for (const invalid of [{ scale: 29 }, { kind: "text", scale: 2 }, { kind: "float" }]) {
                expect(input({ ...fixture.input, columns: [{ ...column, ...invalid }] })).toBe(false);
              }
            }
          }
        }
        if (kit.endsWith("/csv")) {
          expect(examples.some(({ output }) => output.losses.length === 0)).toBe(true);
          expect(examples.some(({ input, output }) => input.partial && output.losses.length > 0)).toBe(true);
        }
        if (Object.hasOwn(domains, kit)) {
          const example = examples.find(fixture => fixture.input.source?.kind === "snapshot");
          expect(example, `${name} needs a native snapshot fixture`).toBeDefined();
          const history = { kind: "history", document: "test-doc", at: { kind: "revision", id: "1" }, proofRef: "proof:1" };
          const versioned = { ...example.input, source: history };
          checkFixture(input, versioned, `${name} history input`);
          for (const kind of ["cut", "tag"]) {
            checkFixture(input, { ...versioned, source: { ...history, at: { kind, id: "demo" } } }, `${name} ${kind} input`);
          }
          expect(input({ ...versioned, source: { ...history, snapshot: example.input.source.snapshot } }), "mixed history/snapshot").toBe(false);
          expect(input({ ...versioned, source: { ...history, at: { kind: "unknown", id: "1" } } }), "unknown selector").toBe(false);
          if (verb === "preview") {
            expect(examples.some(({ output }) => output.diff && typeof output.audit?.clean === "boolean"),
              `${name} needs a native diff and post-change audit fixture`).toBe(true);
          }
        }
      });
    }
  });
}
