import { expect, it } from "vitest";
import { runScenario } from "../src/run.js";

it("reproduces the imported plan, trace and pinned Brain history across three offline hosts", async () => {
  const { report, proof } = await runScenario();
  const timer = "order-42/pause/1/delay";
  const activity = "order-42/notify/1/action";
  expect(report.preview.plan.map(command => command.commandId)).toEqual([timer, activity]);
  expect(report.cloudflare.steps).toEqual([activity]);
  expect(report.temporal.history.map(entry => entry.command.idempotencyKey)).toEqual([timer, activity]);
  expect(report.piDurable.receipts).toEqual([timer, activity]);
  expect(report.piDurable.refused).toEqual({ kind: "errorCode", value: "#DIV/0!" });
  expect(report.replay).toEqual({ grade: "re-execute", pin: proof.slice.end });
  expect(proof.slice.tail).toHaveLength(4);
}, 30_000);
