import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { canonical } from "@mayotray/host";
import { createMarkdown } from "@mayotray/markdown";
import { loadMarkdownWasm } from "@mayotray/markdown/node";

const bytes = 100 * 1024;
const docs = process.argv.slice(2);
const chapter = readFileSync(new URL("../README.md", import.meta.url), "utf8") + "\n";
const corpus = Buffer.from(docs.length ? docs.map(path => readFileSync(path, "utf8")).join("\n\n") :
  chapter.repeat(Math.ceil(bytes / Buffer.byteLength(chapter))));
assert.ok(corpus.length >= bytes, "Pass at least 100 KiB of UTF-8 Markdown");
let end = bytes;
while (corpus[end] >= 128 && corpus[end] < 192) end--;
const source = corpus.subarray(0, end).toString() + " ".repeat(bytes - end);
assert.equal(Buffer.byteLength(source), bytes);
const wasm = loadMarkdownWasm();
const module = new WebAssembly.Module(wasm);
const kit = createMarkdown({ wasm: module });
console.log({ corpus: docs.length ? `${docs.length} input files` : "repeated package guide",
  sourceBytes: bytes, wasmBytes: wasm.byteLength, blocks: kit.parse(source).blocks.length });

function measure(operations, text) {
  const { exports: guest } = new WebAssembly.Instance(module);
  guest.__wasm_call_ctors();
  const { memory, blood_alloc, blood_free, mayotray_run } = guest;
  const initialBytes = memory.buffer.byteLength;
  const frames = operations.map(op => {
    const input = Buffer.from(canonical({ op, source: text, v: 1 }));
    const expected = Buffer.from(canonical({ ok: true, v: 1, value: kit[op](text) }));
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
  console.log({ operations, samples: samples.length, warmP50Ms: samples[15], initialBytes,
    highWaterBytes: memory.buffer.byteLength, outputBytes: frames.reduce((n, f) => n + f.expected.length, 0) });
}

const ops = ["parse", "extract", "renderHtml"];
for (const op of ops) measure([op], source);
measure(ops, source);
