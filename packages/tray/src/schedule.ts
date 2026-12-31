import { canonical, type Doc, type Revision } from "@mayotray/host";
import type { Dependency, LinkSpec } from "@mayotray/link";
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

export function scheduler(links: LinkSpec[], engine: (doc: Doc) => OpenedEngine) {
  const active = links.filter(item => item.enabled);
  const docs = new Set(active.flatMap(item => [item.source.doc, item.target.doc]));
  const sources = new Set(active.map(item => item.source.doc));
  const cache = new Map<Doc, Projection>();
  return async function schedule(): Promise<Schedule> {
    const heads = new Map<Doc, Revision>();
    const blocked = new Map<string, string>();
    const dependencies: Dependency[] = [];
    for (const doc of docs) {
      const opened = engine(doc);
      try {
        const revision = await opened.host.head();
        heads.set(doc, revision);
        if (!sources.has(doc)) {
          await opened.host.pin(revision.tx);
          continue;
        }
        let projection = cache.get(doc);
        if (!projection || projection.revision.digest !== revision.digest || projection.revision.tx !== revision.tx) {
          const result = await opened.dependencies(revision.tx, active);
          const graph = Array.isArray(result) ? { dependencies: result, uncertain: [], incomplete: false } : result;
          projection = { revision, graph };
          cache.set(doc, projection);
        }
        const { graph } = projection;
        if (graph.incomplete || dependencies.length + graph.dependencies.length > 1024) {
          for (const spec of active) if (spec.source.doc === doc) blocked.set(spec.id, "IncompleteDependencies");
          continue;
        }
        for (const id of graph.uncertain) blocked.set(id, "UncertainDependency");
        dependencies.push(...graph.dependencies);
      } catch (error) {
        if (codeOf(error) !== "Forbidden") throw error;
        for (const spec of active) if (spec.source.doc === doc || spec.target.doc === doc) blocked.set(spec.id, "Forbidden");
      }
    }
    const order = orderLinks(active.filter(spec => !blocked.has(spec.id)), dependencies, blocked);
    const readers = new Set(order.map(spec => canonical(spec.source)));
    const targets = new Set(order.map(spec => canonical(spec.target)));
    const safe = dependencies.filter(({ doc, input, output }) =>
      readers.has(canonical({ doc, element: output })) && targets.has(canonical({ doc, element: input })));
    return { heads, blocked, dependencies: safe, order };
  };
}
