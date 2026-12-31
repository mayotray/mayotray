// Each invocation owns a new SQLite connection, Wasm Brain and JS module cache.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createBrain } from "@mayotray/brain";
import { loadBrainWasm } from "@mayotray/brain/node";
import { createSqliteStore } from "@mayotray/host/sqlite";
import { createSelections } from "@mayotray/selection";
import { createSqliteSelectionLog } from "@mayotray/selection/sqlite";
import { PNG } from "pngjs";

const [path, photo, finder] = process.argv.slice(2);
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const bytes = readFileSync(photo);
const key = { doc: "mug", name: "Handle" };
const input = { engine: "photo/1", tx: finder ? "1" : "2", digest: hash(bytes) };
using storage = createSqliteStore({ path });
let runs = 0;
const selections = createSelections({
  actor: "artist",
  authorize: ({ doc }) => doc === key.doc,
  brain: createBrain({ wasm: loadBrainWasm() }),
  log: createSqliteSelectionLog(storage),
  head: async () => input,
  async resolve({ block }, revision) {
    // Pin the reviewed fixture independently of the database. No general code execution service.
    if (block.runtime !== "mug/1" ||
        hash(block.source) !== "d5ef48d9fee777c27318d73b2cc8bf7a7629aa2c1056dba0c5114bcb349e6516") return null;
    assert.deepEqual(revision, input);
    const module = await import("data:text/javascript;base64," + Buffer.from(block.source).toString("base64"));
    const { width, height, data } = PNG.sync.read(bytes);
    runs++;
    const { handle } = module.segment(width, height, data);
    const png = PNG.sync.write({ width, height, data: Buffer.from(handle) }, { colorType: 0, inputColorType: 0 });
    return { membership: [true], artifact: { mediaType: "image/png", base64: png.toString("base64") } };
  },
});

const version = finder
  ? await selections.define({ ...key, inputs: ["image"],
      block: { runtime: "mug/1", source: readFileSync(finder, "utf8") } }, null)
  : await selections.refresh(key);
assert.equal(version.failure, null);
assert.equal(runs, 1);
assert.deepEqual(version.result.input, input);
console.log(JSON.stringify(version.revision));
