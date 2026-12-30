import { HostError, isRevision } from "./brain.js";
import { parseCanonical } from "./canonical.js";
import { sameRevision } from "./history.js";
import type { RevisionEvent, RevisionSubscription, SubscribeOptions } from "./revisions.js";
import type { Ctx, Doc, JsonText, Revision, Tx, TxMeta } from "./types.js";

export type CommitDraftOptions = {
  requestId: string;
  ctx?: Ctx;
  diffLimit?: number;
  txMeta?: Partial<TxMeta>;
};

export type SharedHost<S, E, D> = {
  read(): Promise<{ revision: Revision; state: S }>;
  apply(input: CommitDraftOptions & { baseTx: Tx; edits: E[] }): Promise<JsonText>;
  subscribe(docId: Doc, options: SubscribeOptions, listener: (event: RevisionEvent<D>) => void): RevisionSubscription;
};

export type ViewSnapshot<S, E> = {
  latestRevision: Revision;
  latestState: S;
  draft: E[] | null;
  baseRevision: Revision | null;
};

export type ViewEvent<S, E> =
  | ({ type: "state" } & ViewSnapshot<S, E>)
  | ({ type: "remote_advance"; draft: E[]; baseRevision: Revision } & ViewSnapshot<S, E>)
  | { type: "error"; error: unknown };

export function createSharedHostClient<S, E, D>({ docId, host }: { docId: Doc; host: SharedHost<S, E, D> }) {
  type View = (event: ViewEvent<S, E>) => void;
  type Draft = { edits: E[]; base: Revision };
  const views = new Set<View>();
  let baseline: { revision: Revision; state: S } | undefined;
  let target: Revision | undefined;
  let draft: Draft | undefined;
  let committing: Draft | undefined;
  let sequence = 0;
  let accepted = 0;
  let subscription: RevisionSubscription | undefined;
  let mounting: Promise<void> | undefined;
  let generation = 0;
  let updating: Promise<void> | undefined;

  function nextGeneration() {
    updating = undefined;
    accepted = ++sequence;
    return ++generation;
  }

  function snapshot(): ViewSnapshot<S, E> | undefined {
    if (!baseline) return;
    return structuredClone({
      latestRevision: baseline.revision, latestState: baseline.state,
      draft: draft?.edits ?? null, baseRevision: draft?.base ?? null,
    });
  }

  function publish(advanced = false) {
    if (!baseline) return;
    for (const view of views) {
      const value = snapshot()!;
      if (advanced && draft && draft !== committing && !sameRevision(draft.base, baseline.revision)) {
        view({ ...value, type: "remote_advance", draft: value.draft!, baseRevision: value.baseRevision! });
      } else view({ ...value, type: "state" });
    }
  }

  function report(error: unknown) {
    for (const view of views) view({ type: "error", error });
  }

  function advance(revision: Revision) {
    if (!target || BigInt(revision.tx) > BigInt(target.tx)) target = { ...revision };
  }

  async function refresh() {
    const request = ++sequence;
    const result = await host.read();
    if (request < accepted) return;
    const { revision } = result;
    if (!isRevision(revision)) throw new HostError("InvalidResponse");
    if (target && (BigInt(revision.tx) < BigInt(target.tx) ||
        (revision.tx === target.tx && !sameRevision(revision, target)))) return;
    accepted = request;
    advance(revision);
    const changed = !baseline || !sameRevision(baseline.revision, revision);
    baseline = structuredClone(result);
    publish(changed);
  }

  function synchronize(force = false): Promise<void> {
    if (updating) return updating;
    if (!force && baseline && target && sameRevision(baseline.revision, target)) return Promise.resolve();
    const current = generation;
    updating = (async () => {
      try {
        let requested;
        do {
          requested = target;
          await refresh();
        } while (generation === current && requested !== target && target &&
          (!baseline || !sameRevision(baseline.revision, target)));
      } finally {
        if (generation === current) updating = undefined;
      }
    })();
    return updating;
  }

  function receive(event: RevisionEvent<D>) {
    if (event.docId !== docId) return;
    if (event.type === "resync_required") {
      if (target && BigInt(event.head.tx) < BigInt(target.tx)) return;
      if (updating && target && sameRevision(target, event.head)) return;
      accepted = ++sequence;
      target = { ...event.head };
    } else {
      advance(event.revision);
    }
    const current = generation;
    if (!updating) void synchronize(event.type === "resync_required").catch(error => {
      if (generation === current) report(error);
    });
  }

  async function mount(current: number) {
    if (!baseline) await refresh();
    if (generation !== current || !baseline) return;
    subscription = host.subscribe(docId, {
      sinceRevision: { ...baseline.revision },
      onError(error) { if (generation === current) report(error); },
    }, event => { if (generation === current) receive(event); });
    await subscription.ready;
  }

  function ensureMounted() {
    if (mounting || !views.size) return mounting;
    const current = nextGeneration();
    mounting = mount(current);
    void mounting.catch(error => {
      if (generation !== current) return;
      subscription?.unsubscribe();
      subscription = undefined;
      mounting = undefined;
      report(error);
    });
    return mounting;
  }

  function subscribeView(view: View) {
    const listener: View = event => view(event);
    views.add(listener);
    ensureMounted();
    if (baseline) view({ type: "state", ...snapshot()! });
    return () => {
      if (!views.delete(listener) || views.size) return;
      nextGeneration();
      subscription?.unsubscribe();
      subscription = undefined;
      mounting = undefined;
    };
  }

  async function poll() {
    const ready = ensureMounted();
    const current = generation;
    await ready;
    if (generation !== current) return;
    await subscription?.poll();
    if (generation === current) await synchronize();
  }

  function setDraft(edits: E[]) {
    if (!baseline) throw new HostError("NotReady");
    draft = { edits: structuredClone(edits), base: draft?.base ?? baseline.revision };
    publish();
  }

  function clearDraft() {
    draft = undefined;
    publish();
  }

  async function commitDraft(input: CommitDraftOptions) {
    if (!draft || committing || !baseline) throw new HostError("InvalidRequest");
    const before = baseline.revision;
    if (before.tx === draft.base.tx && !sameRevision(before, draft.base)) throw new HostError("Conflict", { headTx: before.tx });
    const saving = draft;
    committing = saving;
    let result: JsonText;
    try {
      result = await host.apply({ ...input, baseTx: saving.base.tx, edits: structuredClone(saving.edits) });
      const { ok, value: { tx, digest, engine } } = parseCanonical(result) as { ok: true; value: Revision };
      if (ok !== true || !isRevision({ tx, digest, engine })) throw new HostError("InvalidResponse");
      advance({ tx, digest, engine });
    } catch (error) {
      committing = undefined;
      if (saving === draft && !sameRevision(before, baseline.revision)) publish(true);
      throw error;
    }
    committing = undefined;
    try {
      if (saving === draft) clearDraft();
      await synchronize();
    } catch (cause) {
      throw new HostError("RefreshFailed", { committed: true, receipt: result, cause }, { cause });
    }
    return result;
  }

  return { subscribeView, getSnapshot: snapshot, refresh, poll, setDraft, clearDraft, commitDraft };
}
