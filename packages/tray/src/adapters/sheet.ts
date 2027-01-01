import { bindStore, resolveBuild } from "@mayotray/host";
import type { Edit, MutationDiff } from "@mayotray/sheet";
import { createWorkbook } from "@mayotray/sheet";
import { TrayError } from "../error.js";
import { formulaDependencies } from "../formulas.js";
import { endpointOf, sheetCell } from "../endpoints.js";
import { asDurable } from "../host.js";
import type { AdapterStore, CellRef, EngineAdapter, OpenedEngine, WasmSource } from "../types.js";
import { fromSheetValue, scalarToSheetInput } from "../values.js";

function isDiff(value: unknown): value is MutationDiff {
  return value !== null && typeof value === "object" && "changedInputs" in value && "recomputedDependents" in value;
}

export function createSheetAdapter(wasm: WasmSource): EngineAdapter {
  const module = resolveBuild(wasm);
  return {
    kind: "sheet",
    open(doc, store: AdapterStore): OpenedEngine {
      const book = createWorkbook({ ...bindStore(store), module, doc });
      return {
        kind: "sheet",
        doc,
        host: asDurable({
          ...book,
          read: input => input?.at === undefined ? book.snapshot() : book.snapshot({ at: input.at }),
        }),
        endpoint: (ref: CellRef | string) => endpointOf(doc, sheetCell(ref)),
        projectChanges(diff) {
          if (!isDiff(diff) || diff.structure?.length) return undefined;
          return [...diff.changedInputs, ...diff.recomputedDependents]
            .map(({ sheetId, row, col }) => ({ element: { sheetCell: { sheetId, row, col } } }));
        },
        async dependencies(at, links) {
          return formulaDependencies(doc, await book.formulaGraph({ at }), links);
        },
        async readScalar(element, at) {
          if (!("sheetCell" in element)) throw new TrayError("InvalidEndpoint", { element });
          const { sheetId, row, col } = element.sheetCell;
          const result = await book.read({
            sheetId, row, col, height: 1, width: 1, ...(at === undefined ? {} : { at }),
          });
          const value = result.rows[0]?.[0];
          if (!value) return { kind: "blank" };
          return fromSheetValue(value);
        },
        writeEdits(element, value) {
          if (!("sheetCell" in element)) throw new TrayError("InvalidEndpoint", { element });
          return [{ op: "set", ...element.sheetCell, input: scalarToSheetInput(value) }];
        },
        audit: at => book.findings({ at }),
        async previewEdits(head, edits, ctx) {
          const branch = await book.branchAt(head);
          const next = await branch.withEdits({ edits: edits as Edit[], ctx });
          return {
            base: book.kit.findings({ state: branch.state }),
            candidate: book.kit.findings({ state: next.state }),
            standing: branch.state.cells.flatMap(({ value, sheetId, row, col }) =>
              value[0] === "error" ? [`${value[1]}:${sheetId}:${row}:${col}`] : []),
          };
        },
      };
    },
  };
}
