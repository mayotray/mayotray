import { canonical, HostError, isCommitPin, type CommitPin, type RecordModel, type RecordState } from "@mayotray/host";
import type { createPalette, Swatch } from "./index.js";
import type { Lens } from "./lenses.js";

/** Stable references belong to the application that owns the selection. Names can change. */
export type SavedLens = Pick<Lens, "id" | "label" | "channel" | "priority"> & {
  swatchId: string;
  selection: { doc: string; id: string; pin?: CommitPin };
};
type Definition = { kind: "background"; value: string } | { kind: "swatch" | "version"; swatch: Swatch }
  | { kind: "lens"; lens: SavedLens };
export type PaletteState = RecordState<Definition>;
export type PaletteEdit = { op: "background"; value: string } | { op: "swatch"; swatch: Swatch }
  | { op: "lens"; lens: SavedLens } | { op: "remove"; kind: "swatch" | "lens"; id: string };

function invalid(): never { throw new HostError("InvalidPalette"); }
function text(value: unknown) { return typeof value === "string" && value.trim().length > 0; }
function key(kind: "lens" | "swatch" | "version", id: string) {
  if (!text(id) || !id.isWellFormed()) invalid();
  return kind + "/" + encodeURIComponent(id);
}
function versionKey({ id, version }: Swatch) {
  if (!text(version) || !version.isWellFormed()) invalid();
  return key("version", id) + "/" + encodeURIComponent(version);
}
function checkLens(lens: SavedLens) {
  const { id, label, priority, channel, selection, swatchId } = lens;
  if (!text(id) || !text(label) || !text(swatchId) || !Number.isSafeInteger(priority) ||
      !["outline", "badge", "pattern"].includes(channel) || !text(selection?.id) || !text(selection.doc) ||
      Object.keys(lens).length !== 6 || Object.keys(selection).length !== (selection.pin === undefined ? 2 : 3) ||
      (selection.pin !== undefined && (!isCommitPin(selection.pin) || selection.pin.doc !== selection.doc))) invalid();
}

/** Save definitions independently. Each gesture still belongs to the application that committed it. */
export function paletteModel(palette: ReturnType<typeof createPalette>): RecordModel<Definition, PaletteEdit> {
  return {
    engine: "mayotray.palette/1", build: "@mayotray/palette@0.3.0",
    retainOnRevert: item => item.kind === "version",
    initial: () => new Map([["background", { kind: "background", value: "#fff" }]]),
    edit(records, edit) {
      switch (edit.op) {
        case "background": records.set("background", { kind: "background", value: edit.value }); break;
        case "swatch": {
          const { swatch } = edit;
          const version = versionKey(swatch);
          const previous = records.get(version);
          if (previous && (previous.kind !== "version" || canonical(previous.swatch) !== canonical(swatch))) {
            throw new HostError("SwatchVersionConflict");
          }
          records.set(version, { kind: "version", swatch });
          records.set(key("swatch", swatch.id), { kind: "swatch", swatch });
          break;
        }
        case "lens":
          checkLens(edit.lens);
          records.set(key("lens", edit.lens.id), { kind: "lens", lens: edit.lens });
          break;
        case "remove":
          if (!["swatch", "lens"].includes(edit.kind) || !records.delete(key(edit.kind, edit.id))) invalid();
          break;
        default: invalid();
      }
    },
    validate(records) {
      const background = records.get("background");
      if (background?.kind !== "background") invalid();
      palette.inspect({ value: background.value, background: background.value });
      for (const [name, item] of records) {
        switch (item.kind) {
          case "background":
            if (name !== "background") invalid();
            break;
          case "version":
            if (name !== versionKey(item.swatch)) invalid();
            palette.mark(item.swatch);
            break;
          case "swatch": {
            const saved = records.get(versionKey(item.swatch));
            if (name !== key("swatch", item.swatch.id) || saved?.kind !== "version" ||
                canonical(saved.swatch) !== canonical(item.swatch)) invalid();
            break;
          }
          case "lens": {
            checkLens(item.lens);
            if (name !== key("lens", item.lens.id) || records.get(key("swatch", item.lens.swatchId))?.kind !== "swatch") invalid();
            break;
          }
          default: invalid();
        }
      }
    },
  };
}

/** The caller resolves membership and permission at the requested cut before supplying targets. */
export function resolveLens(state: PaletteState, id: string, targets: Lens["targets"]): Lens {
  const item = state.records[key("lens", id)];
  if (item?.kind !== "lens") throw new HostError("UnknownLens");
  const swatch = state.records[key("swatch", item.lens.swatchId)];
  if (swatch?.kind !== "swatch") invalid();
  const { label, channel, priority } = item.lens;
  return { id, label, channel, priority, color: swatch.swatch.value, targets };
}
