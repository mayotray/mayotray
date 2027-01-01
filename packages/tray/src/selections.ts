import {
  createMemorySelectionLog, createSelections, type SelectionKey, type SelectionLog as Log,
  type SelectionRule as Rule, type SelectionVersion as Version,
} from "@mayotray/selection";
import type { CommitPin, Doc, Revision, Tx } from "@mayotray/host";
import type { ElementRef, Scalar } from "@mayotray/link";
import { checkEndpoint } from "./endpoints.js";
import { TrayError } from "./error.js";
import type { TrayCoordinator } from "./store.js";
import type { AdapterStore, OpenedEngine, TrayEvent } from "./types.js";
import { floatFromBits } from "./values.js";

export type { SelectionChange, SelectionKey } from "@mayotray/selection";
export type NamedSelections = {
  define(rule: SelectionRule, expected: Tx | null): Promise<SelectionVersion>;
  read(key: SelectionKey, at?: Tx): Promise<SelectionVersion>;
  refresh(key: SelectionKey): Promise<SelectionVersion>;
};
export type SelectionLog = Log<ElementRef>;
export type SelectionRule = Rule<ElementRef>;
export type SelectionVersion = Version<ElementRef>;
export type SelectionRunner = (input: {
  block: SelectionRule["block"]; values: readonly Scalar[];
}) => readonly boolean[] | Promise<readonly boolean[]>;

const logs = new WeakMap<TrayCoordinator, SelectionLog>();

export function memorySelections(coordinator: TrayCoordinator): SelectionLog {
  let log = logs.get(coordinator);
  if (!log) logs.set(coordinator, log = createMemorySelectionLog());
  return log;
}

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
  store: AdapterStore;
  engine(doc: Doc): OpenedEngine;
  exclusive<T>(run: () => Promise<T>): Promise<T>;
  checkOpen(): void;
  log: SelectionLog;
  run: SelectionRunner | undefined;
  guard: ((doc: Doc, pin: CommitPin) => boolean) | undefined;
  emit(event: TrayEvent): void;
};

export function namedSelections({ store, engine, exclusive, checkOpen, log, run, guard, emit }: Options) {
  const { actor, brain, authorize, authorizeOperation } = store;
  const selections = createSelections<ElementRef>({
    actor, brain, authorize, ...(authorizeOperation !== undefined && { authorizeOperation }),
    authorizationContext: { origin: "tray" },
    exclusive, log,
    head: doc => engine(doc).host.pin(),
    ...(guard && { guardInput: (doc: Doc, pin: CommitPin | Revision) => "commitDigest" in pin && guard(doc, pin) }),
    onChange: event => emit({ type: "selection", ...event }),
    validateInputs(rule) {
      const { kind } = engine(rule.doc);
      for (const element of rule.inputs) {
        if (!element || typeof element !== "object") throw new TrayError("InvalidEndpoint");
        checkEndpoint({ doc: rule.doc, element }, kind);
      }
    },
    async resolve(rule, input) {
      const opened = engine(rule.doc);
      const values: Scalar[] = [];
      for (const ref of rule.inputs) values.push(await opened.readScalar(ref, input.tx));
      const block = rule.block;
      if (block.runtime === "tray.scalar/1") return values.map(predicate(block.source));
      return run ? run({ block, values }) : null;
    },
  });
  const guarded = <A extends unknown[], R>(call: (...args: A) => Promise<R>) => async (...args: A): Promise<R> => {
    checkOpen();
    try {
      return await call(...args);
    } finally {
      checkOpen();
    }
  };
  const api: NamedSelections = {
    define: guarded((rule: SelectionRule, expected: Tx | null) => selections.define(rule, expected)),
    read: guarded(selections.read),
    refresh: guarded((key: SelectionKey) => selections.refresh(key)),
  };
  return { api, inspect: selections.inspect, reconcileLocked: selections.reconcileLocked, epoch: selections.epoch };
}
