import { expect, test } from "vitest";
import { runScenario } from "../src/run.js";

test("one sheet updates two decks and a doc, then recovers from #DIV/0!", async () => {
  const { live, divided, recovered } = await runScenario();
  expect(live.q1).toEqual(live.revenue);
  expect(live.board).toEqual(live.revenue);
  expect(live.memo).toEqual({ kind: "text", value: "USD 1200.00" });
  expect(live.unit).toEqual({ kind: "text", value: "120.00" });
  expect(live.pptx).toBeGreaterThan(0);
  expect(divided.check).toEqual({ kind: "errorCode", value: "#DIV/0!" });
  expect(divided.blocked).toBe("ErrorValueBlocked");
  expect(divided.failed).toContain("ErrorValueBlocked");
  expect(divided.health).toBe("failed");
  expect(divided.publishable).toBe(false);
  expect(divided.boardReady).toBe(false);
  expect(divided.raised).toContain("#DIV/0!");
  expect(recovered.settled).toBe(true);
  expect(recovered.publishable).toBe(true);
  expect(recovered.boardReady).toBe(true);
  expect(recovered.memo).toEqual({ kind: "text", value: "120.00" });
  expect(recovered.pptx).toBeGreaterThan(0);
}, 30_000);
