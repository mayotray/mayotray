import { it } from "vitest";
import { runSixKitClose } from "./six-kit-close.js";

it("closes Monday, replays Friday's returned payment forward, and traces all ten investor deliverables", async () => {
  await runSixKitClose();
}, 30_000);
