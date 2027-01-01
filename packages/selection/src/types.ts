import type { AuthorizationContext, OperationAuthorization, BrainPort, CommitPin, Doc, Revision, Tx } from "@mayotray/host";

export type SelectionKey = { doc: Doc; name: string };
export type SelectionRule<Ref> = SelectionKey & {
  inputs: readonly Ref[];
  block: { runtime: string; source: string };
};
export type SelectionPin = Revision | CommitPin;
export type SelectionFailure = "RuntimeUnavailable" | "EvaluationFailed";
type SelectionInput = { input: Revision; inputPin?: CommitPin };
export type SelectionVersion<Ref> = SelectionInput & {
  revision: Revision;
  base: Revision | null;
  rule: SelectionRule<Ref>;
  definitionTx: Tx;
  failure: SelectionFailure | null;
  result: (SelectionInput & { tx: Tx; definitionTx: Tx; refs: Ref[] }) | null;
};

export type SelectionChange = {
  key: SelectionKey;
  revision: Revision;
  membershipChanged: boolean;
  failure: SelectionFailure | null;
};
export type SelectionInspection = {
  staleSelections: SelectionKey[];
  withheld: number;
  consistent: boolean;
  epoch: string;
};
export type SelectionCatalog = {
  epoch: string;
  heads: { key: SelectionKey; tx: Tx }[];
};

export interface NamedSelections<Ref> {
  define(rule: SelectionRule<Ref>, expected: Tx | null, attribution?: AuthorizationContext): Promise<SelectionVersion<Ref>>;
  read(key: SelectionKey, at?: Tx): Promise<SelectionVersion<Ref>>;
  refresh(key: SelectionKey, attribution?: AuthorizationContext): Promise<SelectionVersion<Ref>>;
}

export interface SelectionHandle<Ref> extends NamedSelections<Ref> {
  epoch(): string;
  inspect(pins: ReadonlyMap<Doc, SelectionPin>): Promise<SelectionInspection>;
  reconcile(apply: boolean, attribution?: AuthorizationContext): Promise<SelectionInspection>;
  reconcileLocked(apply: boolean, attribution?: AuthorizationContext): Promise<SelectionInspection>;
}

/** Synchronous trusted storage. Scopes are canonical JSON tuples [actor, doc, name]. */
export interface SelectionLog<Ref> {
  epoch(): string;
  /** Capture all heads for this actor and their epoch in one snapshot. */
  snapshot(actor: string): SelectionCatalog;
  get(scope: string, at?: Tx): SelectionVersion<Ref> | undefined;
  /** Compare the head, run the optional guard, and append with one epoch increment atomically. */
  append(scope: string, expected: Tx | null, entry: SelectionVersion<Ref>, guard?: () => boolean): void;
}

export type SelectionAuthorization = { doc: Doc; actor: string; action: "read" | "apply" };
export type SelectionOptions<Ref> = {
  actor: string;
  brain: BrainPort;
  authorize?(input: SelectionAuthorization): boolean | Promise<boolean>;
  authorizeOperation?(input: OperationAuthorization): boolean | Promise<boolean>;
  authorizationContext?: AuthorizationContext;
  validateInputs?(rule: SelectionRule<Ref>): void;
  head(doc: Doc): SelectionPin | Promise<SelectionPin>;
  /** Return one flag per input, or null when this runtime is unavailable. */
  resolve(rule: SelectionRule<Ref>, input: Revision): readonly boolean[] | null | Promise<readonly boolean[] | null>;
  /** Optional synchronous check against the source in the same consistency boundary as the log. */
  guardInput?(doc: Doc, pin: SelectionPin): boolean;
  log?: SelectionLog<Ref>;
  onChange?(event: SelectionChange): unknown;
  exclusive?<T>(run: () => Promise<T>): Promise<T>;
};
