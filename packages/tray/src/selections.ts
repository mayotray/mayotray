import { createSelections, type NamedSelections as Catalog, type SelectionLog as Log,
  type SelectionRule as Rule, type SelectionVersion as Version } from "@mayotray/selection";
export type { SelectionKey } from "@mayotray/selection";
export type NamedSelections = Catalog<ElementRef>;
export type SelectionLog = Log<ElementRef>;
export type SelectionRule = Rule<ElementRef>;
export type SelectionVersion = Version<ElementRef>;

import { canonical, type BrainPort, type Doc } from "@mayotray/host";
import type { ElementRef, Scalar } from "@mayotray/link";
import { sheetCell, slotElement, slotKeyOf } from "./endpoints.js";
import { TrayError } from "./error.js";
import { floatFromBits } from "./values.js";
import type { Authorization, OpenedEngine, TrayEvent } from "./types.js";

export type SelectionRunner = (input: {
  block: SelectionRule["block"]; values: readonly Scalar[];
}) => readonly boolean[] | Promise<readonly boolean[]>;
const runtime = "tray.scalar/1";

// A portable, bounded predicate language. Stored strings never enter a JS evaluator.
function predicate(source: string): (item: Scalar) => boolean {
  if (source === "present") return item => item.kind !== "blank";
  if (source.startsWith("text == ")) {
    const text = source.slice("text == ".length);
    return item => item.kind === "text" && item.value === text;
  }
  const match = /^number (>=|<=|>|<|==) (-?\d+(?:\.\d+)?)$/.exec(source);
  if (!match || !Number.isFinite(Number(match[2]))) throw new TrayError("InvalidPredicate");
  const threshold = Number(match[2]);
  return item => {
    if (item.kind !== "floatBits") return false;
    const value = floatFromBits(item.value);
    switch (match[1]) {
      case ">": return value > threshold;
      case "<": return value < threshold;
      case ">=": return value >= threshold;
      case "<=": return value <= threshold;
      default: return value === threshold;
    }
  };
}

type Options = {
  actor: string;
  brain: BrainPort;
  authorize(input: Authorization): boolean | Promise<boolean>;
  engine(doc: Doc): OpenedEngine;
  exclusive<T>(run: () => Promise<T>): Promise<T>;
  log: SelectionLog | undefined;
  run: SelectionRunner | undefined;
  emit(event: TrayEvent): void;
};

export function namedSelections({ actor, brain, authorize, engine, exclusive, log, run, emit }: Options) {
  if (!log) {
    const unavailable = async (): Promise<never> => { throw new TrayError("SelectionStorageUnavailable"); };
    return { api: { define: unavailable, refresh: unavailable, read: unavailable }, reconcile: async () => [] };
  }
  const selections = createSelections<ElementRef>({
    actor, brain, authorize, exclusive, log,
    head: doc => engine(doc).host.head(),
    onChange: event => emit({ type: "selection", ...event }),
    validateInputs(rule) {
      const opened = engine(rule.doc);
      for (const ref of rule.inputs) {
        if (!ref || typeof ref !== "object") throw new TrayError("InvalidEndpoint");
        const cell = "sheetCell" in ref;
        if ((opened.kind === "sheet") !== cell) throw new TrayError("InvalidEndpoint");
        const normalized = cell
          ? sheetCell(ref.sheetCell)
          : slotElement(opened.kind, slotKeyOf(ref));
        if (canonical(ref) !== canonical(normalized)) {
          throw new TrayError("InvalidEndpoint");
        }
      }
    },
    async resolve(rule, input) {
      const opened = engine(rule.doc);
      const values: Scalar[] = [];
      for (const ref of rule.inputs) values.push(await opened.readScalar(ref, input.tx));
      const block = rule.block;
      if (block.runtime === runtime) return values.map(predicate(block.source));
      return run ? run({ block, values }) : null;
    },
  });
  const { reconcile, ...api } = selections;
  return { api, reconcile };
}
