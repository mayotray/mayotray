import { createMarkdown, markdownWasmUrl, type Edit, type Section, type Snapshot } from "@mayotray/markdown";
import { contextAt, digest, json, preview, requireDomain, wasm, type Options, type Report } from "./contract.js";

export function markdown(state: Snapshot, args: Options): Report {
  const kit = createMarkdown({ wasm: wasm(markdownWasmUrl) });
  function audit(current: Snapshot) {
    kit.validate({ state: current });
    const counts = { sections: current.sections.length, tasks: current.tasks.length,
      open: current.tasks.filter(task => !task.checked).length, links: current.links.length };
    return { summary: `markdown · tx ${current.tx}`, digest: digest(current), counts };
  }
  if (args.verb === "preview") {
    const { state: next, diff } = kit.apply({ state, baseTx: state.tx, ctx: contextAt(args.time), edits: [json(args.set!) as Edit] });
    return preview(state, diff, () => audit(next));
  }
  const base = audit(state);
  const { sections, tasks } = state;
  if (args.verb === "audit") return base;
  if (args.verb === "inspect") return { ...base, items: [...sections] };
  const index = sections.findIndex(section => section.slug === args.target);
  const target = sections[index];
  requireDomain(target, "Unknown Markdown section");
  if (args.verb === "trace") {
    const path: Section[] = [target];
    for (let i = index - 1; i >= 0; i--) {
      const section = sections[i]!;
      if (section.depth < path[0]!.depth) path.unshift(section);
    }
    return { ...base, items: path };
  }
  let end = index + 1;
  while (end < sections.length && sections[end]!.depth > target.depth) end++;
  const descendants = sections.slice(index + 1, end);
  const slugs = new Set([target.slug, ...descendants.map(section => section.slug)]);
  return { ...base, items: [...descendants, ...tasks.filter(task => task.sectionSlug && slugs.has(task.sectionSlug))] };
}
