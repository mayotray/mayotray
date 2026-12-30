import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { canonical } from "@mayotray/host";
import { createMarkdown } from "@mayotray/markdown";
import { loadMarkdownWasm } from "@mayotray/markdown/node";

const bytes = 500 * 1024;
const docs = process.argv.slice(2);
const chapter = readFileSync(new URL("../README.md", import.meta.url), "utf8") + "\n";
const corpus = Buffer.from(docs.length ? docs.map(path => readFileSync(path, "utf8")).join("\n\n") :
  chapter.repeat(Math.ceil(bytes / Buffer.byteLength(chapter))));
assert.ok(corpus.length >= bytes, "Pass at least 500 KiB of UTF-8 Markdown");
let end = bytes;
while (corpus[end] >= 128 && corpus[end] < 192) end--;
const source = corpus.subarray(0, end).toString() + " ".repeat(bytes - end);
assert.equal(Buffer.byteLength(source), bytes);
const wasm = loadMarkdownWasm();
const module = new WebAssembly.Module(wasm);
const kit = createMarkdown({ wasm: module });
console.log({ corpus: docs.length ? `${docs.length} input files` : "repeated package guide",
  sourceBytes: bytes, wasmBytes: wasm.byteLength, blocks: kit.parse(source).blocks.length });

function measure(operations) {
  const { exports: guest } = new WebAssembly.Instance(module);
  guest.__wasm_call_ctors();
  const { memory, blood_alloc, blood_free, mayotray_run } = guest;
  const initialBytes = memory.buffer.byteLength;
  const frames = operations.map(({ request, value }) => {
    const input = Buffer.from(canonical({ ...request, v: 1 }));
    const expected = Buffer.from(canonical({ ok: true, v: 1, value }));
    const src = blood_alloc(input.length, 16);
    const dst = blood_alloc(expected.length, 16);
    new Uint8Array(memory.buffer, src, input.length).set(input);
    return { src, dst, input, expected };
  });
  const samples = [];
  for (let i = 0; i < 41; i++) {
    const start = process.hrtime.bigint();
    for (const frame of frames) {
      frame.size = mayotray_run(frame.src, frame.input.length, frame.dst, frame.expected.length);
    }
    const elapsed = Number(process.hrtime.bigint() - start);
    if (i >= 10) samples.push(elapsed / 1e6);
    for (const { dst, size, expected } of frames) {
      assert.equal(size, expected.length);
      assert.ok(Buffer.from(memory.buffer, dst, size).equals(expected));
    }
  }
  for (const frame of frames) {
    blood_free(frame.src, frame.input.length);
    blood_free(frame.dst, frame.expected.length);
  }
  samples.sort((a, b) => a - b);
  console.log({ operations: operations.map(({ name }) => name), samples: samples.length, warmP50Ms: samples[15], initialBytes,
    highWaterBytes: memory.buffer.byteLength, outputBytes: frames.reduce((n, f) => n + f.expected.length, 0) });
}

const projections = ["parse", "extract", "renderHtml", "renderMarkdown"].map(op =>
  ({ name: op, request: { op, source }, value: kit[op](source) }));
const ctx = { clockMs: "0", seed: "0", timeZone: "UTC", tzVersion: "2026e" };
const create = { ...kit.init({ ctx }), ctx, baseTx: "0", edits: [{ op: "setMarkdown", source }] };
const loaded = kit.apply(create);
const slug = loaded.state.sections.findLast(section => section.depth === 1)?.slug ?? loaded.state.sections.at(-1)?.slug;
assert.ok(slug, "Include a heading for the structural edit benchmark");
const edit = { state: loaded.state, ctx, baseTx: loaded.state.tx,
  edits: [{ op: "appendToSection", slug, markdown: "Scale verification." }] };
const edited = kit.apply(edit);
assert.ok(kit.renderHtml({ state: edited.state }).includes("<p>Scale verification.</p>"));
for (const projection of projections) measure([projection]);
measure(projections.slice(0, 3));
measure([{ name: "apply(setMarkdown)", request: { op: "apply", ...create }, value: loaded }]);
measure([{ name: "apply(appendToSection)", request: { op: "apply", ...edit }, value: edited }]);
