import { HostError, bindStore, createDurableHost } from "@mayotray/host";
import type { DurableHostOptions, Tx } from "@mayotray/host";
import { createTable } from "./table.js";
import type { QueryInput, QueryViewInput } from "./table.js";
import { fields, tx } from "./snapshot.js";
import type {
  Edit, Mutation, MutationDiff, RowChange, SchemaChange, Snapshot, ViewChange, WasmSource,
} from "./types.js";

export type TableChange =
  | ({ kind: "row" } & RowChange)
  | ({ kind: "schema" } & SchemaChange)
  | ({ kind: "view" } & ViewChange);
export type DurableDiff = Pick<MutationDiff, "v" | "baseTx" | "tx"> & {
  changedInputs: TableChange[];
  recomputedDependents: [];
};

type HostOptions = DurableHostOptions<Snapshot, Edit, DurableDiff, never>;
export type DurableKitOptions = Omit<HostOptions, "kit" | "engine" | "tier" | "build"> & { build?: string };

function journal({ state, diff }: Mutation): { state: Snapshot; diff: DurableDiff } {
  const { rows, schemas, views, ...stamp } = diff;
  return {
    state,
    diff: {
      ...stamp,
      changedInputs: [
        ...schemas.map(change => ({ ...change, kind: "schema" as const })),
        ...rows.map(change => ({ ...change, kind: "row" as const })),
        ...views.map(change => ({ ...change, kind: "view" as const })),
      ],
      recomputedDependents: [],
    },
  };
}

function validateDiff(value: unknown): boolean {
  return fields(value, "v", "baseTx", "tx", "changedInputs", "recomputedDependents") &&
    value.v === 1 && tx(value.baseTx) && tx(value.tx) && Array.isArray(value.recomputedDependents) &&
    value.recomputedDependents.length === 0 && Array.isArray(value.changedInputs) &&
    value.changedInputs.every((entry: unknown) => {
      if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return false;
      const change = entry as Record<string, unknown>;
      const keys = ["kind", "table", "before", "after"];
      if (change.kind === "row") keys.push("id");
      if (change.kind === "view") keys.push("name");
      if (!fields(change, ...keys) || typeof change.table !== "string" || (change.before === null && change.after === null)) {
        return false;
      }
      return [change.before, change.after].every(item => {
        if (item === null) return true;
        switch (change.kind) {
          case "schema":
            return Array.isArray(item) && item.every(column =>
              fields(column, "name", "kind", "default", "onDelete", "required", "unique") &&
              typeof column.name === "string" && Array.isArray(column.kind) &&
              (column.onDelete === "restrict" || column.onDelete === "setNull") &&
              typeof column.required === "boolean" && typeof column.unique === "boolean");
          case "row":
            return typeof change.id === "string" && fields(item, "id", "cells") &&
              item.id === change.id && Array.isArray(item.cells) && item.cells.every(cell =>
                fields(cell, "column", "value") && typeof cell.column === "string" && Array.isArray(cell.value));
          case "view":
            return typeof change.name === "string" &&
              fields(item, "name", "filter", "sort", "select", "limit", "offset", "groupBy", "aggregates") &&
              item.name === change.name && Array.isArray(item.sort) && Array.isArray(item.select) &&
              Array.isArray(item.groupBy) && Array.isArray(item.aggregates);
          default: return false;
        }
      });
    });
}

export type DurableTableOptions = { wasm: WasmSource; store: DurableKitOptions };

export function createDurableTable(options: DurableTableOptions): ReturnType<typeof openDurableTable>;
export function createDurableTable(wasm: WasmSource, options: DurableKitOptions): ReturnType<typeof openDurableTable>;
export function createDurableTable(...args: [DurableTableOptions] | [WasmSource, DurableKitOptions]) {
  return args.length === 1 ? openDurableTable(args[0].wasm, args[0].store) : openDurableTable(...args);
}

function openDurableTable(wasm: WasmSource, options: DurableKitOptions) {
  const table = createTable({ wasm });
  const { build = "@mayotray/table@0.3.0", ...config } = bindStore(options);
  const kit: HostOptions["kit"] = {
    init({ names, ctx }) {
      if (names.length !== 0) throw new HostError("InvalidRequest");
      return table.init({ ctx });
    },
    validate: table.validate,
    apply: input => journal(table.apply(input)),
    transition: input => journal(table.transition(input)),
    fork: table.fork,
    toRows: table.toRows,
    fromRows: table.fromRows,
    validateDiff,
  };
  const host = createDurableHost({ ...config, build, engine: "mayotray.table/1", tier: "full", kit });
  return {
    ...host,
    snapshot: host.read,
    info: table.info,
    kit: table,
    async query({ at, ...input }: QueryInput & { at?: Tx }) {
      const { state } = await host.read(at === undefined ? {} : { at });
      return table.query({ ...input, state });
    },
    async queryView({ at, ...input }: QueryViewInput & { at?: Tx }) {
      const { state } = await host.read(at === undefined ? {} : { at });
      return table.queryView({ ...input, state });
    },
  };
}

export type DurableTable = ReturnType<typeof createDurableTable>;
