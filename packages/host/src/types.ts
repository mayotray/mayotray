export type Tx = string;
export type Doc = string;
export type JsonText = string;
export type Revision = { tx: Tx; digest: string; engine: string };
/** Time belongs to commit evidence. State references keep their original shape. */
export type BrainRevision = Revision & { recordedAtMs?: string };
export type RecordingTime = { recordedAtMs: string; observedAtMs?: string };
export type TxMeta = {
  actor: string;
  cause: "event" | "decision" | "derived" | "revert";
  outcomeId?: string;
  inputTags?: Record<string, string>;
  reason?: string;
  evidenceRefs?: string[];
};
export type CommitPin = {
  doc: Doc; engine: string; tx: Tx; stateDigest: string; commitDigest: string; buildDigest: string;
};
export type Action = "create" | "apply" | "revertTo" | "fork" | "head" | "read" | "changesSince" | "seal" | "compact";
export type Authorization = { doc: Doc; actor: string; action: Action };
/** Host never emits `preview` or `export`. They are reserved for adapters that check access in front of Host. */
export type AuthorizationEffect = "read" | "preview" | "export" | "write" | "revert" | "fork" | "seal" | "compact";
/** `namespace` is the row relation. `key` is the canonical JSON text of the row key. */
export type AuthorizationResource = { doc: Doc; namespace?: string; key?: string };
export type AuthorizationOrigin = "sdk" | "gateway" | "link" | "tray";
export type AuthorizationTool = { name: string; mode: "inspect" | "read" | "export" | "mutate" };
/** Trusted attribution from the application. Never copy it from a client request. */
export type AuthorizationContext = {
  origin?: AuthorizationOrigin;
  tool?: AuthorizationTool | null;
  relatedDocs?: readonly { doc: Doc; linkId?: string }[];
  onBehalfOf?: string;
};
export type OperationAuthorization = Authorization & {
  phase: "request" | "commit";
  engine: string;
  effects: readonly AuthorizationEffect[];
  editOps: readonly string[];
  resources: readonly AuthorizationResource[];
  scope: { kind: "document" } | { kind: "listed"; complete: boolean };
  base: CommitPin | null;
  origin: AuthorizationOrigin;
  tool: AuthorizationTool | null;
  relatedDocs?: readonly { doc: Doc; linkId?: string }[];
  onBehalfOf?: string;
  receiptDigest?: string;
};
export type CommitHeader = {
  schema: "mayotray.commit/1";
  recordedAtMs?: string;
  observedAtMs?: string;
  doc: Doc;
  engine: string;
  tx: Tx;
  parentCommitDigest: string | null;
  stateDigest: string;
  buildDigest: string | null;
  build: string;
  tier: string;
  opDigest: string;
  ctxDigest: string;
  patchDigest: string;
  diffDigest: string;
  txMeta: TxMeta;
};
export type Commit = { header: CommitHeader; commitDigest: string };
export type Row = { relation: string; key: JsonText; body: JsonText };
export type Patch = {
  relation: string;
  key: JsonText;
  before: JsonText | null;
  after: JsonText | null;
};
export type HistoryEntry = { base: BrainRevision | null; revision: BrainRevision; receiptId?: string; actor?: string };
export type Checkpoint = { revision: Revision; rows: Row[]; header?: HistoryEntry };
export type Entry = {
  base: Revision | null;
  revision: Revision;
  receiptId?: string;
  build: string;
  tier: string;
  operation: JsonText;
  context: JsonText;
  patch: Patch[];
  diff: JsonText | null;
  commit?: Commit;
  targetState?: JsonText;
};
export type TimeWindow = { previous: Entry | null; match: Entry | null; next: Entry | null };
export type Receipt = { requestId: string; fingerprint: string; tx: Tx; result: JsonText; commit?: Commit };
export type CompactOptions = { pruneReceiptsBeforeTx?: Tx };
export type Proposal = { entry: Entry; receipt: Receipt; checkpoint?: Checkpoint };
export type Decision =
  | { kind: "committed" | "duplicate"; receipt: Receipt }
  | { kind: "conflict"; head: Revision | null }
  | { kind: "mismatch" };

export type CommitGuard = (head: (doc: Doc) => Revision | null) => boolean;

export interface StorageAdapter {
  head(doc: Doc): Promise<Revision | null>;
  readonly generation?: number;
  historyIdentity?(doc: Doc): Promise<string>;
  headCommitDigest?(doc: Doc): string | null | Promise<string | null>;
  floor?(doc: Doc): Promise<Tx>;
  receipt(doc: Doc, requestId: string): Promise<Receipt | null>;
  load(doc: Doc, at?: Tx): Promise<{ checkpoint: Checkpoint; anchorEntry?: Entry; tail: Entry[]; at: Revision } | null>;
  range(doc: Doc, after: Tx, through: Tx, includeCommit?: boolean): Promise<Entry[]>;
  /** From one retained view: last entry at or before cutoff (undated entries sort first), plus its neighbors.
   * With no match, return the floor entry as `next`. Never include entries outside [floor, through].
   */
  timeWindow?(doc: Doc, floor: Tx, through: Tx, cutoffMs: string): Promise<TimeWindow>;
  readonly supportsReceiptPruning?: boolean;
  compact?(doc: Doc, floor: Tx, checkpoint: Checkpoint, commitDigest: string, options?: CompactOptions): Promise<void>;
  readonly supportsCommitGuard?: boolean;
  commit(doc: Doc, proposal: Proposal, guard?: CommitGuard): Promise<Decision>;
}

export type PlanRequest = {
  method: "create" | "apply" | "revertTo" | "fork";
  head: BrainRevision | null;
  baseTx: Tx | null;
  at: Tx | null;
  sourceHead: Tx | null;
  fingerprint: string;
  prior: Pick<Receipt, "fingerprint" | "tx"> | null;
};
export type Plan =
  | { action: "reuse"; tx: Tx }
  | { action: "stage"; baseTx: Tx | null; tx: Tx; at: Tx | null; checkpoint: boolean };
export type Link = { base: BrainRevision; revision: BrainRevision };

export interface BrainPort {
  plan(input: PlanRequest): Plan;
  window(input: { after: Tx; through: Tx }): { after: Tx; through: Tx; count: number };
  verify(input: { start: BrainRevision; links: Link[]; end: BrainRevision }): { tx: Tx };
  checkRead?(input: { floor: Tx; at: Tx; head: Tx }): { tx: Tx };
  verifyRetained?(input: { anchor: BrainRevision; entries: HistoryEntry[]; end: BrainRevision }): { tx: Tx };
}

export type Ctx = { clockMs: string; seed: string; timeZone: string; tzVersion: string };
export type PortableTzVersion = "2026e" | "2026f";

export function isPortableTzVersion(value: unknown): value is PortableTzVersion {
  return value === "2026e" || value === "2026f";
}

export type BaseDiff = { v: 1; baseTx: Tx; tx: Tx };
export type JournalDiff = BaseDiff & {
  changedInputs: readonly unknown[];
  recomputedDependents: readonly unknown[];
};

export interface Kit<S, E, D, N = unknown> {
  init(input: { names: N[]; ctx: Ctx }): { state: S };
  validate(input: { state: S }): { tx: Tx };
  apply(input: { state: S; baseTx: Tx; ctx: Ctx; edits: E[] }): { state: S; diff: D };
  transition(input: { state: S; baseTx: Tx; ctx: Ctx; target: S }): { state: S; diff: D };
  fork(input: { state: S }): { state: S };
  forkTo?(input: { state: S; target: Doc }): { state: S };
  toRows(state: S): Row[];
  fromRows(rows: Row[]): S;
  validateDiff?(diff: unknown, baseTx: Tx, tx: Tx): boolean;
  receiptState?(diff: D): S;
  countDiff?(diff: D): number;
  /** Name an edit for authorization when its operation is not a top-level `op`. */
  editOp?(edit: E): string;
  projectPatch?(input: { before: S; state: S; diff: D }): Patch[] | undefined;
}
