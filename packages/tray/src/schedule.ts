import { canonical, type Doc, type Revision } from "@mayotray/host";
import type { Dependency, LinkSpec } from "@mayotray/link";
import { same } from "./evidence.js";
import { codeOf } from "./failures.js";
import type { DependencyProjection, OpenedEngine } from "./types.js";

type Projection = { revision: Revision; graph: DependencyProjection };
export type Schedule = {
  heads: Map<Doc, Revision>;
  blocked: Map<string, string>;
  dependencies: Dependency[];
  order: LinkSpec[];
};

function orderLinks(active: LinkSpec[], dependencies: Dependency[], blocked: Map<string, string>) {
  const writers = new Map(active.map(spec => [canonical(spec.target), spec]));
  const inputs = new Map<string, Set<LinkSpec>>();
  for (const { doc, input, output } of dependencies) {
    const writer = writers.get(canonical({ doc, element: input }));
    if (!writer) continue;
    const key = canonical({ doc, element: output });
    const list = inputs.get(key) ?? new Set();
    list.add(writer);
    inputs.set(key, list);
  }
  const order: LinkSpec[] = [];
  const stack: LinkSpec[] = [];
  const pending = new Set<LinkSpec>();
  const indices = new Map<LinkSpec, number>();
  function visit(spec: LinkSpec): number {
    const index = indices.size;
    indices.set(spec, index);
    stack.push(spec);
    pending.add(spec);
    let low = index;
    const source = canonical(spec.source);
    const upstream = inputs.get(source) ?? new Set();
    const writer = writers.get(source);
    if (writer) upstream.add(writer);
    for (const parent of upstream) {
      if (!indices.has(parent)) low = Math.min(low, visit(parent));
      else if (pending.has(parent)) low = Math.min(low, indices.get(parent)!);
    }
    if (index === low) {
      const cyclic = stack.at(-1) !== spec || upstream.has(spec);
      let member: LinkSpec;
      do {
        member = stack.pop()!;
        pending.delete(member);
        if (cyclic) blocked.set(member.id, "CycleDetected");
        else order.push(member);
      } while (member !== spec);
    }
    return low;
  }
  for (const spec of active) if (!indices.has(spec)) visit(spec);
  return order;
}

/** Returns a function that reads the schedule. Given a document, it reads only that one again and keeps the rest. */
export function scheduler(links: LinkSpec[], engine: (doc: Doc) => OpenedEngine) {
  const active = links.filter(item => item.enabled);
  const docs = new Set(active.flatMap(item => [item.source.doc, item.target.doc]));
  const sources = new Set(active.map(item => item.source.doc));
  const heads = new Map<Doc, Revision>();
  const projections = new Map<Doc, Projection>();
  const denied = new Set<Doc>();
  let assembled: Omit<Schedule, "heads"> | undefined;

  function invalidate() {
    assembled = undefined;
  }

  async function refresh(doc: Doc) {
    const opened = engine(doc);
    heads.delete(doc);
    try {
      const revision = await opened.host.head();
      heads.set(doc, revision);
      if (!sources.has(doc)) await opened.host.pin(revision.tx);
      else {
        const prior = projections.get(doc);
        if (prior?.revision.digest !== revision.digest || prior.revision.tx !== revision.tx) {
          const result = await opened.dependencies(revision.tx, active);
          const graph = Array.isArray(result) ? { dependencies: result, uncertain: [], incomplete: false } : result;
          projections.set(doc, { revision, graph });
          if (!same(prior?.graph, graph)) invalidate();
        }
      }
      if (denied.delete(doc)) invalidate();
    } catch (error) {
      if (codeOf(error) !== "Forbidden") throw error;
      if (!denied.has(doc)) invalidate();
      denied.add(doc);
    }
  }

  function assemble(): Omit<Schedule, "heads"> {
    const blocked = new Map<string, string>();
    const dependencies: Dependency[] = [];
    for (const doc of docs) {
      if (denied.has(doc)) {
        for (const spec of active) if (spec.source.doc === doc || spec.target.doc === doc) blocked.set(spec.id, "Forbidden");
        continue;
      }
      const graph = projections.get(doc)?.graph;
      if (!graph) continue;
      if (graph.incomplete || dependencies.length + graph.dependencies.length > 1024) {
        for (const spec of active) if (spec.source.doc === doc) blocked.set(spec.id, "IncompleteDependencies");
        continue;
      }
      for (const id of graph.uncertain) blocked.set(id, "UncertainDependency");
      dependencies.push(...graph.dependencies);
    }
    const order = orderLinks(active.filter(spec => !blocked.has(spec.id)), dependencies, blocked);
    const readers = new Set(order.map(spec => canonical(spec.source)));
    const targets = new Set(order.map(spec => canonical(spec.target)));
    const safe = dependencies.filter(({ doc, input, output }) =>
      readers.has(canonical({ doc, element: output })) && targets.has(canonical({ doc, element: input })));
    return { blocked, dependencies: safe, order };
  }

  return async function schedule(changed?: Doc): Promise<Schedule> {
    for (const doc of changed === undefined ? docs : [changed]) await refresh(doc);
    assembled ??= assemble();
    return { heads: new Map(heads), ...assembled };
  };
}
