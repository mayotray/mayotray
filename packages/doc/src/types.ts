import type { Doc, Revision, Tx } from "@mayotray/host";
import type { Change, Scalar } from "@mayotray/link";

export type { Scalar } from "@mayotray/link";

export type WasmSource = WebAssembly.Module | BufferSource;
export type DocKind = "document" | "deck";
export type NodeKind = "section" | "slide";
export type BlockKind = "heading" | "paragraph" | "bullets" | "callout" | "table" | "asset_ref";
export type TextExpectation = "text" | "date" | "asset_uri";
export type IntegerExpectation = "i64" | "percent_bps";

export type SlotBinding = { slotKey: string } & (
  | { expected: TextExpectation; fallback?: Extract<Scalar, { kind: "text" }>; format?: never }
  | { expected: IntegerExpectation; fallback?: Extract<Scalar, { kind: "i64Decimal" }>; format?: never }
  | { expected: "currency_minor"; fallback?: Extract<Scalar, { kind: "i64Decimal" }>; format?: string }
);
export type Slot = { slotKey: string; sourceDoc: Doc; sourceRev: Revision; value: Scalar };
export type Token = { key: string; value: string };
export type Root = { kind: DocKind; title: string; theme: readonly Token[] };

export type Part =
  | { kind: "literal"; text: string }
  | { kind: "slot"; slot: SlotBinding }
  | { kind: "token"; token: string };
export type Block<P = Part> = { id: string; kind: BlockKind; rows: readonly (readonly P[])[] };
export type Node<P = Part> = { id: string; kind: NodeKind; title: string; blocks: readonly Block<P>[] };
export type Affinity = "before" | "after";
type TextAddress = { blockId: string; row?: number; column?: number };
export type RangeHandle = TextAddress & { affinity: Affinity; baseRev: Tx; start: number; end: number };
export type RevisionOp =
  | { op: "replace"; range: RangeHandle; text: string }
  | { op: "join" | "split"; range: RangeHandle; rightId: string }
  | { op: "addAnchor"; range: RangeHandle; threadId: string; text: string }
  | { op: "removeAnchor"; range: RangeHandle; threadId: string };
export type Proposal = { actor: string; proposalId: string; ops: readonly RevisionOp[] } & (
  | { status: "pending"; resolvedBy?: never }
  | { status: "accepted" | "rejected"; resolvedBy: string }
);
export type CommentAnchor = TextAddress & {
  actor: string; affinity: Affinity; commentId: string; offset: number; text: string;
};
export type RevisionStep = TextAddress & {
  actor: string; start: number; end: number; inserted: number;
  addedAnchor?: string; removedAnchor?: string; joined?: string; split?: string;
};
export type Review = {
  rev: Tx;
  reviewer?: string;
  anchors: readonly CommentAnchor[];
  history: readonly RevisionStep[];
  proposals: readonly Proposal[];
};
export type ReviewEdit =
  | { op: "requireProposals"; actor: string }
  | { op: "direct"; actor: string; ops: readonly RevisionOp[] }
  | { op: "propose"; actor: string; proposalId: string; ops: readonly RevisionOp[] }
  | { op: "acceptProposal" | "rejectProposal"; actor: string; proposalId: string };
export type Edit =
  | ReviewEdit
  | { op: "setTemplate"; root: Omit<Root, "theme"> & { theme?: Root["theme"] }; nodes: readonly Node[] }
  | { op: "bind"; slot: Slot }
  | { op: "unbind"; slotKey: string };

export type Snapshot = {
  engine: "mayotray.doc/1";
  schema: 1;
  tx: Tx;
  doc_root: Root;
  doc_nodes: readonly Node[];
  doc_review?: Review;
  doc_slots: readonly Slot[];
};
export type Provenance = {
  slotKey: string;
  sourceDoc: Doc | null;
  sourceRev: Revision | null;
  fallback: boolean;
};
export type ResolvedPart = { text: string } & (
  | { provenance: Provenance; token?: never }
  | { token: string; provenance?: never }
  | { provenance?: never; token?: never }
);
export type ResolvedAst = { root: Root; nodes: readonly Node<ResolvedPart>[]; tx: Tx };

export type DocSelectorKey = "root" | "review" | `${"theme" | "slot" | "block" | "section" | "slide"}/${string}`;
export type DocChange = Change & { element: { named: { namespace: "mayotray.doc"; key: DocSelectorKey } } };
export type MutationDiff = {
  v: 1;
  baseTx: Tx;
  tx: Tx;
  sections: readonly string[];
  slides: readonly string[];
  blocks: readonly string[];
  changedInputs: readonly DocChange[];
  recomputedDependents: readonly DocChange[];
};
export type Mutation = { state: Snapshot; diff: MutationDiff };
export type SlotLocation = { nodeId: string; blockId: string; slotKey: string };
