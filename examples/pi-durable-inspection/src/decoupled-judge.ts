import { createHash } from "node:crypto";
import { defineExtension, GenerationTask, hook } from "@earendil-works/pi-durable";
import { canonical } from "@mayotray/host";
import type { InspectionSink } from "./inspection.js";
import { ids } from "./instruments.js";
import type { Instruments } from "./instruments.js";

type Evidence = Awaited<ReturnType<Instruments["evidence"]>>;
type Verified = Pick<Evidence, "slice" | "markdown" | "replay"> & {
  cut: Awaited<ReturnType<Instruments["readCut"]>>;
  publication: Evidence["publication"][number];
};

export function DecoupledJudge(
  store: Pick<Instruments, "inspect" | "evidence" | "readCut">,
  sink: Pick<InspectionSink, "currentResponse" | "fact">,
  accept: (verified: Verified) => void,
) {
  const rubric = { minimumRevenueCents: 5500, periods: 2 };
  let continued = false;
  return defineExtension({
    name: "DecoupledJudge",
    hooks: [hook(GenerationTask, {
      onYield: async () => {
        const response = sink.currentResponse();
        const reject = (code: string, evidence: Record<string, unknown>, feedback: string) => {
          sink.fact("judge.reject", { response, code, ...evidence });
          if (continued) return undefined;
          continued = true;
          return { kind: "continue" as const, continue: feedback };
        };
        const state = await store.inspect();
        if (state.cell?.value[0] === "error") {
          return reject("SheetFormulaError", state, "Fix the formula in A1 before releasing the deck.");
        }
        if (!state.cut.settled || !state.cut.consistent) {
          return reject("CutNotSettled", state, "Settle the board Cut before requesting release.");
        }

        const { live, trial, slice, replay, publication, deck, markdown } = await store.evidence();
        const use = publication[0];
        if (!use || publication.length !== 1) {
          return reject("NoApprovedUse", { pins: live.pins }, "An approved publication record is required.");
        }
        const cut = await store.readCut();
        const source = cut.manifest.members.find(pin => pin.doc === ids.sheet);
        const part = deck.nodes.flatMap(node => node.blocks.flatMap(block => block.rows.flat()))
          .find(part => part.provenance?.slotKey === "metric");
        const slot = part?.provenance;
        const totals = trial.totals.length === 1 ? trial.totals[0] : undefined;
        const cents = totals && totals.currency === "USD" && totals.debits === totals.credits
          ? Number(totals.credits) / rubric.periods : NaN;
        const bits = new DataView(new ArrayBuffer(8));
        bits.setFloat64(0, cents);
        const expected = ["number", bits.getBigUint64(0).toString(16).padStart(16, "0")];
        const outputDigest = createHash("sha256").update(canonical(markdown)).digest("hex");
        if (!Number.isSafeInteger(cents) || cents < rubric.minimumRevenueCents ||
            canonical(replay.cell?.value ?? null) !== canonical(expected) ||
            replay.grade !== "re-execute" ||
            !source || !slot || slot.fallback || slot.sourceDoc !== source.doc ||
            part.text !== `USD ${(cents / 100).toFixed(2)}` ||
            canonical(slot.sourceRev) !== canonical({ tx: source.tx, digest: source.stateDigest, engine: source.engine }) ||
            cut.manifest.members.length !== live.pins.length || !live.pins.every(pin =>
              cut.manifest.members.some(member => canonical(member) === canonical(pin))) ||
            canonical(use.use.inputPins) !== canonical(cut.manifest.members) ||
            use.use.checks.proofDigest !== cut.manifest.proofDigest || use.use.outputDigest !== outputDigest) {
          return reject("EvidenceMismatch", { pins: live.pins }, "Reconcile the workbook, ledger and sealed deck.");
        }
        sink.fact("judge.pass", { response, pin: slice.end, grade: replay.grade, useId: use.id });
        accept({ cut, slice, markdown, replay, publication: use });
        return undefined;
      },
    })],
  });
}

export type VerifiedBoard = Verified;
