import { canonical, HostError } from "@mayotray/host";

export type Mark = { swatch: string; version: string; rgba: number; family: string; method: "declared" | "srgb-v1" };
export type Target = { id: string; original: string };
export type Gesture = {
  eventId: string; gestureId: string; occurredAtMs: string; targets: Target[];
  origin: "manual" | "agent" | "rule" | "import" | "copy";
  operation: "apply" | "replace" | "clear" | "undo" | "redo";
  channel: "highlight" | "fill"; after: Mark | null; causedBy?: string;
};
export type Action = Gesture & { actor: string; recordedAtMs: string; tx: string };
export type Journal = Period & { source: string; throughTx: string; baselineUnknown?: boolean; actions: Action[] };
export type Ref = { source: string; id: string };
export type Evidence = Omit<Action, "targets"> & { original: string };
export type Match = Ref & { evidence: Evidence[]; open: string | null; state: string; current: Mark | null };
export type Period = { startMs: string; endMs: string };
export type Plan = Period & {
  actor: string; color: { family: string } | { rgba: number } | { swatch: string; version?: string };
  basis?: "occurred" | "recorded";
};
export type Access = (ref: Ref) => { open: string | null; current?: Mark | null } | undefined;
export const keyOf = ({ source, id }: Ref) => canonical([source, id]);

function check(ok: unknown): asserts ok {
  if (!ok) throw new HostError("InvalidRequest");
}
function integer(value: string) {
  check(typeof value === "string" && /^(0|[1-9][0-9]{0,19})$/.test(value));
  return BigInt(value);
}
function text(value: unknown) { return typeof value === "string" && value.length > 0; }

export function validateGesture(action: Gesture) {
  check(text(action.eventId) && text(action.gestureId) && Array.isArray(action.targets) && action.targets.length &&
    action.targets.every(t => text(t.id) && text(t.original)) &&
    new Set(action.targets.map(t => t.id)).size === action.targets.length);
  integer(action.occurredAtMs);
  check(["highlight", "fill"].includes(action.channel) &&
    ["manual", "agent", "rule", "import", "copy"].includes(action.origin) &&
    ["apply", "replace", "clear", "undo", "redo"].includes(action.operation));
  if (action.operation === "undo" || action.operation === "redo") check(text(action.causedBy));
  else check((action.operation === "clear") === (action.after === null));
  const mark = action.after;
  if (mark !== null) check(mark && text(mark.family) && text(mark.version) && text(mark.swatch) &&
    Number.isSafeInteger(mark.rgba) && mark.rgba >= 0 && mark.rgba <= 0xffffffff &&
    ["declared", "srgb-v1"].includes(mark.method));
}

function matches(mark: Mark, color: Plan["color"]) {
  if ("family" in color) return mark.family === color.family;
  if ("rgba" in color) return color.rgba === mark.rgba;
  return mark.swatch === color.swatch && (color.version === undefined || mark.version === color.version);
}

/** Absence from the locator means denied. A permitted tombstone has an explicit null locator. */
export function query(plan: Plan, journals: readonly Journal[], locate: Access) {
  const start = integer(plan.startMs), end = integer(plan.endMs);
  check(start < end && text(plan.actor) && (!plan.basis || ["occurred", "recorded"].includes(plan.basis)));
  const gaps: (Period & { source: string })[] = [];
  const revisions = new Map<string, string>();
  const selected = new Map<string, Match>();
  const gestures = new Set<string>();
  const uncertain: (Ref & { eventId: string })[] = [];
  let missingBaseline = false;
  let targetMatchCount = 0;
  for (const journal of journals) {
    const { source, throughTx } = journal;
    check(text(source) && !revisions.has(source));
    revisions.set(source, throughTx);
    const low = integer(journal.startMs), high = integer(journal.endMs);
    if (low >= high || low >= end || high <= start) gaps.push({ source, startMs: plan.startMs, endMs: plan.endMs });
    else {
      if (low > start) gaps.push({ source, startMs: plan.startMs, endMs: String(low) });
      if (high < end) gaps.push({ source, startMs: String(high), endMs: plan.endMs });
    }
    const seen = new Map<string, string>();
    const marks = new Map<string, Mark | null>();
    let last = -1n;
    for (const action of journal.actions.toSorted((a, b) => Number(integer(a.tx) - integer(b.tx)))) {
      validateGesture(action);
      const encoded = canonical(action);
      if (seen.has(action.eventId)) {
        if (seen.get(action.eventId) !== encoded) throw new HostError("EventConflict");
        continue;
      }
      seen.set(action.eventId, encoded);
      check(text(action.actor) && integer(action.tx) > last && integer(action.tx) <= integer(throughTx));
      last = integer(action.tx);
      if (action.channel !== "highlight") continue;
      const time = integer(plan.basis === "recorded" ? action.recordedAtMs : action.occurredAtMs);
      const { targets, ...event } = structuredClone(action);
      for (const { id, original } of targets) {
        const ref = { source, id };
        const key = keyOf(ref);
        const previous = marks.get(id);
        marks.set(id, action.after);
        if (!action.after || action.actor !== plan.actor || action.origin !== "manual" ||
            !["apply", "replace"].includes(action.operation) || time < start || time >= end ||
            (previous && canonical(previous) === canonical(action.after))) continue;
        const location = locate(ref);
        if (!location) continue;
        const unknownColor = "family" in plan.color && action.after.family === "unknown";
        if (!unknownColor && !matches(action.after, plan.color)) continue;
        const unknownChange = journal.baselineUnknown && previous === undefined;
        if (unknownChange || unknownColor) {
          if (unknownChange) missingBaseline = true;
          uncertain.push({ ...ref, eventId: action.eventId });
          continue;
        }
        const match = selected.get(key) ?? { ...ref, open: location.open, current: null, state: "", evidence: [] as Evidence[] };
        match.evidence.push({ ...event, original });
        selected.set(key, match);
        gestures.add(canonical([source, action.gestureId]));
        targetMatchCount++;
      }
    }
    for (const [id, lastMark] of marks) {
      const match = selected.get(keyOf({ source, id }));
      if (!match) continue;
      const location = locate(match);
      check(location);
      match.current = location.open === null ? null : structuredClone(location.current === undefined ? lastMark : location.current);
      match.state = location.open === null ? "deleted" : match.current?.family ?? "cleared";
    }
  }
  const results = [...selected.values()];
  return { plan: structuredClone(plan), results, uncertain, gaps, revisions: Object.fromEntries(revisions),
    coverage: gaps.length || missingBaseline ? "partial" : "complete", gestureCount: gestures.size, targetMatchCount,
    distinctTargetCount: results.length };
}
