import { createBrain } from "@mayotray/brain";
import { loadBrainWasm } from "@mayotray/brain/node";
import { readFileSync } from "node:fs";
import { createDurableDoc } from "@mayotray/doc";
import type { Edit, Node, Part, Slot } from "@mayotray/doc";
import { loadDocWasm } from "@mayotray/doc/node";
import { MemoryStorage } from "@mayotray/host";
import { loadLinkWasm } from "@mayotray/link/node";
import { loadLedgerWasm } from "@mayotray/ledger/node";
import { expect, it } from "vitest";
import { runDeckPipeline } from "./deck-pipeline.js";

const wasm = new WebAssembly.Module(loadDocWasm());
const load = (url: URL) => new WebAssembly.Module(readFileSync(url));
const sheet = load(new URL(import.meta.resolve("@mayotray/sheet/wasm/tier0_calc.wasm")));
const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };

it("replays a ten-deck Link publication on real Brain, Sheet, and Ledger guests", async () => {
  const output = await runDeckPipeline({
    doc: wasm, ledger: new WebAssembly.Module(loadLedgerWasm()), link: new WebAssembly.Module(loadLinkWasm()), sheet,
  });
  expect(output).toContain('"code":"ErrorValueBlocked"');
}, 60_000);

it("recovers authored order and UTF-8 slot order; supports historical renders, fork, and revert", async () => {
  const brain = createBrain({ wasm: loadBrainWasm() });
  let storage = new MemoryStorage();
  const open = (doc: string) => createDurableDoc({
    wasm, store: { doc, storage, brain, actor: "test", authorize: () => true, sampleContext: () => ctx },
  });
  const deck = open("original");
  await deck.create({ requestId: "create" });
  const keys = ["𐀀", "\uE000", "a\u2028b", '"', "A"];
  const bindings: Edit[] = keys.map((slotKey, i) => {
    const slot: Slot = { slotKey, sourceDoc: "sheet", sourceRev: { engine: "mayotray.sheet/1", tx: "1", digest: "b".repeat(64) },
      value: { kind: "text", value: String(i) } };
    return { op: "bind", slot };
  });
  const parts: Part[] = keys.map(slotKey => ({ kind: "slot", slot: { expected: "text", slotKey } }));
  const slide = (id: string, blocks: Node["blocks"] = []): Node => ({ kind: "slide", id, title: id, blocks });
  const slides = [slide("z", [{ id: "part", kind: "paragraph", rows: [parts] }]), slide("a")];
  const template = (nodes: Node[]): Edit => ({ op: "setTemplate", root: { kind: "deck", title: "Draft" }, nodes });
  const command = { requestId: "publish", baseTx: "0", edits: [template(slides), ...bindings] };
  const receipt = await deck.apply(command);
  const { state: published } = await deck.snapshot();
  expect(published.doc_slots.map(slot => slot.slotKey)).toEqual(['"', "A", "a\u2028b", "\uE000", "𐀀"]);
  const markdown = await deck.renderMarkdown();
  expect(markdown).toBe("# Draft\n\n## z\n\n01234\n\n---\n\n## a\n");
  await deck.apply({ requestId: "move", baseTx: "1", edits: [template(slides.toReversed())] });
  storage = MemoryStorage.importBytes(storage.exportBytes());
  const cold = open("original");
  expect(await cold.apply(command)).toBe(receipt);
  expect(await cold.renderMarkdown({ at: "1" })).toBe(markdown);
  expect((await cold.snapshot()).state.doc_nodes.map(node => node.id)).toEqual(["a", "z"]);
  expect(await cold.diffRevisions({ before: "1", after: "2" })).toMatchObject({
    slides: ["a", "z"], blocks: [],
  });
  await expect(cold.diffRevisions({ after: "2" } as never)).rejects.toMatchObject({ code: "InvalidRequest" });
  await cold.fork({ requestId: "fork", target: "copy", at: "1" });
  expect((await open("copy").snapshot()).state).toEqual({ ...published, tx: "0" });
  await cold.revertTo({ requestId: "revert", baseTx: "2", tx: "1" });
  expect((await cold.snapshot()).state).toEqual({ ...published, tx: "3" });
  expect(await cold.renderMarkdown()).toBe(markdown);
});
