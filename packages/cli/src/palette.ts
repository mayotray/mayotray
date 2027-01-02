import type { createDurablePalette, PaletteEdit, PaletteState } from "@mayotray/palette";
import { context, digest, json, preview, requireDomain, type Options, type Report } from "./contract.js";

type Kit = ReturnType<typeof createDurablePalette>["kit"];

function references(item: PaletteState["records"][string]) {
  if (item.kind === "lens") return ["swatch/" + encodeURIComponent(item.lens.swatchId)];
  if (item.kind !== "swatch") return [];
  return ["version/" + [item.swatch.id, item.swatch.version].map(encodeURIComponent).join("/")];
}

export function palette(state: PaletteState, args: Options, kit: Kit): Report {
  function audit(current: PaletteState) {
    kit.validate({ state: current });
    const counts = { swatches: 0, versions: 0, lenses: 0 };
    for (const { kind } of Object.values(current.records)) {
      if (kind === "swatch") counts.swatches++;
      else if (kind === "version") counts.versions++;
      else if (kind === "lens") counts.lenses++;
    }
    return { summary: `palette · tx ${current.tx}`, digest: digest(current), counts };
  }
  const base = audit(state);
  if (args.verb === "audit") return base;
  if (args.verb === "preview") {
    const { state: next, diff } = kit.apply({ state: structuredClone(state), baseTx: state.tx, ctx: context,
      edits: [json(args.set!) as PaletteEdit] });
    return preview(state, diff, () => audit(next));
  }
  const records = Object.entries(state.records);
  if (args.verb === "inspect") return { ...base, items: records.map(([key, item]) => ({ key, ...item })) };
  requireDomain(Object.hasOwn(state.records, args.target!), "Unknown palette record");
  const found = new Set([args.target!]);
  for (const key of found) {
    if (args.verb === "trace") for (const source of references(state.records[key]!)) found.add(source);
    else for (const [id, item] of records) if (references(item).includes(key)) found.add(id);
  }
  if (args.verb === "impact") found.delete(args.target!);
  return { ...base, items: [...found].map(key => ({ key, ...state.records[key]! })) };
}
