import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const cwd = import.meta.dirname;
const node = (...args) => execFileSync(process.execPath, args, { cwd, encoding: "utf8" });
const repeated = fileURLToPath(new URL("run-repeated.mjs", import.meta.url));

it.each([[[]], [["--no-liftoff"]]])("inspects and renders a custom font 64 times without crashing under node %j", flags => {
  const baseline = node("--liftoff-only", repeated);
  expect(JSON.parse(baseline)).toEqual([{
    inspection: { pages: 1, bytes: expect.any(Number) }, pages: 1, sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
  }]);
  expect(node(...flags, repeated)).toBe(baseline);
}, 60_000);

it("compiles every engine function with the optimizing compiler", () => {
  const source = `import { loadPdfWasm } from "@mayotray/pdf/node";
    new WebAssembly.Module(loadPdfWasm());
    process.stdout.write("compiled");`;
  expect(node("--no-liftoff", "--no-wasm-lazy-compilation", "--input-type=module", "--eval", source)).toBe("compiled");
}, 60_000);
