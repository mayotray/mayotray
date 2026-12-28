import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import wabt from "wabt";
import {
  buildDigest, canonical, compileBuild, EngineError, loadEngine, parseCanonical, registerPrebuiltModule, run,
  type Entrypoint,
} from "@mayotray/host";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const info = encoder.encode('{"v":1,"op":"info"}');
const refusal = (code: string) => ({ v: 1, ok: false, code, details: {} });
const ctx = { clockMs: "0", seed: "0", timeZone: "UTC", tzVersion: "2026e" };
const initialized = (context: typeof ctx) => ({
  v: 1, ok: true,
  value: { state: {
    schema: 1, engine: "mayotray.sheet/1", tx: "0", calcTx: "0", ctx: context, locale: "en", dateSystem: "1900",
    sheets: [{ sheetId: 1, name: "Sheet1" }], names: [], cells: [], spills: [],
  } },
});

function invalidUtf8(text: string) {
  const bytes = encoder.encode(text);
  bytes[bytes.indexOf(0x21)] = 0xff;
  return bytes;
}

describe("canonical JSON", () => {
  it("orders ASCII keys lexically, preserves array order and Unicode, and minimally escapes strings", () => {
    const value = { z: ["é", "e\u0301", "😀", -1, null], 2: true, 10: "\b\f\n\r\t\"\\/\u000b\u001f" };
    const text = '{"10":"\\b\\f\\n\\r\\t\\"\\\\/\\u000b\\u001f","2":true,"z":["é","é","😀",-1,null]}';
    expect(canonical(value)).toBe(text);
    expect(parseCanonical(text)).toEqual(value);
  });

  it("rejects unsupported values rather than coercing, omitting or invoking them", () => {
    const cycle: unknown[] = [];
    cycle.push(cycle);
    for (const value of [
      undefined, 1n, NaN, Infinity, -0, 0.1, 2 ** 53, "\ud800", "\udc00", { é: 1 },
      { a: undefined }, { [Symbol()]: 1 }, { toJSON: () => 1 }, new Date(), new Array(1), cycle,
    ]) expect(() => canonical(value)).toThrow();
  });

  it("rejects lossy parses and alternative spellings, including escaped duplicate keys", () => {
    for (const text of [
      '{"a":1,"a":2}', '{"a":1,"\\u0061":2}', '{"z":0,"a":1}', '{"a": 1}', '"\\u0061"',
      '"\\udfff"', '"\ud800"', "1.0", "1e0", "1.00000000000000001", "-0", "9007199254740993",
      "\ufeff{}", "{}\n", "{}\0", "{}{}",
    ]) expect(() => parseCanonical(text)).toThrow();
  });

  it("counts both object and array containers, allowing exactly 32", () => {
    const text = '{"a":['.repeat(16) + "0" + "]}".repeat(16);
    expect(canonical(parseCanonical(text))).toBe(text);
    expect(() => parseCanonical(`[${text}]`)).toThrow();
  });
});

describe.each([
  { tier: "tier0_calc", file: new URL(import.meta.resolve("@mayotray/sheet/wasm/tier0_calc.wasm")) },
  { tier: "tier1_table", file: new URL(import.meta.resolve("@mayotray/sheet/wasm/tier1_table.wasm")) },
])("$tier ABI", ({ tier, file }) => {
  let module: WebAssembly.Module;
  beforeAll(() => {
    module = new WebAssembly.Module(readFileSync(file));
  });

  function request(frame: string | Uint8Array) {
    const bytes = typeof frame === "string" ? encoder.encode(frame) : frame;
    return parseCanonical(decoder.decode(run(module, bytes)));
  }

  it("loads the shipped bytes with no imports or extra exports and returns canonical tier metadata", () => {
    expect(WebAssembly.Module.imports(module)).toEqual([]);
    const exports = WebAssembly.Module.exports(module).map(entry => entry.name);
    expect(exports.filter(name => !["__wasm_call_ctors", "__blood_last_trap_ptr"].includes(name)).sort())
      .toEqual(["blood_alloc", "blood_free", "mayotray_sheet_run", "memory"]);
    expect(request(info)).toEqual({
      v: 1, ok: true, value: { abi: 1, schema: 1, engine: "mayotray.sheet/1", tier, tzVersion: "2026e" },
    });
  });

  it("probes legacy Sheet info without changing the byte API", () => {
    const engine = loadEngine(module);
    expect(engine.info).toEqual({ abi: 1, schema: 1, engine: "mayotray.sheet/1", tier, tzVersion: "2026e" });
    expect(engine.run({ op: "info", v: 1 })).toEqual(request(info));
  });

  it("leaves a one-byte-short output untouched and fills the exact fit on retry", () => {
    const expected = run(module, info);
    const guest = new WebAssembly.Instance(module).exports as {
      memory: WebAssembly.Memory;
      __wasm_call_ctors?(): void;
      blood_alloc(size: number, alignment: number): number;
      blood_free(ptr: number, size: number): void;
      mayotray_sheet_run(ptr: number, length: number, out: number, capacity: number): number;
    };
    guest.__wasm_call_ctors?.();
    const input = guest.blood_alloc(info.length, 16) >>> 0;
    const output = guest.blood_alloc(expected.length, 16) >>> 0;
    expect(input).not.toBe(0);
    expect(output).not.toBe(0);
    const view = () => new Uint8Array(guest.memory.buffer, output, expected.length);
    const invoke = (capacity: number) => guest.mayotray_sheet_run(input, info.length, output, capacity) >>> 0;
    new Uint8Array(guest.memory.buffer, input, info.length).set(info);
    const sentinel = view().fill(0xa5).slice();
    expect(invoke(expected.length - 1)).toBe(expected.length);
    expect(view()).toEqual(sentinel);
    expect(invoke(expected.length)).toBe(expected.length);
    expect(view()).toEqual(expected);
    guest.blood_free(output, expected.length);
    guest.blood_free(input, info.length);
  });

  it("accepts the 8 MiB request boundary and reuses the guest for a small request", () => {
    const expected = run(module, info);
    const large = new Uint8Array(8 * 1024 * 1024 + 1).fill(0x20);
    large.set(info.subarray(0, -1));
    large[large.length - 2] = 0x7d;
    expect(run(module, large.subarray(0, -1))).toEqual(expected);
    large[large.length - 2] = 0x20;
    large[large.length - 1] = 0x7d;
    expect(request(large)).toEqual(refusal("LimitExceeded"));
    expect(run(module, info)).toEqual(expected);
  });

  it("refuses malformed frames without trapping or contaminating later calls", () => {
    const expected = run(module, info);
    const valid = decoder.decode(info);
    const named = canonical({ v: 1, op: "init", ctx, names: [{ name: "!", formula: "=1" }] });
    const invalid = [
      "", "null", "[]", "{", '{"v":1,}', `\ufeff${valid}`, `${valid}\0`, `${valid}\n`, `${valid}{}`,
      invalidUtf8(named), Uint8Array.of(0xc0, 0x80), Uint8Array.of(0xed, 0xa0, 0x80), Uint8Array.of(...info, 0xff),
      named.replace("!", "\\ud800"), named.replace("!", "\\udc00"), '{"v":1.0,"op":"info"}',
      '{"v":1,"op":"unknown"}', '{"v":1,"op":"info","extra":0}', '{"v":1,"v":1,"op":"info"}',
      '{"v":1,"op":"info","\\u006fp":"info"}', '{"v":1,"\\u0076":1,"op":"info"}',
      `{"v":1,"op":"init","ctx":${canonical(ctx)},"names":${"[".repeat(33)}${"]".repeat(33)}}`,
      `{"v":1,"op":"init","names":[],"ctx":{"\\u0073eed":"1",${canonical(ctx).slice(1)}}`,
      canonical({ v: 1, op: "init", names: [], ctx: { ...ctx, unknown: 1 } }),
    ];
    for (const frame of invalid) expect(request(frame), String(frame)).toEqual(refusal("InvalidRequest"));
    expect(request(named.replace("!", "\\ud83d\\ude00"))).toEqual(refusal("InvalidRequest"));
    expect(request(named.replace("!", "\\ud801\\udc00"))).toEqual({
      v: 1, ok: true, value: { state: { ...initialized(ctx).value.state, names: [{ name: "𐐀", formula: "=1" }] } },
    });
    expect(request('{"v":2,"op":"info"}')).toEqual(refusal("UnsupportedVersion"));
    expect(run(module, info)).toEqual(expected);
    expect(run(new WebAssembly.Module(readFileSync(file)), info)).toEqual(expected);
  });

  it("routes valid domain and brain calls without fabricating a successful transition", () => {
    expect(request(canonical({ v: 1, op: "init", names: [], ctx }))).toEqual(initialized(ctx));
    expect(request(canonical({ v: 1, op: "brain.window", after: "0", through: "1" })))
      .toEqual({ v: 1, ok: true, value: { after: "0", through: "1", count: 1 } });
  });

  it("checks canonical u64 tx strings before numeric conversion", () => {
    function verify(tx: string) {
      const revision = { tx, digest: "0".repeat(64), engine: "mayotray.sheet/1" };
      return canonical({ v: 1, op: "brain.verify", start: revision, links: [], end: revision });
    }
    for (const tx of ["0", "9007199254740993", "18446744073709551615"]) {
      expect(request(verify(tx))).toEqual({ v: 1, ok: true, value: { tx } });
    }
    for (const tx of ["-1", "-0", "01", "+1", "1e1", "18446744073709551616"]) {
      expect(request(verify(tx)), tx).toEqual(refusal("InvalidRequest"));
    }
    expect(request(verify("x").replaceAll('"x"', "9007199254740993"))).toEqual(refusal("InvalidRequest"));
  });

  it("checks clockMs and seed as bounded decimal strings, including i64 limits", () => {
    const init = (context: typeof ctx) => canonical({ v: 1, op: "init", names: [], ctx: context });
    for (const number of ["9007199254740993", "9223372036854775807"]) {
      const context = { ...ctx, clockMs: number, seed: number };
      expect(request(init(context))).toEqual(initialized(context));
    }
    const minimum = { ...ctx, clockMs: "-9223372036854775808" };
    expect(request(init(minimum))).toEqual(initialized(minimum));
    for (const key of ["clockMs", "seed"]) {
      for (const invalid of ["-0", "01", "+1", "1.0", "9223372036854775808", "-9223372036854775809"]) {
        expect(request(init({ ...ctx, [key]: invalid })), `${key}=${invalid}`).toEqual(refusal("InvalidContext"));
      }
      const unquoted = init({ ...ctx, [key]: "x" }).replace('"x"', "9007199254740993");
      expect(request(unquoted)).toEqual(refusal("InvalidContext"));
    }
    for (const change of [{ seed: "-1" }, { timeZone: "GMT" }, { tzVersion: "2025a" }]) {
      expect(request(init({ ...ctx, ...change }))).toEqual(refusal("InvalidContext"));
    }
  });
});

const wat = await wabt();

function wasmBytes(source: string) {
  const parsed = wat.parseWat("abi.wat", source, { memory64: true, threads: true });
  try {
    return new Uint8Array(parsed.toBinary({}).buffer);
  } finally {
    parsed.destroy();
  }
}

function compile(source: string) {
  return new WebAssembly.Module(wasmBytes(source));
}

const abiExports = `
  (func (export "blood_alloc") (param i32 i32) (result i32) unreachable)
  (func (export "blood_free") (param i32 i32))
  (func (export "mayotray_sheet_run") (param i32 i32 i32 i32) (result i32) unreachable)
  (func (export "__wasm_call_ctors") unreachable)
  (func (export "__blood_last_trap_ptr") (result i32) unreachable)`;

type Fixture = {
  entrypoint?: Entrypoint;
  extra?: string;
  alloc?: string;
  body?: string;
  free?: string;
  reply?: Uint8Array;
};

const ok = encoder.encode('{"ok":true,"v":1,"value":{}}');

function fixture({ entrypoint = "mayotray_sheet_run", extra = "", alloc = "", body = "", free = "", reply = ok }: Fixture) {
  const payload = Array.from(reply, byte => `\\${byte.toString(16).padStart(2, "0")}`).join("");
  return compile(`(module
    (memory (export "memory") ${Math.max(4, Math.ceil((1024 + reply.length) / 65536))})
    (global $calls (mut i32) (i32.const 0))
    (data (i32.const 1024) "${payload}")
    ${extra}
    (func (export "blood_alloc") (param $size i32) (param $align i32) (result i32)
      (if (i32.ne (local.get $align) (i32.const 16)) (then unreachable))
      ${alloc}
      (select (i32.const 131072) (i32.const 16) (i32.ge_u (local.get $size) (i32.const 65536))))
    (func (export "blood_free") (param $ptr i32) (param $size i32) ${free})
    (func (export "${entrypoint}") (param $in i32) (param $len i32) (param $out i32) (param $cap i32) (result i32)
      (global.set $calls (i32.add (global.get $calls) (i32.const 1)))
      ${body}
      (if (i32.ge_u (local.get $cap) (i32.const ${reply.length}))
        (then (memory.copy (local.get $out) (i32.const 1024) (i32.const ${reply.length}))))
      (i32.const ${reply.length})))`);
}

function expectError(module: WebAssembly.Module, code: EngineError["code"]) {
  expect(() => run(module, info)).toThrowError(expect.objectContaining({ name: "EngineError", code }));
}

describe("host ABI fault controls", () => {
  it("rejects imports, missing or extra exports, wrong export kinds and bad arity", () => {
    for (const module of [
      compile('(module (import "host" "time" (func)))'),
      compile("(module)"),
      fixture({ extra: '(func (export "hidden"))' }),
      fixture({ extra: '(global (export "__wasm_call_ctors") i32 (i32.const 0))' }),
      fixture({ extra: '(func (export "__wasm_call_ctors") (param i32))' }),
    ]) expectError(module, "EngineProtocol");
  });

  it("loads only the selected entrypoint even on a cached instance", () => {
    const module = fixture({ entrypoint: "mayotray_link_run" });
    const options = { entrypoint: "mayotray_link_run" } as const;
    expectError(module, "EngineProtocol");
    expect(run(module, info, options)).toEqual(ok);
    expectError(module, "EngineProtocol");
    expect(run(module, info, options)).toEqual(ok);
    expect(() => run(
      fixture({ extra: '(func (export "mayotray_link_run") (param i32 i32 i32 i32) (result i32) unreachable)' }),
      info, options,
    )).toThrowError(expect.objectContaining({ code: "EngineProtocol" }));
  });

  it("validates discovery metadata and refuses ambiguous generic exports", () => {
    const metadata = {
      abi: 1, kit: "custom-kit", schema: 3, capabilities: ["init", "custom.query"],
      hooks: [{ op: "afterRevision", phase: "revision-stamped" }],
    };
    const generic = (value: unknown, extra?: string) => fixture({
      entrypoint: "mayotray_run", reply: encoder.encode(canonical({ ok: true, v: 1, value })), ...(extra ? { extra } : {}),
    });
    const engine = loadEngine(generic(metadata));
    expect(engine.info).toEqual(metadata);
    expect(Object.isFrozen(engine.info)).toBe(true);
    if ("hooks" in engine.info) expect(Object.isFrozen(engine.info.hooks[0])).toBe(true);
    for (const value of [
      {}, { ...metadata, kit: "kit\n" }, { ...metadata, abi: 2 }, { ...metadata, schema: 0 },
      { ...metadata, capabilities: ["init", "init"] }, { ...metadata, hooks: [{ op: "foo" }] },
      { ...metadata, hooks: [...metadata.hooks, ...metadata.hooks] }, { ...metadata, extra: true },
    ]) expect(() => loadEngine(generic(value))).toThrowError(expect.objectContaining({ code: "EngineProtocol" }));
    expect(() => loadEngine(generic(metadata, '(func (export "mayotray_sheet_run") (param i32 i32 i32 i32) (result i32) unreachable)')))
      .toThrowError(expect.objectContaining({ code: "EngineProtocol" }));
  });

  it.each(["i64 1", "1 1 shared"])("rejects non-private or non-wasm32 memory (%s)", type => {
    expectError(compile(`(module (memory (export "memory") ${type}) ${abiExports})`), "EngineProtocol");
  });

  it("refuses Memory64 build bytes and prebuilt modules before calling guest exports", async () => {
    const bytes = wasmBytes(`(module (memory (export "memory") i64 1 1) ${abiExports})`);
    const module = new WebAssembly.Module(bytes);
    expect(() => compileBuild(bytes)).toThrowError(expect.objectContaining({ code: "EngineProtocol" }));
    await expect(registerPrebuiltModule(module, { digest: "a".repeat(64) })).rejects.toMatchObject({ code: "EngineProtocol" });
    await expect(buildDigest(module)).rejects.toMatchObject({ code: "BuildUnavailable" });
    expectError(module, "EngineProtocol");
  });

  it("registers only the six-export ABI and never changes an existing build digest", async () => {
    const source = wasmBytes(`(module (memory (export "memory") 1) ${abiExports})`);
    const module = new WebAssembly.Module(source);
    const digest = "d".repeat(64);
    for (const invalid of ["", `${digest}\n`, `sha256:${digest}`, digest.toUpperCase(), "x".repeat(64)]) {
      await expect(registerPrebuiltModule(module, { digest: invalid })).rejects.toMatchObject({ code: "InvalidBuildDigest" });
    }
    for (const invalid of [
      fixture({}),
      compile(`(module (import "host" "time" (func)) (memory (export "memory") 1) ${abiExports})`),
      compile(`(module (memory (export "memory") 1) ${abiExports} (func (export "other")))`),
    ]) {
      await expect(registerPrebuiltModule(invalid, { digest })).rejects.toMatchObject({ code: "EngineProtocol" });
    }
    await expect(registerPrebuiltModule(module, { digest })).resolves.toBe(module);
    await expect(registerPrebuiltModule(module, { digest })).resolves.toBe(module);
    await expect(registerPrebuiltModule(module, { digest: "a".repeat(64) })).rejects.toMatchObject({ code: "BuildMismatch" });
    await expect(buildDigest(module)).resolves.toBe(digest);

    const measured = compileBuild(source);
    await expect(registerPrebuiltModule(measured, { digest })).rejects.toMatchObject({ code: "BuildMismatch" });
    await expect(registerPrebuiltModule(measured, { digest: await buildDigest(measured) })).resolves.toBe(measured);
  });

  it("calls constructors once, tolerates growth in every export and clears both allocations on reuse", () => {
    const grow = "(drop (memory.grow (i32.const 1)))";
    const initialOutputCapacity = 70_000;
    const module = fixture({
      extra: `
        (global $ready (mut i32) (i32.const 0))
        (global $frees (mut i32) (i32.const 0))
        (func (export "__blood_last_trap_ptr") (result i32) unreachable)
        (func (export "__wasm_call_ctors")
          (if (global.get $ready) (then unreachable))
          (global.set $ready (i32.const 1)) ${grow})`,
      alloc: `
        (if (i32.eqz (global.get $ready)) (then unreachable))
        ${grow}`,
      body: `
        (if (i32.ne (i32.load8_u (local.get $in)) (global.get $calls)) (then unreachable))
        (if (i32.ne (i32.add (global.get $frees) (i32.const 2))
                    (i32.mul (global.get $calls) (i32.const 2))) (then unreachable))
        ${grow}`,
      free: `
        (if (i32.load8_u (local.get $ptr)) (then unreachable))
        (if (i32.ne (local.get $size)
            (select (i32.const 1) (i32.const ${initialOutputCapacity}) (i32.eq (local.get $ptr) (i32.const 16)))) (then unreachable))
        (global.set $frees (i32.add (global.get $frees) (i32.const 1))) ${grow}`,
    });
    const first = run(module, Uint8Array.of(1), { initialOutputCapacity });
    expect(run(module, Uint8Array.of(0, 2, 0).subarray(1, 2), { initialOutputCapacity })).toEqual(ok);
    expect(first).toEqual(ok);
  });

  it.each([65538, 65539])("uses exact capacity and identical input for a %i-byte reply", length => {
    const initialOutputCapacity = 65538;
    const capacityOffset = initialOutputCapacity - 1;
    const encode = (text: string) => encoder.encode(canonical({ v: 1, ok: true, value: { text } }));
    const reply = encode("x".repeat(length - encode("").length));
    const module = fixture({
      reply,
      body: `
        (if (i32.ne (i32.load8_u (local.get $in)) (i32.const 123)) (then unreachable))
        (if (i32.ne (local.get $cap) (i32.add (i32.const ${capacityOffset}) (global.get $calls))) (then unreachable))
        (i32.store8 (local.get $in) (i32.const 0))
        (drop (memory.grow (i32.const 1)))`,
      free: `
        (if (i32.eq (local.get $ptr) (i32.const 16))
          (then (if (i32.ne (global.get $calls) (i32.const ${length - capacityOffset})) (then unreachable)))
          (else (if (i32.ne (local.get $size) (i32.add (i32.const ${capacityOffset}) (global.get $calls))) (then unreachable))))`,
    });
    expect(decoder.decode(run(module, info, { initialOutputCapacity }))).toBe(decoder.decode(reply));
  });

  it.each([
    { input: 32, capacity: 65536, length: ok.length },
    { input: 120 * 1024, capacity: 360 * 1024, length: 263_000 },
    { input: 8 * 1024 * 1024, capacity: 8 * 1024 * 1024, length: ok.length },
  ])("fits a $length-byte reply on the first call with $input input bytes", ({ input, capacity, length }) => {
    const encode = (value: string) => encoder.encode(canonical({ v: 1, ok: true, value }));
    const reply = encode("x".repeat(length - encode("").length));
    expect(reply.length).toBe(length);
    const module = fixture({
      reply,
      extra: `
        (global $allocs (mut i32) (i32.const 0))
        (func (export "__wasm_call_ctors")
          (drop (memory.grow (i32.const ${Math.ceil((524288 + input + capacity) / 65536) - 4}))))`,
      alloc: `
        (global.set $allocs (i32.add (global.get $allocs) (i32.const 1)))
        (return (select (i32.const 524288) (i32.const ${524288 + input})
                        (i32.eq (global.get $allocs) (i32.const 1))))`,
      body: `
        (if (i32.ne (global.get $calls) (i32.const 1)) (then unreachable))
        (if (i32.ne (local.get $cap) (i32.const ${capacity})) (then unreachable))`,
    });
    expect(decoder.decode(run(module, new Uint8Array(input)))).toBe(decoder.decode(reply));
  });

  it("rejects an invalid explicit capacity without invoking the guest", () => {
    const module = fixture({ alloc: "unreachable" });
    for (const initialOutputCapacity of [0, -1, 1.5, 8 * 1024 * 1024 + 1, NaN]) {
      expect(() => run(module, info, { initialOutputCapacity }))
        .toThrowError(expect.objectContaining({ code: "EngineProtocol" }));
    }
  });

  it("refuses an oversized request without passing it to guest allocation", () => {
    const module = fixture({ alloc: "unreachable" });
    const result = run(module, new Uint8Array(8 * 1024 * 1024 + 1));
    expect(parseCanonical(decoder.decode(result))).toEqual(refusal("LimitExceeded"));
  });

  it("rejects bad pointers, overlap, overrun, null allocations and invalid lengths before cleanup", () => {
    const free = "unreachable";
    expectError(fixture({ alloc: "(return (i32.const 0))", free }), "ResourceExhausted");
    expectError(fixture({
      alloc: "(if (i32.eq (local.get $size) (i32.const 65536)) (then (return (i32.const 0))))", free,
    }), "ResourceExhausted");
    for (const ptr of [-16, 17, 16, 262128]) {
      expectError(fixture({ alloc: `(return (i32.const ${ptr}))`, free }), "EngineProtocol");
    }
    for (const n of [0, -1, 8388609]) {
      expectError(fixture({ body: `(return (i32.const ${n}))`, free }), "EngineProtocol");
    }
    expectError(fixture({
      body: "(i32.store8 (local.get $out) (i32.const 42)) (return (i32.const 65537))", free,
    }), "EngineProtocol");
  });

  it.each([0, 65536, 65538])("rejects an unstable second length %i without another resize", n => {
    expectError(fixture({
      body: `
        (if (i32.gt_u (global.get $calls) (i32.const 2)) (then unreachable))
        (if (i32.eq (global.get $calls) (i32.const 1)) (then (return (i32.const 65537))))
        (return (i32.const ${n}))`,
      free: "(if (i32.gt_u (global.get $calls) (i32.const 1)) (then unreachable))",
    }), "EngineProtocol");
  });

  it("requires fatal UTF-8, exact canonical encoding and a closed response envelope", () => {
    const text = decoder.decode(ok);
    const invalid = [
      invalidUtf8('{"ok":true,"v":1,"value":{"x":"!"}}'), `\ufeff${text}`, `${text}\n`, `${text}\0`,
      `${text}{}`, "{", "[]", "{}",
      '{"v":1,"ok":true,"value":{}}', '{"ok":true,"v":2,"value":{}}', '{"ok":true,"v":1}',
      '{"ok":true,"v":1,"value":{},"x":0}', '{"ok":true,"ok":true,"v":1,"value":{}}',
      '{"ok":true,"v":1,"value":{"x":1,"\\u0078":1}}', '{"ok":true,"v":1,"value":"\\ud800"}',
      '{"ok":true,"v":1,"value":1.0}', '{"code":"","details":{},"ok":false,"v":1}',
      '{"code":"InvalidRequest","details":[],"ok":false,"v":1}',
    ];
    for (const frame of invalid) {
      const reply = typeof frame === "string" ? encoder.encode(frame) : frame;
      expectError(fixture({ reply, free: "unreachable" }), "EngineProtocol");
    }
  });

  it("discards a poisoned instance after any failure instead of cleaning up or replaying the call", () => {
    const afterFirst = (body: string) => `(if (i32.ge_u (global.get $calls) (i32.const 2)) (then ${body}))`;
    const cases: [Fixture, EngineError["code"]][] = [
      [{ body: afterFirst("unreachable") }, "EngineTrap"],
      [{ free: afterFirst("unreachable") }, "EngineTrap"],
      [{ body: afterFirst("(i32.store8 (i32.const 1024) (i32.const 0))"), free: afterFirst("unreachable") }, "EngineProtocol"],
      [{ alloc: "(if (global.get $calls) (then (return (i32.const 0))))" }, "ResourceExhausted"],
    ];
    for (const [options, code] of cases) {
      const module = fixture(options);
      expect(run(module, info)).toEqual(ok);
      expectError(module, code);
      expect(run(module, info)).toEqual(ok);
    }
  });
});
