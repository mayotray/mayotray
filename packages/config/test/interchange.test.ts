import { describe, expect, it } from "vitest";
import { ConfigError, createConfig } from "@mayotray/config";
import type { Assignment, Key } from "@mayotray/config";
import { exportDotenv, importDotenv } from "@mayotray/config/dotenv";
import { loadConfigWasm } from "@mayotray/config/node";
import { ConfigInterchangeError, TomlFloat, exportToml, importToml } from "@mayotray/config/toml";
import type { InterchangeErrorCode, TomlTable } from "@mayotray/config/toml";
import { ctx, runInterchange } from "./publication.js";

function refuses(run: () => unknown, code: InterchangeErrorCode, format: "toml" | "dotenv" = "toml") {
  expect(run).toThrow(ConfigInterchangeError);
  expect(run).toThrow(expect.objectContaining({ code, format }));
}

describe("TOML interchange", () => {
  it("parses v1.0 strings, line continuations, quoted keys, comments and exact mixed arrays", () => {
    const doc = [
      'title = "the # is text \\u2603 \\U0001f600 \\t \\b \\f \\r"',
      "'a.b' = 'C:\\public\\file'",
      'empty = { "" = {} }',
      'doc = """',
      'one\\ \t',
      '',
      '   two',
      'three""""" # final two quotes are data',
      "other = '''",
      "one\\two",
      "three'''''",
      'items = [0b1010, 0o17, 0xF_F, # a comment',
      ' +9_007_199_254_740_993, -9223372036854775808, true, "900",',
      ' { "a" . b = ["c", false] }, 1_2.30e+0_2, -0e99, -inf, +nan, ]',
    ].join("\r\n");
    const table = importToml(doc);
    expect(table).toEqual({
      title: "the # is text ☃ 😀 \t \b \f \r", "a.b": "C:\\public\\file", empty: { "": {} },
      doc: 'onetwo\nthree""', other: "one\\two\nthree''",
      items: [10n, 15n, 255n, 9_007_199_254_740_993n, -9_223_372_036_854_775_808n, true, "900",
        { a: { b: ["c", false] } }, new TomlFloat("1.23e3"), new TomlFloat("-0.0"),
        new TomlFloat("-inf"), new TomlFloat("nan")],
    });
    const emitted = exportToml(table);
    expect(emitted).toContain('"a.b" = "C:\\\\public\\\\file"');
    expect(importToml(emitted)).toEqual(table);
    expect(exportToml(importToml(emitted))).toBe(emitted);
  });

  it("allows later headers for implicit parents and headers for children of dotted definitions", () => {
    const table = importToml("[a.b.c]\ny = 1\n[a]\nb.d = 2\n[a.b.e]\nx = 3\n[a.f]\nx.z = 4\n[a.f.x.w]\nx = 5");
    expect(table).toEqual({ a: { b: { c: { y: 1n }, d: 2n, e: { x: 3n } }, f: { x: { z: 4n, w: { x: 5n } } } } });
    expect(importToml("a={ list = [1,\n2], multiline = '''a\nb''' }")).toEqual({ a: { list: [1n, 2n], multiline: "a\nb" } });
  });

  it.each([
    'x=1\n"x"=2', "a.b=1\na.b=2", "a.b = 1\n[a]\nz=2", "a=1\n[a.b]\nc=2",
    "a={b=1}\na.c=2", "a={b={}}\n[a.b.c]", "a={ b.c=1, b=2 }", "a={ b.c=1, b.c=2 }",
    "[a.b]\n[a.b]", "[a.b]\n[a]\nb.c=1", "[a.b.c]\n[a]\nb.d=1\n[a.b]",
  ])("refuses duplicate declarations: %s", doc => refuses(() => importToml(doc), "DuplicateKey"));

  it.each([
    "x", "=1", "x = TRUE", "x = 1_", "x = 1__2", "x = 01", "x = 0x", "x = -0x1", "x = 1e",
    "x = 1.e2", "x = .1", "x=1.2.3", "x = [1 2]", "x = [1,,2]", "x = [1", "x = {a=1,}",
    "x = {a=1,\nb=2}", "x = {# comment\na=1}", "x = [ #comment", "x = 'bad\nsingle'", 'x = "unterminated',
    'x = "\\q"', 'x = "\\ud800"', 'x = "\\U00110000"', 'x = "raw\x01"', 'x = """\ninvalid\\  """',
    'x = """invalid""""""', "[ a ] extra", "[a.]", "a . . b = 1", "a = true b = false", "x = 1\rx = 2",
  ])("refuses malformed syntax: %s", doc => refuses(() => importToml(doc), "InvalidSyntax"));

  it("refuses unsupported header and datetime types and oversized numbers", () => {
    for (const doc of ["[[items]]\na=1", "day=2026-12-30", "instant=2026-12-30T00:00:00Z", "time=00:00:00"]) {
      refuses(() => importToml(doc), "Unsupported");
    }
    for (const value of ["9223372036854775808", "-9223372036854775809", "0xffff_ffff_ffff_ffff"]) {
      refuses(() => importToml(`x=${value}`), "InvalidValue");
    }
    refuses(() => importToml(`x=1e${"9".repeat(256)}`), "LimitExceeded");
    expect(importToml("x=123456789012345678901234567890.0e-40").x).toEqual(
      new TomlFloat("1.2345678901234567890123456789e-11"));
  });

  it("sorts keys, escapes all controls and keeps prototype names as data", () => {
    const source = { ["__proto__"]: { constructor: { prototype: true } }, ["x.\n\u0000"]: '\u007f\u0000\\"#\r\n🙂' };
    const text = exportToml(source);
    expect(text).toBe('__proto__ = {constructor = {prototype = true}}\n"x.\\n\\u0000" = "\\u007f\\u0000\\\\\\"#\\r\\n🙂"\n');
    const parsed = importToml(text);
    expect(parsed).toEqual(source);
    expect(Object.getPrototypeOf(parsed)).toBeNull();
    expect(Object.getPrototypeOf(parsed.__proto__)).toBeNull();
    expect(Object.prototype).not.toHaveProperty("prototype");
    refuses(() => exportToml({ x: undefined } as unknown as TomlTable), "InvalidValue");
    refuses(() => exportToml({ x: 1 } as unknown as TomlTable), "InvalidValue");
    refuses(() => exportToml({ x: "\ud800" }), "InvalidValue");
  });
});

describe("dotenv interchange", () => {
  const format = "dotenv";

  it("keeps shell-looking syntax as text, preserves quoted whitespace and handles CRLF", () => {
    const doc = [
      "export FOO =  public value \t # ignored", "EMPTY=# ignored", "export = named export",
      "SINGLE='a # raw\\n", "  b' # ignored",
      String.raw`DOUBLE=" ${"$"}{FOO} \r\n\t\"\\# "`,
      'MULTI="line one', 'line two"', "CMD=$(noop)", "LOWER=false", "COUNT=001",
    ].join("\r\n");
    const table = importDotenv(`\uFEFF${doc}`);
    expect(table).toEqual({
      FOO: "public value", EMPTY: "", export: "named export", SINGLE: "a # raw\\n\n  b",
      DOUBLE: ' ${FOO} \r\n\t"\\# ', MULTI: "line one\nline two", CMD: "$(noop)", LOWER: "false", COUNT: "001",
    });
    const text = exportDotenv(table);
    expect(text).toContain('DOUBLE=" ${FOO} \\r\\n\\t\\"\\\\# "\n');
    expect(importDotenv(text)).toEqual(table);
    expect(exportDotenv(importDotenv(text))).toBe(text);
    expect(exportDotenv({ B: "2", A: "1" })).toBe('A="1"\nB="2"\n');
  });

  it("maps only exact prefixes and delimiters and refuses ambiguous names", () => {
    const opts = { prefix: "PUBLIC_", delimiter: "__" };
    const data = { app: { Max_Unit: "001", on: "false" } };
    expect(exportDotenv(data, opts)).toBe('PUBLIC_app__Max_Unit="001"\nPUBLIC_app__on="false"\n');
    expect(importDotenv(exportDotenv(data, opts), opts)).toEqual(data);
    expect(importDotenv("__proto__=public").__proto__).toBe("public");
    for (const doc of ["OTHER_NAME=1", "PUBLIC_=1", "PUBLIC_a____b=1"]) {
      refuses(() => importDotenv(doc, opts), "InvalidValue", format);
    }
    for (const doc of ["PUBLIC_a=1\nPUBLIC_a__b=2", "PUBLIC_a__b=2\nPUBLIC_a=1", "PUBLIC_a=1\nexport PUBLIC_a=2"]) {
      refuses(() => importDotenv(doc, opts), "DuplicateKey", format);
    }
    refuses(() => exportDotenv({ a_: { b: "2" } }, opts), "InvalidValue", format);
    refuses(() => exportDotenv({ a: { b: "2" } }), "Unsupported", format);
    refuses(() => exportDotenv({ a: {} }, opts), "Unsupported", format);
    refuses(() => exportDotenv({ a: "\x00" }), "InvalidValue", format);
  });

  it.each([
    "A", "1A=x", "A.B=x", "A-B=x", "export =x\nexport\nX=1", "export 1A=x",
    'A="unclosed', "A='unclosed", 'A="a" extra', 'A="\\q"', "A=x'y", "A=no\0", "A=one\rB=two",
  ])("refuses malformed syntax: %s", doc => refuses(() => importDotenv(doc), "InvalidSyntax", format));
});

it("bounds source size, nesting, node count and emitted size without invoking getters", () => {
  const depth = 32, size = 1_048_576;
  expect(importToml("a=".concat("[".repeat(depth - 1), "1", "]".repeat(depth - 1)))).toHaveProperty("a");
  refuses(() => importToml(`a=${"[".repeat(depth)}1${"]".repeat(depth)}`), "LimitExceeded");
  refuses(() => importToml(`a=${"1".repeat(size)}`), "LimitExceeded");
  refuses(() => importToml(`a=[${"0,".repeat(16_384)}]`), "LimitExceeded");
  refuses(() => importToml(`${"a.".repeat(depth)}a=1`), "LimitExceeded");
  refuses(() => importDotenv(`${"a__".repeat(depth)}a=1`, { delimiter: "__" }), "LimitExceeded", "dotenv");
  refuses(() => importDotenv(`A=${" ".repeat(size)}`), "LimitExceeded", "dotenv");
  refuses(() => importDotenv(Array.from({ length: 16_384 }, (_, i) => `X${i}=0`).join("\n")), "LimitExceeded", "dotenv");
  refuses(() => exportToml({ a: "\n".repeat(size / 2) }), "LimitExceeded");
  refuses(() => exportDotenv({ A: "x".repeat(size) }), "LimitExceeded", "dotenv");
  const executable = { get x(): string { throw new Error("must not run"); } };
  refuses(() => exportToml(executable), "InvalidValue");
  refuses(() => exportDotenv(executable), "InvalidValue", "dotenv");
  const cyclic: { cycle?: TomlTable } = {};
  cyclic.cycle = cyclic as TomlTable;
  refuses(() => exportToml(cyclic as TomlTable), "LimitExceeded");
});

describe("config layer projection", () => {
  const keys: Key[] = [
    { key: "a.units", type: "i64" }, { key: "a.floor", type: "decimal_bps" }, { key: "a.flag", type: "bool" },
    { key: "a.name", type: "text" }, { key: "a.gateway", type: "secret_ref" }, { key: "a.password", type: "text" },
  ];
  const options = { layer: "app", keys };

  it("shares the delimited secret-token rule across layer codecs and the native SDK", () => {
    const kit = createConfig({ wasm: loadConfigWasm() });
    const { state } = kit.init({ ctx });
    for (const key of ["db-password", "api-key", "aws_secret_access_key", "auth.Token.hint", "region-private_key-label",
      "region_accesskey_label", "region_access-key_label", "passwordless", "tokenizer_mode", "api_keyless", "mysecret_hint"]) {
      const schema: Key = { key, type: "text" };
      const options = { layer: "app", keys: [schema] };
      const assignment: Assignment = { key, layer: options.layer, value: { kind: "text", value: "example" } };
      const apply = () => kit.apply({ state, ctx, baseTx: state.tx, edits: [
        { op: "setKey", schema }, { op: "set", assignment },
      ] });
      const fromToml = () => importToml(`${key} = "example"`, options);
      const toToml = () => exportToml([assignment], options);
      const fromEnv = () => importDotenv(`${key}=example`, options);
      const toEnv = () => exportDotenv([assignment], options);
      if (["passwordless", "tokenizer_mode", "api_keyless", "mysecret_hint"].includes(key)) {
        expect(apply().state.assignments).toEqual([assignment]);
        expect(fromToml()).toEqual([{ op: "set", assignment }]);
        expect(toToml()).toBe(`${key} = "example"\n`);
        expect(fromEnv()).toEqual([{ op: "set", assignment }]);
        expect(toEnv()).toBe(`${key}="example"\n`);
      } else {
        expect(apply).toThrow(new ConfigError("UnsafeSecret"));
        refuses(fromToml, "UnsafeSecret");
        refuses(toToml, "UnsafeSecret");
        if (/^[A-Za-z0-9_]+$/.test(key)) refuses(fromEnv, "UnsafeSecret", "dotenv");
        refuses(toEnv, "UnsafeSecret", "dotenv");
      }
    }
  });

  it("uses the declared types rather than inferring dotenv types or rounding TOML floats", () => {
    const env = { ...options, delimiter: "__" };
    expect(importDotenv("a__units=-9223372036854775808\na__name=false\na__flag=false", env)).toEqual(
      importToml('[a]\nunits=-9223372036854775808\nname="false"\nflag=false', options));
    expect(importToml("a.floor = 9.223372036854775807e18", options)[0]?.assignment.value)
      .toEqual({ kind: "decimal_bps", value: "9223372036854775807" });
    for (const doc of ["a.floor=1.01", "a.floor=1e999", "a.floor=nan", "a.units=1.0", 'a.flag="true"', "a.name=[1]", '"a.name"="b"']) {
      refuses(() => importToml(doc, options), "InvalidValue");
    }
    for (const doc of ["a__units=01", "a__units=-0", "a__units=1e1", "a__units=9223372036854775808", "a__flag=True"]) {
      refuses(() => importDotenv(doc, env), "InvalidValue", "dotenv");
    }
    refuses(() => importToml("[a]\n[a.empty]", options), "Unsupported");
    refuses(() => importToml('a.gateway="public"', options), "UnsafeSecret");
    refuses(() => importDotenv("a__password=public", env), "UnsafeSecret", "dotenv");
    refuses(() => importToml(`a.name="${"é".repeat(2049)}"`, options), "LimitExceeded");
  });

  it("refuses lossy assignment exports instead of dropping layer metadata", () => {
    const row: Assignment = { key: "a.units", layer: "app", value: { kind: "i64", value: "17" } };
    refuses(() => exportToml([{ ...row, sealed: true }], options), "Unsupported");
    refuses(() => exportToml([{ ...row, sealed: false }], options), "Unsupported");
    refuses(() => exportToml([{ ...row, layer: "org" }], options), "InvalidValue");
    refuses(() => exportToml([row, row], options), "DuplicateKey");
    refuses(() => exportToml([{ ...row, value: { kind: "text", value: "17" } }], options), "InvalidValue");
    refuses(() => exportToml([row, { ...row, key: "a" }], { ...options, keys: [...keys, { key: "a", type: "i64" }] }),
      "DuplicateKey");
    refuses(() => exportDotenv([{ ...row, key: "a.gateway", value: { kind: "secret_ref", key: "ref", scope: "test" } }],
      { ...options, delimiter: "__" }), "UnsafeSecret", "dotenv");
  });

  it("round-trips native Wasm state, mutation diff and resolution provenance", () => {
    const result = runInterchange(loadConfigWasm());
    expect(result.audit).toEqual([]);
    expect(result.traces.find(t => t.key === "finance.floor_bps")?.effective).toEqual({
      value: { kind: "decimal_bps", value: "300" }, overriddenLayers: ["global"], winningLayer: "app", sealedBy: null,
    });
    expect(result.traces.find(t => t.key === "ui.banner")?.steps.map(step => step.status)).toEqual([
      "overridden", "absent", "absent", "winning",
    ]);
    expect(result.canonicalToml).toContain("units = 9007199254740993");
    expect(result.canonicalDotenv).toContain('APP_ui__banner="Public # preview\\nsecond line"');
  });
});
