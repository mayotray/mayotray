import type { Doc, Revision, Tx } from "@mayotray/host";
import type { Change, Scalar } from "@mayotray/link";

export type { Scalar } from "@mayotray/link";
export type WasmSource = WebAssembly.Module | BufferSource;
export type SlidesOptions = { wasm: WasmSource };
export const EMU_PER_INCH = 914400;
export type Bounds = { x: number; y: number; width: number; height: number };
export type TokenKind = "color" | "font" | "size";
export type Token = { key: string; kind: TokenKind; value: string };
export type Master = { id: string; name: string; background: string };
export type Placeholder = { id: string; bounds: Bounds };
export type Layout = { id: string; masterId: string; name: string; placeholders: readonly Placeholder[] };
export type Deck = {
  width: number;
  height: number;
  title: string;
  theme: readonly Token[];
  masters: readonly Master[];
  layouts: readonly Layout[];
};
export type Run = { text: string; color: string; font: string; size: string; bold: boolean; italic: boolean };
export type Align = "left" | "center" | "right";
export type Shape = "rect" | "round_rect" | "ellipse" | "line" | "arrow";
export type Paint = { fill: string; stroke: string; strokeWidth: number };
export type Plot = "bar" | "line" | "pie";
export type Series = { name: string; values: readonly string[] };
export type Content<R = Run, P = Paint> =
  | { kind: "text_box"; runs: readonly R[]; textAlign: Align }
  | { kind: "shape"; paint: P; shape: Shape }
  | { kind: "table"; rows: readonly (readonly Scalar[])[] }
  | { kind: "chart_spec"; plot: Plot; series: readonly Series[] }
  | { kind: "asset_slot"; slotKey: string }
  | { kind: "link_slot"; slotKey: string };
export type Element = {
  id: string;
  bounds: Bounds;
  content: Content;
  allowOverlap: boolean;
  background: boolean;
  placeholder: string;
};
export type Slide = {
  id: string;
  background: string;
  elements: readonly Element[];
  hidden: boolean;
  layoutId: string;
  notes: string;
};
export type Slot = { slotKey: string; sourceDoc: Doc; sourceRev: Revision; value: Scalar };
export type Snapshot = {
  engine: "mayotray.slides/1";
  schema: 1;
  tx: Tx;
  deck: Deck;
  slides: readonly Slide[];
  slots: readonly Slot[];
};

type Defaults<T, K extends keyof T> = Omit<T, K> & Partial<Pick<T, K>>;
export type DeckInput = Partial<Omit<Deck, "masters" | "layouts">> & {
  masters?: readonly Defaults<Master, "background">[];
  layouts?: readonly Defaults<Layout, "placeholders">[];
};
export type RunInput = Pick<Run, "text"> & Partial<Omit<Run, "text">>;
export type ContentInput = Content<RunInput, Partial<Paint>>;
export type ElementInput = Defaults<Omit<Element, "content">, "allowOverlap" | "background" | "placeholder"> & {
  content: ContentInput;
};
export type SlideInput = Pick<Slide, "id"> & Partial<Omit<Slide, "id" | "elements">> & {
  elements?: readonly ElementInput[];
};
export type Edit =
  | { op: "setDeck"; deck: DeckInput; slides: readonly SlideInput[] }
  | { op: "setSlide"; slide: SlideInput }
  | { op: "removeSlide"; slideId: string }
  | { op: "bind"; slot: Slot }
  | { op: "unbind"; slotKey: string };

export type SlidesSelectorKey = "deck" | `${"theme" | "master" | "layout" | "slide" | "element" | "slot"}/${string}`;
export type SlidesChange = Change & { element: { named: { namespace: "mayotray.slides"; key: SlidesSelectorKey } } };
export type MutationDiff = {
  v: 1;
  baseTx: Tx;
  tx: Tx;
  slides: readonly string[];
  elements: readonly string[];
  changedInputs: readonly SlidesChange[];
  recomputedDependents: readonly SlidesChange[];
};
export type Mutation = { state: Snapshot; diff: MutationDiff };
export type Finding = { code: string; detail: string; location: string };
export type Explanation = { target: SlidesSelectorKey; selectors: readonly SlidesSelectorKey[] };
