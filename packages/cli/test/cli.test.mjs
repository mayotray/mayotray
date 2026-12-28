import { fileURLToPath } from "node:url";
import { it } from "vitest";
import { capture, groups } from "./captures.mjs";

const bin = fileURLToPath(new URL("../dist/main.js", import.meta.url));
it.each(groups)("captures exact %s output and exit status", async group => {
  await capture(group, bin);
}, 30_000);
