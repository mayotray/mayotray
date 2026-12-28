import { expect, test } from "vitest";
import { runScenario } from "../src/run.js";

test("books the job, replays the operating model and rejects the cheaper conflicting plan", async () => {
  const { report, artifacts } = await runScenario();

  expect(report.before.finances.grossMarginCents).toBe(-35_000);
  expect(report.live.finances.grossMarginCents).toBe(35_000);
  expect(report.alternatives.map(plan => [plan.staffingFeasible, plan.finances.grossMarginCents]))
    .toEqual([[true, 93_000], [false, 117_000]]);
  expect(report.verification).toMatchObject({
    calendar: { grade: "re-execute" },
    workbook: { grade: "re-execute" },
    unchangedAfterScenarios: true,
    workbookFormulaErrors: 0,
  });
  expect(artifacts["schedule.ics"]).toContain("BEGIN:VEVENT\r\n");
  expect(JSON.parse(artifacts["workbook.json"]).tx).toBe(report.verification.workbook.end.tx);
  expect([...artifacts["workbook.xlsx"].subarray(0, 4)]).toEqual([0x50, 0x4b, 3, 4]);
  expect(report.verification.xlsxRoundTrip).toBe(true);
});
