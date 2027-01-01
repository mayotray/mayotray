import { canonical, createRecordHost, HostError, loadEngine, parseCanonical, type CommitPin, type RecordHostOptions, type TxMeta } from "@mayotray/host";
import { paletteModel, type PaletteEdit, type PaletteState } from "./records.js";
import { query, type Gesture, type Mark, type Journal, validateGesture } from "./recall.js";
export * from "./recall.js";
export * from "./lenses.js";
export * from "./relationships.js";
export * from "./periods.js";
export * from "./records.js";

export function createDurablePalette({ wasm, store }: {
  wasm: WebAssembly.Module | BufferSource; store: RecordHostOptions<PaletteState["records"][string], PaletteEdit>;
}) {
  return createRecordHost(store, paletteModel(createPalette({ wasm })));
}

export const paletteWasmUrl = (() => {
  try { return new URL("./wasm/mayotray_palette.wasm", import.meta.url); } catch { return undefined; }
})();
export type Reading = { contrastMilli: number | null; family: string; rgba: number };
export type Swatch = { id: string; version: string; value: string; family?: string };
export type Reference = { role: string } | { swatch: string; version?: string };
type Assignment = { subject: string; scope: string; priority: number; color: Reference };
export type Theme = { roles: Record<string, string>; active: Record<string, string>; swatches: Swatch[] };

export function createPalette({ wasm }: { wasm: WebAssembly.Module | BufferSource }) {
  const engine = loadEngine(wasm, { kit: "mayotray.palette" });
  function inspect(input: { value: string; background: string }) {
    const reply = engine.run({ ...input, v: 1, op: "palette.inspect" });
    if (!reply.ok) throw new HostError(reply.code, reply.details);
    return reply.value as Reading;
  }

  function mark(swatch: Swatch): Mark {
    const { rgba, family } = inspect({ value: swatch.value, background: "#fff" });
    if (!swatch.id || !swatch.version || swatch.family === "") throw new HostError("InvalidSwatch");
    return { swatch: swatch.id, version: swatch.version, rgba, family: swatch.family ?? family,
      method: swatch.family ? "declared" : "srgb-v1" };
  }

  function resolve(theme: Theme, input: {
    subject: string; scopes: string[]; assignments: Assignment[]; local?: Reference; fallback: Reference;
    background?: string; minimumMilli?: number;
  }) {
    const matches = input.assignments.filter(item => item.subject === input.subject && input.scopes.includes(item.scope))
      .sort((a, b) => b.priority - a.priority);
    if (!input.local && matches[0] && matches[0].priority === matches[1]?.priority) {
      throw new HostError("AssignmentConflict");
    }
    const ref = input.local ?? matches[0]?.color ?? input.fallback;
    const id = "role" in ref ? Object.hasOwn(theme.roles, ref.role) && theme.roles[ref.role] : ref.swatch;
    if (!id) throw new HostError("UnknownRole");
    const version = ("version" in ref && ref.version) || (Object.hasOwn(theme.active, id) && theme.active[id]);
    const selected = theme.swatches.filter(s => s.id === id && s.version === version);
    if (selected.length !== 1) throw new HostError("UnknownSwatch");
    const swatch = selected[0]!;
    const contrastMilli = input.background ? inspect({ value: swatch.value, background: input.background }).contrastMilli : null;
    const cue = contrastMilli === null ? "unknown-background" :
      contrastMilli < (input.minimumMilli ?? 4500) ? "low-contrast" : null;
    return { mark: mark(swatch), ref, contrastMilli, cue,
      source: input.local ? "local" : matches[0]?.scope ?? "fallback" };
  }

  // Use the same commit as the application's edit. Actor and transaction come from the verified header.
  function record(gesture: Gesture, txMeta: Partial<TxMeta> = {}) {
    validateGesture(gesture);
    if (txMeta.inputTags?.["palette.v1"] !== undefined) throw new HostError("DuplicateGesture");
    return { ...txMeta, inputTags: { ...txMeta.inputTags, "palette.v1": canonical(gesture) } };
  }
  return { inspect, mark, resolve, record, query, readJournal };
}

type JournalSource = {
  historyBounds(): Promise<{ doc: string; head: { tx: string }; floor: string }>;
  pin?(tx: string): Promise<CommitPin>;
  slice?(fromTx: string, toTx: string): Promise<{ tail: { operation: string }[] }>;
  revisionAt(tx: string): Promise<{
    recordedAtMs: string | null; clockMs?: string | null; txMeta: TxMeta | null; revision: { tx: string };
  }>;
};

async function revertTarget(source: JournalSource, tx: bigint) {
  if (!source.slice) return null;
  try {
    const { tail } = await source.slice(String(tx - 1n), String(tx));
    if (tail.length !== 1) throw new HostError("CorruptHistory");
    const { op, target } = parseCanonical(tail[0]!.operation) as { op: string; target?: { tx: string } };
    if (op !== "transition" || !target) throw new HostError("CorruptHistory");
    return target.tx;
  } catch (error) {
    if (error instanceof HostError && error.code === "BuildUnavailable") return null;
    throw error;
  }
}

/** Read only accessible sources. Use a fresh call for each viewer and export. */
export async function readJournal(source: JournalSource, coverage: { startMs: string; endMs: string },
  through?: CommitPin): Promise<Journal | null> {
  try {
    const pin = through && structuredClone(through);
    const { doc, head, floor } = await source.historyBounds();
    if (pin && (pin.doc !== doc || !source.pin || canonical(await source.pin(pin.tx)) !== canonical(pin))) {
      throw new HostError("PinMismatch");
    }
    const throughTx = pin?.tx ?? head.tx;
    const actions: Journal["actions"] = [];
    const reverts: NonNullable<Journal["reverts"]> = [];
    let baselineUnknown = floor !== "0";
    let start = BigInt(coverage.startMs);
    let dated = false;
    for (let tx = BigInt(floor); tx <= BigInt(throughTx); tx++) {
      const { recordedAtMs, clockMs, txMeta, revision } = await source.revisionAt(String(tx));
      if (tx === 0n && clockMs === null) baselineUnknown = true;
      if (recordedAtMs === null || !txMeta) {
        if (dated) throw new HostError("TimeUnavailable");
        baselineUnknown = true;
        continue;
      }
      if (!dated && BigInt(recordedAtMs) > start) start = BigInt(recordedAtMs);
      // Tied commits before a compacted anchor may be missing.
      if (!dated && tx > 0n && start === BigInt(recordedAtMs)) start++;
      dated = true;
      if (txMeta.cause === "revert" && tx > BigInt(floor)) {
        reverts.push({ tx: revision.tx, targetTx: await revertTarget(source, tx) });
      }
      const raw = txMeta.inputTags?.["palette.v1"];
      if (raw === undefined) continue;
      const gesture = JSON.parse(raw) as Gesture;
      validateGesture(gesture);
      actions.push({ ...gesture, actor: txMeta.actor, tx: revision.tx, recordedAtMs });
    }
    return { source: doc, throughTx, baselineUnknown, startMs: dated ? String(start) : coverage.endMs,
      endMs: coverage.endMs, actions, ...(reverts.length && { reverts }) };
  } catch (error) {
    if (error instanceof HostError && error.code === "Forbidden") return null;
    throw error;
  }
}
