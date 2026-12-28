import { it } from "vitest";
import { runPressure } from "./pressure.js";

it("propagates a real five-kit billing pipeline through receipt loss, reversal, formula faults, and historical impact tracing", async () => {
  await runPressure();
}, 30_000);
