import { expect, it } from "vitest";
import { runScenario } from "../src/run.js";

it("settles matched outbox events into an exact posting, receipt DAG and reviewed reversal", async () => {
  const { report, proof, cassette } = await runScenario();
  expect(cassette).toHaveLength(3);
  expect(report.transport).toMatchObject({ requests: 3, restored: 3 });
  expect(report.replay).toEqual({ grade: "re-execute", pin: proof.end });
  expect(proof.slice.tail).toHaveLength(3);
  expect(report.fork.refused).toEqual({ error: { kind: "errorCode", value: "#DIV/0!" }, status: 422 });
  expect(report.fork.alternatePayment?.payload).toContainEqual({ key: "amount", value: { kind: "i64Decimal", value: "1250" } });
  expect(report.publication.use.checks.cut).toEqual({ consistent: true, settled: true, blockers: [] });
  const { balances, entries, run, review, cursors } = report.publication.output;
  expect(balances).toEqual(["9007199254740993", "0"]);
  expect(entries).toMatchObject([{ id: "evt_1" }, { id: "evt_2", reverses: "evt_1" }]);
  expect(run).toMatchObject({ id: "evt_1", status: "completed" });
  expect(run.receipt).toEqual(report.payments[1]?.event?.payload);
  expect(review).toEqual({ id: "evt_2", before: "pending", after: "approved", state: "reconciled" });
  expect(cursors.map(cursor => cursor.lastApplied?.sourceRev.tx)).toEqual(["2", "2", "3", "3"]);
}, 30_000);
