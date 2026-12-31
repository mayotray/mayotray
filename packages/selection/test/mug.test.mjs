import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createBrain } from "@mayotray/brain";
import { loadBrainWasm } from "@mayotray/brain/node";
import { createSqliteStore } from "@mayotray/host/sqlite";
import { PNG } from "pngjs";
import { expect, it } from "vitest";
import { createSelections } from "../src/index.js";
import { createSqliteSelectionLog } from "../src/sqlite.js";

const fixture = name => fileURLToPath(new URL("./mug/" + name, import.meta.url));

// Move the handle to the opposite side and change both the canvas size and the mug's position.
function reposition({ width, height, data }, background = 255) {
  const output = new PNG({ width: width + 96, height: height + 48 });
  output.data.fill(background);
  if (!background) for (let i = 3; i < output.data.length; i += 4) output.data[i] = 255;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const from = 4 * (y * width + x);
      const to = 4 * ((y + 32) * output.width + width - 1 - x + 24);
      data.copy(output.data, to, from, from + 4);
    }
  }
  return output;
}

function readMask(version) {
  expect(version.failure).toBeNull();
  expect(version.result.input).toEqual(version.input);
  expect(version.result.artifact.mediaType).toBe("image/png");
  return PNG.sync.read(Buffer.from(version.result.artifact.base64, "base64"));
}

it("reruns the stored mug finder in a new process and saves the relocated handle pixels", async () => {
  const folder = mkdtempSync(join(tmpdir(), "mug-"));
  const path = join(folder, "selection.db");
  const changed = join(folder, "changed.png");
  const run = (...args) => JSON.parse(execFileSync(process.execPath, [fixture("run.mjs"), path, ...args], {
    cwd: folder, encoding: "utf8",
  }));
  try {
    const initial = run(fixture("photo.png"), fixture("finder.mjs"));
    const photo = PNG.sync.read(readFileSync(fixture("photo.png")));
    writeFileSync(changed, PNG.sync.write(reposition(photo)));
    const refreshed = run(changed);

    // A third Brain reads both persisted versions without a resolver or access to the photo.
    using storage = createSqliteStore({ path });
    const catalog = createSelections({
      actor: "artist", brain: createBrain({ wasm: loadBrainWasm() }), log: createSqliteSelectionLog(storage),
      authorize: () => true, head: async () => { throw new Error("unexpected source read"); }, resolve: () => null,
    });
    const key = { doc: "mug", name: "Handle" };
    const first = await catalog.read(key, initial.tx);
    const next = await catalog.read(key);
    expect(first.revision).toEqual(initial);
    expect(next.revision).toEqual(refreshed);
    expect(next.base).toEqual(first.revision);
    expect(next.definitionTx).toBe(first.definitionTx);
    expect(next.input.digest).not.toBe(first.input.digest);
    expect(next.rule.block.source).toBe(readFileSync(fixture("finder.mjs"), "utf8"));
    expect(next.rule).toEqual(first.rule);

    // Only the test has the original reference mask. Compare every coverage value, including soft edges.
    const expected = PNG.sync.read(readFileSync(fixture("handle.png")));
    const before = readMask(first);
    const after = readMask(next);
    expect(before.data.equals(expected.data)).toBe(true);
    expect([after.width, after.height]).toEqual([896, 816]);
    const moved = reposition(expected, 0);
    // The padding outside the source is unselected.
    expect(after.data.equals(moved.data)).toBe(true);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
