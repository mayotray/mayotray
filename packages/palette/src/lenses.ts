import { HostError } from "@mayotray/host";
import { keyOf, type Match, type Ref } from "./recall.js";

export type Lens = {
  id: string; priority: number; channel: "outline" | "badge" | "pattern";
  label: string; color: string; targets: readonly Ref[];
};
export type Scale = {
  unit: string;
  bands: { from: number; label: string; color: string }[];
  missing: { label: string; color: string };
};

/** A shared, stepped scale. The last interval is open-ended. Never silently clamp a low value. */
export function scaleLens(id: string, scale: Scale, values: readonly (Ref & { value: number | null })[]): Lens[] {
  const { bands, missing, unit } = scale;
  if (!unit || !bands.length || bands.some((b, i) => !Number.isSafeInteger(b.from) ||
      (i > 0 && b.from <= bands[i - 1]!.from))) throw new HostError("InvalidScale");
  const buckets = [...bands, missing].map(({ label, color }, index) => ({
    id: id + "/" + index, label: label + " (" + unit + ")", color, priority: 0, channel: "badge" as const,
    targets: [] as Ref[],
  }));
  for (const { source, id, value } of values) {
    if (value !== null && !Number.isSafeInteger(value)) throw new HostError("InvalidValue");
    const index = value === null ? bands.length : bands.findLastIndex(b => value >= b.from);
    if (index < 0) throw new HostError("BelowScale");
    buckets[index]!.targets.push({ source, id });
  }
  return buckets.filter(b => b.targets.length);
}
export function combine(left: readonly Ref[], right: readonly Ref[], op: "union" | "intersection" | "difference") {
  const other = new Set(right.map(keyOf));
  const targets = op === "union" ? [...left, ...right] : left.filter(ref => other.has(keyOf(ref)) === (op === "intersection"));
  return [...new Map(targets.map(ref => [keyOf(ref), ref])).values()];
}

/** Return a disposable view. The caller must supply the latest authorized target set. */
export function project(lenses: readonly Lens[], visible: readonly Ref[]) {
  const allowed = new Set(visible.map(keyOf));
  const winners = new Map<string, Omit<Lens, "targets" | "id"> & Ref & { lensId: string }>();
  const suppressed: { ref: Ref; lensId: string; winner: string }[] = [];
  const ids = new Set<string>();
  for (const { targets, ...lens } of lenses.toSorted((a, b) => b.priority - a.priority)) {
    if (!lens.label || !lens.id || ids.has(lens.id) || !Number.isSafeInteger(lens.priority)) throw new HostError("InvalidLens");
    ids.add(lens.id);
    for (const { source, id } of targets) {
      const ref = { source, id };
      if (!allowed.has(keyOf(ref))) continue;
      const key = keyOf(ref) + lens.channel;
      const winner = winners.get(key);
      if (!winner) winners.set(key, { ...lens, ...ref, lensId: lens.id });
      else if (winner.lensId !== lens.id) {
        if (winner.priority === lens.priority) throw new HostError("LensConflict");
        suppressed.push({ ref, lensId: lens.id, winner: winner.lensId });
      }
    }
  }
  const overlay = [...winners.values()];
  const legend = [...new Set(overlay.map(item => item.label))];
  return { overlay, legend, suppressed };
}

export function reviewLens(matches: readonly Match[], color = "#ff0") {
  const direct = matches.filter(m => m.open !== null);
  const lens: Lens = { id: "review", channel: "outline", priority: 0, label: "Highlighted during review", color, targets: direct };
  return { ...project([lens], direct), historyOnly: matches.filter(m => m.open === null) };
}
