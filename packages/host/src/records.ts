import { fields, HostError, isTx } from "./brain.js";
import { bindStore } from "./authorization.js";
import { canonical, parseCanonical } from "./canonical.js";
import { createDurableHost, type DurableHostOptions } from "./commit.js";
import type { BaseDiff, Kit, Row } from "./types.js";

export type RecordState<T> = { engine: string; tx: string; records: Record<string, T> };
export type RecordDiff = BaseDiff & { changedKeys: string[] };
export type RecordHostOptions<T = unknown, E = unknown> = Omit<DurableHostOptions<RecordState<T>, E, RecordDiff, never>,
  "kit" | "engine" | "build" | "tier" | "requireBuild">;
export type RecordModel<T, E> = {
  engine: string;
  build: string;
  allowRevert?: boolean;
  retainOnRevert?(value: T): boolean;
  initial(): Map<string, T>;
  edit(records: Map<string, T>, edit: E): void;
  /** Validate the entire candidate with the owning Wasm engine, including empty and forked states. */
  validate(records: ReadonlyMap<string, T>): void;
};

function invalid(): never { throw new HostError("InvalidRequest"); }

/** A small document of independently addressable records. Each changed key produces its own row patch. */
export function createRecordHost<T, E>(store: RecordHostOptions<T, E>, model: RecordModel<T, E>) {
  type State = RecordState<T>;
  const { engine, build } = model;
  function checked(tx: string, records: Map<string, T>): State {
    if (!isTx(tx) || records.has("")) invalid();
    model.validate(records);
    return { engine, tx, records: Object.fromEntries(records) };
  }
  function verify(state: State) {
    if (!fields(state, "engine", "tx", "records") || state.engine !== engine || !state.records ||
        typeof state.records !== "object" || Array.isArray(state.records)) invalid();
    return checked(state.tx, new Map(Object.entries(state.records)));
  }
  function change(state: State, baseTx: string, records: Map<string, T>) {
    if (state.tx !== baseTx || state.engine !== engine || !isTx(baseTx)) invalid();
    const tx = String(BigInt(baseTx) + 1n);
    const next = checked(tx, records);
    const keys = new Set([...Object.keys(state.records), ...records.keys()]);
    const changedKeys = [...keys].filter(key => !records.has(key) || !Object.hasOwn(state.records, key) ||
      canonical(state.records[key]) !== canonical(records.get(key))).sort();
    return { state: next, diff: { v: 1 as const, baseTx, tx, changedKeys } };
  }
  const kit: Kit<State, E, RecordDiff, never> = {
    init({ names }) {
      if (names.length) invalid();
      return { state: checked("0", model.initial()) };
    },
    validate({ state }) { return { tx: verify(state).tx }; },
    apply({ state, baseTx, edits }) {
      if (!edits.length) invalid();
      const records = new Map(Object.entries(structuredClone(state.records)));
      for (const edit of edits) model.edit(records, edit);
      return change(state, baseTx, records);
    },
    transition({ state, baseTx, target }) {
      if (model.allowRevert === false) throw new HostError("ForkRequired");
      if (target.engine !== engine) invalid();
      const records = new Map(Object.entries(structuredClone(target.records)));
      if (model.retainOnRevert) {
        for (const [key, value] of Object.entries(state.records)) {
          if (model.retainOnRevert(value)) records.set(key, structuredClone(value));
        }
      }
      return change(state, baseTx, records);
    },
    fork({ state }) { return { state: verify({ ...structuredClone(state), tx: "0" }) }; },
    toRows({ tx, records }) {
      const rows: Row[] = [{ relation: "header", key: "null", body: canonical({ engine, tx }) }];
      for (const [id, value] of Object.entries(records)) {
        rows.push({ relation: "record", key: canonical(id), body: canonical(value) });
      }
      return rows;
    },
    fromRows(rows) {
      const records = new Map<string, T>();
      let tx: string | undefined;
      for (const row of rows) {
        const value = parseCanonical(row.body);
        if (row.relation === "header") {
          if (tx !== undefined || row.key !== "null" || !fields(value, "engine", "tx") ||
              value.engine !== engine || !isTx(value.tx)) invalid();
          tx = value.tx;
        } else {
          const id = parseCanonical(row.key);
          if (row.relation !== "record" || typeof id !== "string" || records.has(id)) invalid();
          records.set(id, value as T);
        }
      }
      if (tx === undefined) invalid();
      return checked(tx, records);
    },
    countDiff(diff) { return diff.changedKeys.length; },
    validateDiff(value) {
      if (!fields(value, "v", "baseTx", "tx", "changedKeys") || !Array.isArray(value.changedKeys)) return false;
      return value.changedKeys.every((key, i, list) => typeof key === "string" && key && (!i || key > list[i - 1]));
    },
  };
  const host = createDurableHost({ ...bindStore(store), engine, build, tier: "full", kit, requireBuild: true });
  return { ...host, snapshot: host.read, kit };
}
