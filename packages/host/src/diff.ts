import { fields } from "./brain.js";
import type { BaseDiff, JournalDiff, Kit, Tx } from "./types.js";

type Counts = { changedInputs: number; recomputedDependents: number } | { changes: number };

function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function total(counts: Counts): number {
  return "changes" in counts ? counts.changes : counts.changedInputs + counts.recomputedDependents;
}

export function diffCodec<D extends BaseDiff>(kit: Pick<Kit<unknown, unknown, D>, "validateDiff" | "countDiff">, engine: string) {
  const sheet = engine === "mayotray.sheet/1";
  const empty: Counts = kit.countDiff ? { changes: 0 } : { changedInputs: 0, recomputedDependents: 0 };

  function measure(value: unknown, baseTx: Tx, tx: Tx): Counts | null {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const diff = value as Partial<JournalDiff>;
    if (diff.v !== 1 || diff.tx !== tx || diff.baseTx !== baseTx) return null;
    try {
      if (kit.validateDiff && !kit.validateDiff(value, baseTx, tx)) return null;
      if (kit.countDiff) {
        const changes = kit.countDiff(value as D);
        return count(changes) ? { changes } : null;
      }
      if (sheet || "changedInputs" in diff || "recomputedDependents" in diff) {
        if (!Array.isArray(diff.changedInputs) || !Array.isArray(diff.recomputedDependents)) return null;
        return { changedInputs: diff.changedInputs.length, recomputedDependents: diff.recomputedDependents.length };
      }
      return { changes: 1 };
    } catch {
      return null;
    }
  }

  function validCounts(value: unknown): value is Counts {
    if (fields(value, "changes")) return (!sheet || !!kit.countDiff) && count(value.changes);
    return !kit.countDiff && fields(value, "changedInputs", "recomputedDependents") &&
      count(value.changedInputs) && count(value.recomputedDependents);
  }

  return { empty, measure, validCounts };
}
