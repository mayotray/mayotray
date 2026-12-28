import { canonical } from "@mayotray/host";
import { createTable, tableWasmUrl, type Snapshot as Tables, type Edit as TableEdit,
  type QuerySpec, type ViewSpec, type Predicate } from "@mayotray/table";
import { createFacts, factsWasmUrl, type Snapshot as Facts, type Edit as FactEdit, type Fact, type Rule, type MutationDiff as FactDiff } from "@mayotray/facts";
import { createSearch, searchWasmUrl, type Snapshot as Search, type Edit as SearchEdit,
  type Query } from "@mayotray/search";
import { context, digest, json, preview, requireDomain, requireInput, wasm, type Options, type Report, type Row } from "./contract.js";

function positions(kind: string, before: readonly unknown[], after: readonly unknown[]) {
  const items: Row[] = [];
  for (let index = 0; index < Math.max(before.length, after.length); index++) {
    const a = before[index] ?? null, b = after[index] ?? null;
    if (canonical(a) !== canonical(b)) items.push({ kind, index, before: a, after: b });
  }
  return items;
}

function structure(state: Tables): Report {
  const items = state.tables.map(t => ({ table: t.name, columns: t.columns.length, rows: t.rows.length, views: t.views.length }));
  const total = (key: "columns" | "rows" | "views") => items.reduce((n, item) => n + item[key], 0);
  return { summary: `table · tx ${state.tx}`, digest: digest(state), items,
    counts: { tables: items.length, rows: total("rows"), columns: total("columns"), views: total("views") } };
}

function recordTrace(state: Tables, target: Row): Report {
  const { table, id, view } = target;
  requireInput(Object.keys(target).length === 2 && typeof table === "string" &&
    (typeof id === "string" || typeof view === "string"), "Expected --target {table,id} or {table,view}");
  const source = state.tables.find(t => t.name === table);
  requireDomain(source, "Unknown table");
  const row = source.rows.find(r => r.id === id);
  const spec = source.views.find(v => v.name === view);
  requireDomain(row || spec, "Unknown row or view");
  return { summary: `${table} · stored record and schema`, digest: digest(state),
    items: [{ table, columns: source.columns, ...(row ? { row } : { view: spec }) }] };
}

function readsColumn(view: ViewSpec, column: string) {
  function uses(filter: Predicate): boolean {
    switch (filter[0]) {
      case "not": return uses(filter[1]);
      case "and": case "or": {
        const [, ...terms] = filter;
        return terms.some(uses);
      }
      default: return filter[1] === column;
    }
  }
  return (!view.select.length && !view.groupBy.length && !view.aggregates.length) || view.select.includes(column) ||
    view.sort.some(key => key.column === column) || view.groupBy.includes(column) ||
    view.aggregates.some(a => a.column === column) || (view.filter && uses(view.filter));
}

function targetsColumn(edit: TableEdit, column: string) {
  if (edit.op === "dropColumn") return edit.column === column;
  if (edit.op === "addColumn") return edit.column.name === column;
  const fields = "patch" in edit ? edit.patch : "values" in edit ? edit.values : null;
  return fields && (Array.isArray(fields) ? fields.some(f => f.column === column) : Object.hasOwn(fields, column));
}

export function table(state: Tables, args: Options): Report {
  requireInput(args.query === undefined || (args.verb === "impact" && args.set !== undefined),
    "Table --query requires impact with --set");
  const kit = createTable(wasm(tableWasmUrl));
  function audit(state: Tables) {
    kit.validate({ state });
    return structure(state);
  }
  const base = audit(state);
  if (args.verb === "inspect" || args.verb === "audit") return base;
  if (args.verb === "trace") return recordTrace(state, json(args.target!));
  const edit = args.set === undefined ? null : json(args.set) as TableEdit;
  const change = edit && kit.apply({ state: structuredClone(state), baseTx: state.tx, ctx: state.ctx, edits: [edit] });
  if (args.verb === "preview" && change) return preview(state, change.diff, () => audit(change.state));

  const target = json(args.target!);
  const { table, id, column } = target;
  requireInput(Object.keys(target).length === 2 && typeof table === "string" &&
    (typeof id === "string" || typeof column === "string"), "Expected --target {table,id} or {table,column}");
  requireInput(!edit || ("table" in edit && edit.table === table &&
    (typeof column === "string" ? targetsColumn(edit, column) : "id" in edit && edit.id === id)), "Edit must match --target");
  const source = state.tables.find(t => t.name === table);
  requireDomain(source, "Unknown table");
  requireDomain(change || (column === undefined ? source.rows.some(r => r.id === id) :
    source.columns.some(c => c.name === column)), "Unknown row or column");
  const changedTables = new Set(change?.diff.rows.map(row => row.table));
  const inserted = change?.diff.rows.some(row => row.before === null);
  const items: Row[] = [];
  for (const relation of state.tables) {
    if (relation !== source && !changedTables.has(relation.name)) continue;
    for (const view of relation.views) {
      if (relation === source && typeof column === "string" && !inserted && !readsColumn(view, column)) continue;
      items.push({ kind: "candidateView", table: relation.name, view: view.name });
    }
  }
  if (change) {
    for (const row of change.diff.rows) items.push({ kind: "row", ...row });
    for (const schema of change.diff.schemas) items.push({ kind: "schema", ...schema });
  }
  if (change && args.query !== undefined) {
    const spec: QuerySpec = json(args.query);
    const before = kit.query({ state, table, spec });
    const after = kit.query({ state: change.state, table, spec });
    if ("rows" in before && "rows" in after) items.push(...positions("queryRow", before.rows, after.rows));
    if ("groups" in before && "groups" in after) items.push(...positions("queryGroup", before.groups, after.groups));
  }
  return { summary: `${table} · candidate views${change ? " and measured edits" : ""}`, digest: base.digest, items };
}

function factTarget(value: string | Row) {
  if (typeof value === "string") return value;
  requireInput(typeof value.predicate === "string" && Array.isArray(value.args), "Expected a Fact or rule ID");
  return value as Fact;
}

function ruleImpact(state: Facts, target: Fact | string): Report {
  const predicate = typeof target === "string" ? state.rules.find(rule => rule.id === target)?.head.predicate : target.predicate;
  requireDomain(predicate, "Unknown rule or predicate");
  const readers = new Map<string, Rule[]>();
  for (const rule of state.rules) {
    for (const { pattern } of rule.body) {
      const rules = readers.get(pattern.predicate) ?? [];
      rules.push(rule);
      readers.set(pattern.predicate, rules);
    }
  }
  const items = new Map<string, Row>();
  if (typeof target === "string") items.set(target, { ruleId: target, predicate });
  const predicates = new Set([predicate]);
  for (const name of predicates) {
    for (const rule of readers.get(name) ?? []) {
      items.set(rule.id, { ruleId: rule.id, predicate: rule.head.predicate });
      predicates.add(rule.head.predicate);
    }
  }
  return { summary: "Potential rule dependencies by predicate, not tuple matches", digest: digest(state), items: [...items.values()] };
}

function matchesFact(edit: FactEdit, target: Fact | string) {
  if (typeof target !== "string") return "fact" in edit && canonical(edit.fact) === canonical(target);
  return (edit.op === "addRule" && edit.rule?.id === target) || (edit.op === "removeRule" && edit.id === target);
}

function factChanges(diff: FactDiff) {
  return (["changedAssertions", "changedRules", "changedDerived"] as const).flatMap(kind =>
    (["added", "removed"] as const).flatMap(change => diff[kind][change].map(value => ({ kind, change, value }))));
}

export function facts(state: Facts, args: Options): Report {
  requireInput(args.query === undefined, "Facts does not accept --query");
  const kit = createFacts(wasm(factsWasmUrl));
  function audit(state: Facts) {
    kit.validate({ state });
    return { summary: `facts · tx ${state.tx}`, digest: digest(state),
      counts: { assertions: state.facts.length, rules: state.rules.length, derived: kit.derived({ state }).facts.length } };
  }
  if (args.verb === "inspect" || args.verb === "audit") return audit(state);
  kit.validate({ state });
  if (args.verb === "trace") {
    const fact = json(args.target!) as Fact;
    return { summary: "facts · explanation", digest: digest(state), items: [kit.explain({ state, fact })] };
  }
  const apply = (edit: FactEdit) => kit.apply({ state: structuredClone(state), edits: [edit] });
  if (args.verb === "preview") {
    const change = apply(json(args.set!) as FactEdit);
    return preview(state, change.diff, () => audit(change.state));
  }
  const raw = args.target!;
  const target = factTarget(raw.trimStart().startsWith("{") ? json(raw) : raw);
  if (args.set === undefined) {
    if (typeof target !== "string") kit.explain({ state, fact: target });
    return ruleImpact(state, target);
  }
  const edit = json(args.set) as FactEdit;
  requireInput(matchesFact(edit, target), "Edit must match --target");
  return { summary: "facts · measured changes", digest: digest(state), items: factChanges(apply(edit).diff) };
}

export function search(state: Search, args: Options): Report {
  requireInput(args.query === undefined || args.verb !== "inspect", "Search inspect does not accept --query");
  const kit = createSearch({ wasm: wasm(searchWasmUrl) });
  const query = args.query === undefined ? null : json(args.query) as Query;
  function audit(state: Search) {
    kit.validate({ state });
    const result = query && kit.query({ state, query });
    return { summary: `search · tx ${state.tx}`, digest: digest(state),
      counts: { documents: state.search_documents.length, stopWords: state.search_config.stopWords.length,
        ...(result && { matches: result.total, returned: result.hits.length, facets: result.facets.length }) },
      items: [{ weights: state.search_config.weights }] };
  }
  if (args.verb === "inspect" || args.verb === "audit") return audit(state);
  kit.validate({ state });
  const apply = (edit: SearchEdit) => kit.apply({ state: structuredClone(state), baseTx: state.tx, ctx: context, edits: [edit] });
  if (args.verb === "preview") {
    const change = apply(json(args.set!) as SearchEdit);
    return preview(state, change.diff, () => audit(change.state));
  }
  requireInput(query, "Search trace and impact require --query");
  const target = args.target!;
  const id = target.trimStart().startsWith("{") ? json(target).id : target;
  requireInput(typeof id === "string", "Expected a document ID");
  const before = kit.query({ state, query });
  if (args.verb === "trace") {
    const hit = before.hits.find(h => h.id === id) ?? null;
    return { summary: `search · ${hit ? "observed hit" : "not present in result window"}`, digest: digest(state),
      items: [{ id, hit, total: before.total, offset: query.offset ?? 0, returned: before.hits.length }] };
  }
  const config = target === "config";
  const edit: SearchEdit = args.set !== undefined ? json(args.set) as SearchEdit : config ?
    { op: "configure", config: kit.init({ ctx: context }).state.search_config } : { op: "delete", id };
  requireInput(edit.op === "configure" ? config : !config && (edit.op === "upsert" ? edit.document?.id : edit.id) === id,
    "Edit must match --target");
  requireDomain(edit.op !== "delete" || state.search_documents.some(document => document.id === id), "Unknown document");
  const after = kit.query({ state: apply(edit).state, query });
  const items = positions("hit", before.hits, after.hits);
  for (const facet of before.facets) {
    const next = after.facets.find(f => f.name === facet.name)!;
    for (const change of positions("bucket", facet.buckets, next.buckets)) items.push({ facet: facet.name, ...change });
  }
  return { summary: `search · ${config && !args.set ? "reset config" : edit.op} · supplied query window and facet positions`,
    digest: digest(state), counts: { before: before.total, after: after.total }, items };
}
