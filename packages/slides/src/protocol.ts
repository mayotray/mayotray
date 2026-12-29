import { EngineError } from "@mayotray/host";
import type {
  Bounds, Content, Deck, Edit, Element, Explanation, Finding, Flow, Layout, LayoutOverflow, LayoutSlot, Master,
  MutationDiff, Paint, Placeholder, Run, Scalar, Series, Slide, SlidesChange, SlidesSelectorKey, Slot, SlotChange, Snapshot, Token,
} from "./types.js";

export const kitId = "mayotray.slides";
export const engineId = "mayotray.slides/1";

export function check(condition: unknown): asserts condition {
  if (!condition) throw new EngineError("EngineProtocol");
}

export function fields(value: unknown, ...keys: string[]): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

type Guard<T> = (value: unknown) => value is T;

function shape<T>(guards: { [K in keyof T]-?: Guard<T[K]> }, optional: (keyof T)[] = []): Guard<T> {
  const keys = Object.keys(guards) as (keyof T & string)[];
  return (value): value is T => {
    const present = optional.length === 0 ? keys :
      keys.filter(key => !optional.includes(key) || (value != null && Object.hasOwn(value, key)));
    return fields(value, ...present) && present.every(key => guards[key](value[key]));
  };
}

function array<T>(item: Guard<T>): Guard<T[]> {
  return (value): value is T[] => Array.isArray(value) && value.every(item);
}

function oneOf<const T extends string | number>(...choices: T[]): Guard<T> {
  return (value): value is T => choices.some(choice => choice === value);
}

const text = (value: unknown): value is string => typeof value === "string";
const bool = (value: unknown): value is boolean => typeof value === "boolean";
const integer = (value: unknown): value is number => Number.isSafeInteger(value);
const id = (value: unknown): value is string => text(value) && /^[A-Za-z0-9._:-]{1,96}$/.test(value);
export const tx = (value: unknown): value is string => text(value) && /^(0|[1-9][0-9]{0,19})$/.test(value) &&
  BigInt(value) <= 0xffffffffffffffffn;

function scalar(value: unknown): value is Scalar {
  if (fields(value, "kind")) return value.kind === "blank";
  if (!fields(value, "kind", "value")) return false;
  if (value.kind === "bool") return bool(value.value);
  if (!text(value.value)) return false;
  switch (value.kind) {
    case "text":
    case "errorCode":
      return true;
    case "floatBits":
      return /^[a-f0-9]{16}$/.test(value.value);
    case "i64Decimal": {
      if (!/^(0|-?[1-9][0-9]{0,18})$/.test(value.value)) return false;
      const n = BigInt(value.value);
      return BigInt.asIntN(64, n) === n;
    }
    default:
      return false;
  }
}

const bounds = shape<Bounds>({ x: integer, y: integer, width: integer, height: integer });
const flow = shape<Flow>({ bounds, columns: integer, gapEmu: integer });
const layoutSlot = shape<LayoutSlot>({ id, column: integer, minHeightEmu: integer });
const slotChange = shape<SlotChange>({ slideId: id, slotId: id, authored: bool, before: bounds, after: bounds }, ["before", "after"]);
const overflowShape = shape<LayoutOverflow>({
  slideId: id, slotId: id, axis: oneOf("width", "height"), neededEmu: integer, availableEmu: integer, deficitEmu: integer,
});
export function overflow(value: unknown): value is LayoutOverflow {
  return overflowShape(value) && value.availableEmu >= 0 && value.deficitEmu > 0 &&
    value.neededEmu - value.availableEmu === value.deficitEmu;
}
export const overflows = array(overflow);
const token = shape<Token>({ key: id, kind: oneOf("color", "font", "size"), value: text });
const master = shape<Master>({ id, name: text, background: text });
const placeholder = shape<Placeholder>({ id, bounds });
const layout = shape<Layout>({ id, masterId: id, name: text, placeholders: array(placeholder) });
export const deck = shape<Deck>({
  width: integer, height: integer, title: text, theme: array(token), masters: array(master), layouts: array(layout),
});
const run = shape<Run>({ text, color: text, font: text, size: text, bold: bool, italic: bool });
const paint = shape<Paint>({ fill: text, stroke: text, strokeWidth: integer });
const series = shape<Series>({ name: text, values: array(text) });
const contents: { [K in Content["kind"]]: Guard<Extract<Content, { kind: K }>> } = {
  text_box: shape({ kind: oneOf("text_box"), runs: array(run), textAlign: oneOf("left", "center", "right") }),
  shape: shape({ kind: oneOf("shape"), paint, shape: oneOf("rect", "round_rect", "ellipse", "line", "arrow") }),
  table: shape({ kind: oneOf("table"), rows: array(array(scalar)) }),
  chart_spec: shape({ kind: oneOf("chart_spec"), plot: oneOf("bar", "line", "pie"), series: array(series) }),
  asset_slot: shape({ kind: oneOf("asset_slot"), slotKey: id }),
  link_slot: shape({ kind: oneOf("link_slot"), slotKey: id }),
};
function content(value: unknown): value is Content {
  return typeof value === "object" && value !== null && "kind" in value && text(value.kind) &&
    Object.hasOwn(contents, value.kind) && contents[value.kind as Content["kind"]](value);
}

export const element = shape<Element>({ id, bounds, content, allowOverlap: bool, background: bool, placeholder: text, slot: layoutSlot }, ["slot"]);
const slideFields = { id, background: text, flow, hidden: bool, layoutId: text, notes: text };
const slide = shape<Slide>({ ...slideFields, elements: array(element) }, ["flow"]);
export type SlideRow = Omit<Slide, "elements"> & { position: number; elementIds: string[] };
export const slideRow = shape<SlideRow>({ ...slideFields, position: integer, elementIds: array(id) }, ["flow"]);
export const slot = shape<Slot>({
  slotKey: id,
  sourceDoc: text,
  sourceRev: shape({ engine: text, tx, digest: (value): value is string => text(value) && /^[a-f0-9]{64}$/.test(value) }),
  value: scalar,
});
const header = { engine: oneOf(engineId), schema: oneOf(1), tx };
export const metadata = shape<Pick<Snapshot, "engine" | "schema" | "tx">>(header);
export const snapshot = shape<Snapshot>({ ...header, deck, slides: array(slide), slots: array(slot) });
export const inverseEdits = array((value: unknown): value is Edit =>
  fields(value, "op", "slideId", "slotId", "content") && value.op === "setSlot" &&
    id(value.slideId) && id(value.slotId) && content(value.content) ||
  fields(value, "op", "deck", "slides") && value.op === "setDeck" && deck(value.deck) && array(slide)(value.slides) ||
  fields(value, "op", "slot") && value.op === "bind" && slot(value.slot) ||
  fields(value, "op", "slotKey") && value.op === "unbind" && id(value.slotKey));

function selector(value: unknown): value is SlidesSelectorKey {
  return text(value) && (value === "deck" || /^(theme|master|layout|slide|element|slot)\/[A-Za-z0-9._:-]{1,96}$/.test(value));
}
const change = shape<SlidesChange>({ element: shape({ named: shape({ namespace: oneOf(kitId), key: selector }) }) });
export const mutationDiff = shape<MutationDiff>({
  v: oneOf(1), baseTx: tx, tx, slides: array(id), elements: array(id),
  changedInputs: array(change), recomputedDependents: array(change), slotChanges: array(slotChange),
}, ["slotChanges"]);
export const findings = array(shape<Finding>({ code: text, detail: text, location: text }));
export const explanation = shape<Explanation>({ target: selector, selectors: array(selector) });
export const strings = array(text);
