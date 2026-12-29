import assert from "node:assert/strict";
import {
  addRule, assertFact, createFacts, entity, fact, FactsRefusal, pattern, positive, proofDepth,
  removeRule, retractFact, variable,
} from "@mayotray/facts";
import { loadFactsWasm } from "@mayotray/facts/node";
import { compileBuild } from "@mayotray/host";
import { createSheetKit, createWorkbook, Refusal } from "@mayotray/sheet";
import { loadSheetWasm } from "@mayotray/sheet/node";
import { createTable, HostError, int64 } from "@mayotray/table";
import { loadTableWasm } from "@mayotray/table/node";

const ctx = { clockMs: "0", seed: "0", timeZone: "UTC", tzVersion: "2026e" };
const nextCtx = { ...ctx, clockMs: "1" };
const source = snapshot => ({ kind: "snapshot", snapshot });
const options = (snapshot, limit = 16, skip = 0) => ({ source: source(snapshot), limit, skip });
const page = (items, { limit, skip }) => {
  const rows = items.slice(skip, skip + limit);
  return { total: items.length, omitted: items.length - rows.length, rows };
};
const clean = (tx, findings, input) => ({ tx, clean: findings.length === 0, ...page(findings, input) });
const tuple = (input, output) => ({ input, output });

const addr = (col, row = 1, sheetId = 1) => ({ sheetId, row, col });
const set = (address, input) => ({ op: "set", ...address, input });
const sheetEdits = [
  set(addr(1), "2"), set(addr(2), "=A1*2"), set(addr(3), '={TRUE,"text"}'),
  set(addr(1, 2), "=B2"), set(addr(2, 2), "=A2"), set(addr(3, 2), "=1/0"),
  { op: "addSheet", sheetId: 2, name: "Empty" },
];
let sheetSetup;
function sheet() {
  if (!sheetSetup) {
    const sdk = createSheetKit(loadSheetWasm("tier0_calc"));
    const { state: empty } = sdk.init({ ctx, names: [] });
    const { state } = sdk.apply({ state: empty, baseTx: empty.tx, ctx, edits: sheetEdits });
    sheetSetup = { sdk, state, empty };
  }
  return sheetSetup;
}

function inspectSheet(sdk, state, input) {
  const { tx } = sdk.validate({ state });
  const rows = state.sheets.map(tab => {
    const cells = state.cells.filter(cell => cell.sheetId === tab.sheetId);
    return cells.reduce((row, cell) => ({
      ...row, height: Math.max(row.height, cell.row), width: Math.max(row.width, cell.col),
      cells: row.cells + 1, formulas: row.formulas + Number(cell.kind === "formula"),
    }), { ...tab, height: 0, width: 0, cells: 0, formulas: 0 });
  });
  return {
    tx, calcTx: state.calcTx, cells: state.cells.length,
    formulas: rows.reduce((total, row) => total + row.formulas, 0),
    names: state.names.length, spills: state.spills.length, ...page(rows, input),
  };
}

function auditSheet(sdk, state, input) {
  try {
    const { tx } = sdk.validate({ state });
    const { cycles } = sdk.integrity({ state });
    const errors = state.cells.flatMap(({ sheetId, row, col, value }) =>
      value[0] === "error" ? [{ kind: "cellError", address: { sheetId, row, col }, value }] : []);
    const members = cycles.flatMap((cycle, group) => cycle.map(address => ({ kind: "cycleMember", group, address })));
    return { ...clean(tx, [...errors, ...members], input), errorCells: errors.length, cycleGroups: cycles.length };
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    return clean(state.tx, [{ kind: "refusal", refusal: { code: error.code, details: error.details } }], input);
  }
}

function traceSheet(sdk, state, input) {
  const get = (address, via) => ({
    via, address,
    cell: state.cells.find(cell => cell.sheetId === address.sheetId && cell.row === address.row && cell.col === address.col) ?? null,
    value: sdk.read({ state, ...address, height: 1, width: 1 }).rows[0][0],
  });
  const target = get(input.address, "target");
  const rows = [target];
  if (input.depth !== 0 && target.cell?.anchor) rows.push(get(target.cell.anchor, "spillAnchor"));
  return { tx: state.tx, precision: "stored-input-and-spill-origin", ...page(rows, input) };
}

const validateAudit = (sdk, RefusalType, state, input) => {
  try {
    const { tx } = sdk.validate({ state });
    return clean(tx, [], input);
  } catch (error) {
    if (!(error instanceof RefusalType)) throw error;
    return clean(state.tx, [{ code: error.code, details: error.details }], input);
  }
};

const tableName = "orders";
let tableSetup;
function table() {
  if (!tableSetup) {
    const sdk = createTable(loadTableWasm());
    const { state: empty } = sdk.init({ ctx });
    const { state } = sdk.apply({ state: empty, baseTx: empty.tx, ctx, edits: [
      { op: "createTable", name: tableName, columns: [
        { name: "amount", kind: ["int64"], required: true }, { name: "category", kind: ["select", ["A", "B"]] },
      ] },
      { op: "insertRow", table: tableName, id: "order-a", values: { amount: int64(9007199254740993n), category: ["select", "A"] } },
      { op: "insertRow", table: tableName, id: "order-b", values: { amount: int64(2), category: ["select", "B"] } },
      { op: "defineView", table: tableName, view: { name: "categories", groupBy: ["category"], aggregates: [{ name: "count", op: "count" }] } },
      { op: "defineView", table: tableName, view: { name: "large", select: ["amount"], filter: ["gt", "amount", int64(10)] } },
    ] });
    tableSetup = { sdk, state };
  }
  return tableSetup;
}

function tableQueryPage(result, input) {
  return "rows" in result
    ? { tx: result.tx, kind: "rows", ...page(result.rows, input) }
    : { tx: result.tx, kind: "groups", ...page(result.groups, input) };
}

function predicateUsesColumn(predicate, column) {
  if (predicate === null) return false;
  const [op, ...args] = predicate;
  if (op === "and" || op === "or" || op === "not") return args.some(child => predicateUsesColumn(child, column));
  return args[0] === column;
}

function viewUsesColumn(view, column) {
  const grouped = view.groupBy.length > 0 || view.aggregates.length > 0;
  return (!grouped && view.select.length === 0) || view.select.includes(column) ||
    view.groupBy.includes(column) || view.aggregates.some(aggregate => aggregate.column === column) ||
    view.sort.some(sort => sort.column === column) || predicateUsesColumn(view.filter, column);
}

const alice = entity("alice");
const member = fact("member", alice);
const approved = fact("approved", alice);
const x = variable("X");
const eligible = fact("eligible", alice);
const xGoal = predicate => positive(pattern(predicate, x));
const eligibilityRule = addRule({ id: "eligibility", head: pattern("eligible", x), body: [xGoal("member")] });
const approvalRule = addRule({ id: "approval", head: pattern("approved", x), body: [xGoal("eligible")] });
let factsSetup;
function facts() {
  if (!factsSetup) {
    const sdk = createFacts(loadFactsWasm());
    const { state: empty } = sdk.init({ ctx });
    const { state } = sdk.apply({ state: empty, edits: [assertFact(member), eligibilityRule, approvalRule] });
    factsSetup = { sdk, state, empty };
  }
  return factsSetup;
}

function flattenProof(proof, path = []) {
  if (proof.kind !== "derived") return [{ ...proof, path }];
  const { premises, ...rest } = proof;
  return [
    { ...rest, path, premiseCount: premises.length },
    ...premises.flatMap((premise, index) => flattenProof(premise, [...path, index])),
  ];
}

export const fixtures = {
  "mayotray.sheet.inspect": async () => {
    const { sdk, state } = sheet();
    const input = options(state, 1, 1);
    const document = '["fixtures","sheet","tools","1"]';
    const module = compileBuild(loadSheetWasm("tier0_calc"));
    const book = createWorkbook({ module, doc: document, sampleContext: () => ctx, requireBuild: true });
    await book.create({ requestId: "create" });
    const start = await book.pin();
    await book.apply({ requestId: "setup", baseTx: start.tx, edits: sheetEdits });
    const end = await book.pin();
    const slice = await book.slice(start.tx, end.tx, end);
    const replay = await book.reexecute(slice, { start, end });
    assert.deepEqual(replay.state, state);
    const history = {
      source: { kind: "history", document, at: { kind: "revision", id: end.tx }, proofRef: end.commitDigest },
      limit: 1, skip: 0,
    };
    return [tuple(input, inspectSheet(sdk, state, input)), tuple(history, inspectSheet(sdk, replay.state, history))];
  },
  "mayotray.sheet.audit": async () => {
    const { sdk, state, empty } = sheet();
    const findings = options(state, 4, 2);
    const ok = options(empty);
    const invalid = { ...state, cells: [state.cells[0], ...state.cells] };
    const refused = options(invalid);
    const output = auditSheet(sdk, state, findings);
    const refusal = auditSheet(sdk, invalid, refused);
    assert.ok(output.errorCells > 0 && output.cycleGroups > 0 && output.rows.some(row => row.kind === "cycleMember"));
    assert.equal(refusal.rows[0].refusal.code, "InvalidRequest");
    return [tuple(findings, output), tuple(ok, auditSheet(sdk, empty, ok)), tuple(refused, refusal)];
  },
  "mayotray.sheet.trace": async () => {
    const { sdk, state } = sheet();
    const spill = { ...options(state), address: addr(4), depth: 1 };
    const blank = { ...options(state), address: addr(1, 1, 2), depth: 0 };
    const evidence = traceSheet(sdk, state, spill);
    assert.equal(evidence.rows[0].cell.kind, "spill");
    assert.equal(evidence.rows[1].via, "spillAnchor");
    return [tuple(spill, evidence), tuple(blank, traceSheet(sdk, state, blank))];
  },
  "mayotray.sheet.impact": async () => {
    const { sdk, state } = sheet();
    const input = { ...options(state), address: addr(1), input: "3", ctx: nextCtx };
    const { diff } = sdk.apply({ state, baseTx: state.tx, ctx: input.ctx, edits: [set(input.address, input.input)] });
    assert.ok(diff.recomputedDependents.some(change => change.col === 2));
    return [tuple(input, { baseTx: diff.baseTx, tx: diff.tx, precision: "observed-for-edit", ...page(diff.recomputedDependents, input) })];
  },
  "mayotray.sheet.preview": async () => {
    const { sdk, state, empty } = sheet();
    const input = { ...options(state, 1), ctx: nextCtx, edits: [set(addr(1), "3"), set(addr(3, 2), "0")] };
    const cleanInput = { ...options(empty), ctx: nextCtx, edits: [set(addr(1), "3")] };
    return [input, cleanInput].map(candidate => {
      const base = candidate.source.snapshot;
      const mutation = sdk.apply({ state: base, baseTx: base.tx, ctx: candidate.ctx, edits: candidate.edits });
      return tuple(candidate, { diff: mutation.diff, audit: auditSheet(sdk, mutation.state, candidate) });
    });
  },
  "mayotray.sheet.read": async () => {
    const { sdk, state } = sheet();
    const input = { ...options(state, 1, 1), address: addr(1), height: 2, width: 4 };
    const range = { ...input.address, row: input.address.row + input.skip, height: input.limit, width: input.width };
    const { tx, rows } = sdk.read({ state, ...range });
    assert.equal(rows[0][0][0], "error");
    return [tuple(input, { tx, rows, total: input.height, omitted: input.height - rows.length })];
  },
  "mayotray.table.inspect": async () => {
    const { sdk, state } = table();
    const input = options(state);
    const { tx } = sdk.validate({ state });
    const rows = state.tables.map(table => ({
      table: table.name, columns: table.columns.length, dataRows: table.rows.length, views: table.views.length,
    }));
    return [tuple(input, {
      tx, tables: rows.length, columns: rows.reduce((n, row) => n + row.columns, 0),
      dataRows: rows.reduce((n, row) => n + row.dataRows, 0), views: rows.reduce((n, row) => n + row.views, 0),
      ...page(rows, input),
    })];
  },
  "mayotray.table.audit": async () => {
    const { sdk, state } = table();
    const invalid = structuredClone(state);
    invalid.tables[0].rows[0].cells = invalid.tables[0].rows[0].cells.filter(cell => cell.column !== "amount");
    const valid = options(state);
    const refused = options(invalid);
    const output = validateAudit(sdk, HostError, invalid, refused);
    assert.equal(output.rows[0].code, "RequiredViolation");
    return [tuple(valid, validateAudit(sdk, HostError, state, valid)), tuple(refused, output)];
  },
  "mayotray.table.trace": async () => {
    const { sdk, state } = table();
    const { tx } = sdk.validate({ state });
    const shape = state.tables.find(table => table.name === tableName);
    const row = { ...options(state), table: tableName, target: { kind: "row", id: shape.rows[0].id } };
    const view = { ...options(state, 2), table: tableName, target: { kind: "view", name: shape.views[0].name } };
    const columns = shape.columns.map(column => ({ kind: "column", column }));
    return [
      tuple(row, { tx, found: true, ...page([{ kind: "row", row: shape.rows[0] }, ...columns], row) }),
      tuple(view, { tx, found: true, ...page([{ kind: "view", view: shape.views[0] }, ...columns], view) }),
    ];
  },
  "mayotray.table.impact": async () => {
    const { sdk, state } = table();
    const { tx } = sdk.validate({ state });
    const shape = state.tables.find(table => table.name === tableName);
    const input = { ...options(state), table: tableName, target: { kind: "column", name: "amount" } };
    const rows = shape.views.filter(view => viewUsesColumn(view, input.target.name));
    assert.deepEqual(rows.map(view => view.name), ["large"]);
    return [tuple(input, { tx, found: shape.columns.some(column => column.name === input.target.name),
      precision: "structural-candidates", ...page(rows, input) })];
  },
  "mayotray.table.preview": async () => {
    const { sdk, state } = table();
    const input = { ...options(state), ctx: nextCtx, edits: [
      { op: "updateRow", table: tableName, id: "order-a", patch: [{ column: "amount", value: int64(12) }] },
      { op: "addColumn", table: tableName, column: { name: "paid", kind: ["bool"], default: ["bool", false] } },
      { op: "defineView", table: tableName, view: { name: "paid", filter: ["eq", "paid", ["bool", true]] } },
    ] };
    const mutation = sdk.apply({ state, baseTx: state.tx, ctx: input.ctx, edits: input.edits });
    const chunk = { ...options(state), ctx: nextCtx, edits: [{
      op: "appendRows", table: tableName, columns: state.tables[0].columns.map(({ name, kind }) => ({ name, kind })),
      rows: [{ id: null, cells: [{ column: "amount", value: int64(11) }] }],
    }] };
    const appended = sdk.apply({ state, baseTx: state.tx, ctx: chunk.ctx, edits: chunk.edits });
    return [
      tuple(input, { diff: mutation.diff, audit: validateAudit(sdk, HostError, mutation.state, input) }),
      tuple(chunk, { diff: appended.diff, audit: validateAudit(sdk, HostError, appended.state, chunk) }),
    ];
  },
  "mayotray.table.query": async () => {
    const { sdk, state } = table();
    const input = { ...options(state, 1, 1), table: tableName, spec: {
      sort: [{ column: "amount" }],
      filter: ["and", ["gt", "amount", int64(0)], ["not", ["isNull", "category"]]],
    } };
    return [tuple(input, tableQueryPage(sdk.query({ state, table: input.table, spec: input.spec }), input))];
  },
  "mayotray.table.queryView": async () => {
    const { sdk, state } = table();
    return ["categories", "large"].map(name => {
      const input = { ...options(state, 1), table: tableName, name };
      return tuple(input, tableQueryPage(sdk.queryView({ state, table: input.table, name }), input));
    });
  },
  "mayotray.facts.inspect": async () => {
    const { sdk, state } = facts();
    const { tx, facts: derived } = sdk.derived({ state });
    const input = options(state, 2);
    const counts = new Map();
    for (const [names, key] of [
      [state.facts.map(fact => fact.predicate), "assertions"], [state.rules.map(rule => rule.head.predicate), "rules"],
      [derived.map(fact => fact.predicate), "derived"],
    ]) {
      for (const predicate of names) {
        if (!counts.has(predicate)) counts.set(predicate, { predicate, assertions: 0, rules: 0, derived: 0 });
        counts.get(predicate)[key] += 1;
      }
    }
    const rows = [...counts.keys()].sort().map(predicate => counts.get(predicate));
    return [tuple(input, { tx, assertions: state.facts.length, rules: state.rules.length, derived: derived.length, ...page(rows, input) })];
  },
  "mayotray.facts.audit": async () => {
    const { sdk, state, empty } = facts();
    const { state: other } = sdk.apply({ state: empty, edits: [assertFact(fact("member", alice, true))] });
    const invalid = { ...state, facts: [...state.facts, ...other.facts] };
    const valid = options(state);
    const refused = options(invalid);
    const output = validateAudit(sdk, FactsRefusal, invalid, refused);
    assert.equal(output.rows[0].code, "ArityMismatch");
    return [tuple(valid, validateAudit(sdk, FactsRefusal, state, valid)), tuple(refused, output)];
  },
  "mayotray.facts.trace": async () => {
    const { sdk, state } = facts();
    return [approved, fact("missing", alice)].map(goal => {
      const input = { ...options(state, 3), fact: goal };
      const { tx, explanation } = sdk.explain({ state, fact: input.fact });
      return tuple(input, { tx, proofDepth: proofDepth(explanation), ...page(flattenProof(explanation), input) });
    });
  },
  "mayotray.facts.impact": async () => {
    const { sdk, state, empty } = facts();
    return [[state, retractFact(member)], [sdk.apply({ state: empty, edits: [eligibilityRule, approvalRule] }).state, assertFact(member)]]
      .map(([base, edit]) => {
        const input = { ...options(base, 1), edit };
        const { diff } = sdk.apply({ state: base, edits: [input.edit] });
        const { added, removed } = diff.changedDerived;
        const rows = [...added.map(fact => ({ kind: "added", fact })), ...removed.map(fact => ({ kind: "removed", fact }))];
        assert.ok(rows.length > 1);
        return tuple(input, { baseTx: diff.baseTx, tx: diff.tx, added: added.length, removed: removed.length, ...page(rows, input) });
      });
  },
  "mayotray.facts.preview": async () => {
    const { sdk, state } = facts();
    const input = { ...options(state), ctx: nextCtx, edits: [removeRule("approval"), assertFact(fact("blocked", alice))] };
    const mutation = sdk.apply({ state, ctx: input.ctx, edits: input.edits });
    return [tuple(input, { diff: mutation.diff, audit: validateAudit(sdk, FactsRefusal, mutation.state, input) })];
  },
  "mayotray.facts.query": async () => {
    const { sdk, state } = facts();
    const input = { ...options(state), goal: [xGoal("eligible")], select: ["X"] };
    const { tx, rows } = sdk.query({ state, goal: input.goal, select: input.select });
    assert.equal(rows.length, 1);
    return [tuple(input, { tx, ...page(rows, input) })];
  },
  "mayotray.facts.derived": async () => {
    const { sdk, state } = facts();
    const input = options(state, 1, 1);
    const { tx, facts: rows } = sdk.derived({ state });
    assert.equal(rows.length, 2);
    assert.ok(rows.some(row => row.predicate === eligible.predicate));
    return [tuple(input, { tx, ...page(rows, input) })];
  },
};
