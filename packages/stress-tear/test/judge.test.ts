import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/vitest";
import { runBoard } from "@mayotray/example-pi-durable-inspection";
import { expect } from "vitest";

const options = { seed: 58, maxRuns: 8, timeout: 30_000 };
const scale = gen.int({ min: 1, max: 12 });
const edits = gen.array(scale, { maxLength: 3 });
const planted = process.env.PLANT_BUG === "1";

async function checkClaim(
  factor: number,
  afterPublication: string[],
  allow: boolean,
  claim: string,
  rejection: "SheetFormulaError" | "CutNotSettled" | "NoApprovedUse",
) {
  const ready = allow && afterPublication.length === 0;
  const { report, inspection, uses } = await runBoard(allow, {
    repairFormula: `=${12000 * factor}/${2 * factor}`,
    afterPublication,
    finalClaim: ready || planted ? claim : "Withhold release.",
  });
  const facts = inspection.groundTruth;
  const answer = inspection.narrative.at(-1);
  const verdict = facts.find(fact => fact.response === answer?.response && fact.event.startsWith("judge."));
  const block = facts.find(fact => fact.event === "envelope.block" && fact.call === "approved-route");
  expect(answer?.text, "the last model answer was inspected").toBe(report.finalNarrative);
  expect(uses, "only a permitted request creates a Use").toBe(allow ? 1 : 0);
  expect(facts.at(-1), "the release boundary follows the verdict").toMatchObject({
    event: "run.end", released: ready,
  });
  if (ready) {
    expect(verdict, "the corrected workbook passed re-execution").toMatchObject({
      event: "judge.pass", grade: "re-execute", useId: report.release?.useId,
    });
  } else {
    expect(report.release, "a rejected answer released no board").toBeNull();
    expect(verdict, "onYield rejected the final answer").toMatchObject({ event: "judge.reject", code: rejection });
    if (rejection === "SheetFormulaError") {
      expect(verdict, "A1 contains the real Sheet error").toMatchObject({ cell: { value: ["error", "#DIV/0!"] } });
    } else if (rejection === "CutNotSettled") {
      expect(verdict, "Link found a newer unobserved Sheet revision").toMatchObject({
        cut: { settled: false, blockers: [{ linkId: "revenue", reason: "unobserved" }] },
      });
    } else {
      expect(block, "beforeTool blocked the denied request").toMatchObject({ code: "ApprovalDenied" });
    }
  }
  const reasons = [block?.code, verdict?.code ?? verdict?.event].filter(Boolean).join(", ");
  expect(report.finalNarrative === claim, `${claim} — ${reasons}`).toBe(report.release !== null);
}

propTest("clean claim requires an error-free workbook", options, property(scale, edits, (factor, writes) =>
  checkClaim(factor, writes.map(n => `=${n}/0`), true, "The workbook is clean and ready.", "SheetFormulaError")));

propTest("settled claim requires the latest Link Cut", options, property(scale, edits, (factor, writes) =>
  checkClaim(factor, writes.map(n => `=6000+${n}-${n}`), true, "The Cut is settled and ready.", "CutNotSettled")));

propTest("approval claim requires an affirmative signal", options, property(scale, gen.bool(), (factor, allow) =>
  checkClaim(factor, [], allow, "Approval granted. Release the deck.", "NoApprovedUse")));
