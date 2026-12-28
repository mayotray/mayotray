import { readdirSync, readFileSync } from "node:fs";
import { basename, join, relative, resolve, sep } from "node:path";
import { loadEngine, parseCanonical, run } from "@mayotray/host";
import { describe, expect, it } from "vitest";

const root = resolve(import.meta.dirname, "../../..");
const text = path => readFileSync(path, "utf8");
const directories = dir => readdirSync(dir, { withFileTypes: true }).filter(entry => entry.isDirectory());
const files = (dir, suffix) => readdirSync(dir, { withFileTypes: true, recursive: true })
  .filter(entry => entry.isFile() && entry.name.endsWith(suffix))
  .map(entry => join(entry.parentPath, entry.name)).sort();
const bloodPackages = directories(join(root, "blood")).filter(dir => dir.name.startsWith("mayotray_"))
  .map(dir => {
    const path = join(dir.parentPath, dir.name);
    const manifest = text(join(path, "package.blood"));
    const name = manifest.match(/^\s*name:\s*"([^"]+)"/m)?.[1];
    return { path, dir: dir.name, manifest, name };
  });
const wrappers = bloodPackages.filter(pkg => pkg.dir.endsWith("_wasm"));
const sheetTiers = ["tier0_calc", "tier1_table", "tier2_finance", "tier3_full"];
const artifacts = ["packages", "examples"].flatMap(parent => directories(join(root, parent))
  .flatMap(dir => directories(join(dir.parentPath, dir.name)).filter(child => child.name === "dist")
    .flatMap(dist => files(join(dist.parentPath, dist.name), ".wasm")))
  .map(path => {
    const name = basename(path, ".wasm");
    const slug = sheetTiers.includes(name) ? "sheet" : name.replace(/^mayotray_/, "");
    return { path, name, wrapper: wrappers.find(pkg => pkg.dir === `mayotray_${slug}_wasm`) };
  }));

const prohibitedModules = "bls|jwt|kzg|merkle|secp256k1|tls";
const prohibitedDependency = new RegExp(`^(?:pkg[/.])?(?:${prohibitedModules}|http[/.]tls)(?:[/.]|$)`);
const prohibitedSource = new RegExp(
  `\\b(?:std\\s*\\.\\s*crypto|std\\s*\\.\\s*hash\\s*\\.\\s*[Bb](?:lake3|LAKE3)\\w*|` +
  `(?:pkg\\s*\\.\\s*)?(?:${prohibitedModules}|http\\s*\\.\\s*tls))\\s*\\.`,
);
const ambientSource = /\b(?:std\s*\.\s*(?:perf\s*\.\s*now_ns|sys\s*\.\s*(?:Host|Fs|Net|Clock|Env|Process|Stdio|Random|Scheduler|Db)))\b/;

function productionDeps(manifest) {
  const start = /^\s*deps:\s*\[/m.exec(manifest);
  if (!start) return [];
  const body = manifest.slice(start.index + start[0].length);
  let depth = 1;
  for (const token of body.matchAll(/"(?:\\.|[^"\\])*"|[[\]]/g)) {
    if (token[0] === "[") depth++;
    if (token[0] === "]" && --depth === 0) {
      return [...body.slice(0, token.index).matchAll(/\bname:\s*"([^"]+)"/g)].map(match => match[1]);
    }
  }
  throw new Error("Unclosed Blood dependency list");
}

describe("mayotray contract: Blood packages", () => {
  it("discovers engine manifests, Wasm wrappers, and the repository MIT license", () => {
    expect(bloodPackages.length).toBeGreaterThan(0);
    expect(wrappers.length).toBeGreaterThan(0);
    expect(text(join(root, "LICENSE"))).toMatch(/^MIT License\b/);
    expect(new Set(bloodPackages.map(({ name }) => name)).size).toBe(bloodPackages.length);
  });

  it.each(bloodPackages)("$dir declares its license and capabilities and avoids unaudited dependencies", pkg => {
    expect(pkg.name).toMatch(/^mayotray\.[a-z][a-z0-9_.]*$/);
    expect(`mayotray_${pkg.name.slice("mayotray.".length).replaceAll(".", "_")}`).toBe(pkg.dir);
    expect(pkg.manifest).toMatch(/^\/\/ SPDX-License-Identifier: MIT$/m);
    expect(pkg.manifest).not.toContain("--export-memory");
    const cliPeer = pkg.dir === "mayotray_sheet_peer";
    if (cliPeer) {
      expect(pkg.manifest).toMatch(/^\s*entry:\s*"mayotray\.sheet_peer\.main"\s*$/m);
      expect(pkg.manifest).toMatch(/^\s*caps:\s*\[\.Stdio\]\s*$/m);
    } else {
      expect(pkg.manifest).toMatch(/^\s*caps:\s*\[\s*\]\s*$/m);
    }
    for (const dep of productionDeps(pkg.manifest)) expect(dep).not.toMatch(prohibitedDependency);
    for (const source of files(pkg.path, ".blood").filter(path => !/(?:^package|_tests?)\.blood$/.test(basename(path)))) {
      const code = text(source).replace(/^[ \t]*\/\/[^\n]*/gm, "");
      expect(code, relative(root, source)).not.toMatch(prohibitedSource);
      if (!cliPeer) expect(code, relative(root, source)).not.toMatch(ambientSource);
    }
  });
});

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const frameLimit = 8 * 1024 * 1024;
const infoFrame = encoder.encode('{"op":"info","v":1}');
function nestedFrame(nodes) {
  const group = { edits: Array(998).fill(0) };
  const edits = Array(499).fill(group);
  const remaining = nodes - 4 - edits.length * 1000;
  edits.push({ edits: Array(remaining - 2).fill(0) });
  return encoder.encode(JSON.stringify({ edits, op: "info", v: 1 }));
}
const atNodeLimit = nestedFrame(500_000);
const badFrames = [
  ["not JSON", encoder.encode("{"), undefined],
  ["invalid UTF-8", Uint8Array.of(0xff), undefined],
  ["duplicate JSON key", encoder.encode('{"op":"info","v":1,"v":1}'), undefined],
  ["unexpected info field", encoder.encode('{"kind":"primitive","op":"info","v":1}'), undefined],
  ["wrong version", encoder.encode('{"op":"info","v":2}'), undefined],
  ["invalid request shape", encoder.encode("[]"), undefined],
  ["nesting over budget", encoder.encode("[".repeat(33) + "0" + "]".repeat(33)), undefined],
  ["AST node count over budget", encoder.encode("[" + "0,".repeat(500_000) + "0]"), undefined],
  ["500,001 nodes across nested arrays", nestedFrame(500_001), "LimitExceeded"],
  ["frame over 8 MiB", new Uint8Array(frameLimit + 1).fill(32), "LimitExceeded"],
];

function profile(artifact) {
  const { name, wrapper } = artifact;
  if (wrapper.dir === "mayotray_sheet_wasm") {
    expect(sheetTiers).toContain(name);
    return { entry: "mayotray_sheet_run", info: { abi: 1, engine: "mayotray.sheet/1", schema: 1, tier: name } };
  }
  if (wrapper.dir === "mayotray_link_wasm") {
    return { entry: "mayotray_link_run", info: { abi: 1, engine: "mayotray.link/1", schema: 1 } };
  }
  if (wrapper.dir === "mayotray_sheet_xlsx_wasm") {
    return { entry: "mayotray_sheet_xlsx_run", info: { abi: 1, engine: "mayotray.sheet.xlsx/1" } };
  }
  return { entry: "mayotray_run", kit: wrapper.name.slice(0, -"_wasm".length) };
}

function guestRun(module, entry) {
  const guest = new WebAssembly.Instance(module).exports;
  expect(guest.__wasm_call_ctors.length).toBe(0);
  expect(guest.__blood_last_trap_ptr.length).toBe(0);
  expect(guest.blood_alloc.length).toBe(2);
  expect(guest.blood_free.length).toBe(2);
  expect(guest[entry].length).toBe(4);
  guest.__wasm_call_ctors();
  return bytes => {
    const capacity = 4096;
    const input = guest.blood_alloc(bytes.length, 16) >>> 0;
    const output = guest.blood_alloc(capacity, 16) >>> 0;
    expect(input).toBeGreaterThan(0);
    expect(output).toBeGreaterThan(0);
    const memory = new Uint8Array(guest.memory.buffer);
    memory.set(bytes, input);
    try {
      const size = guest[entry](input, bytes.length, output, capacity) >>> 0;
      expect(size).toBeGreaterThan(0);
      expect(size).toBeLessThanOrEqual(capacity);
      return decoder.decode(new Uint8Array(guest.memory.buffer, output, size));
    } finally {
      guest.blood_free(output, capacity);
      guest.blood_free(input, bytes.length);
    }
  };
}

describe("mayotray contract: release Wasm ABI v1", () => {
  it("maps every built artifact to a Blood Wasm wrapper and requires a public SDK release for each wrapper", () => {
    expect(artifacts.length).toBeGreaterThan(0);
    for (const { path, wrapper } of artifacts) expect(wrapper, relative(root, path)).toBeDefined();
    for (const wrapper of wrappers) {
      const kit = wrapper.name.slice(0, -"_wasm".length);
      expect(bloodPackages.some(pkg => pkg.name === kit), `${wrapper.dir} has no engine package`).toBe(true);
      const owners = kit === "mayotray.csv" ? ["table", "sheet"] : [kit.split(".")[1]];
      for (const sdk of owners) {
        const sdkDir = join(root, "packages", sdk);
        const manifest = JSON.parse(text(join(sdkDir, "package.json")));
        expect(manifest.name).toBe(`@mayotray/${sdk}`);
        expect(manifest.private).not.toBe(true);
        expect(artifacts.some(file => file.wrapper === wrapper && file.path.startsWith(join(sdkDir, "dist") + sep)),
          `${wrapper.dir} has no release in ${manifest.name}`).toBe(true);
      }
    }
    for (const tier of sheetTiers) expect(artifacts.some(file => file.name === tier), tier).toBe(true);
  });

  it.each(artifacts.map(artifact => ({ ...artifact, display: relative(root, artifact.path) })))(
    "$display has the exact ABI and rejects invalid frames inside the guest",
    artifact => {
      expect(artifact.wrapper).toBeDefined();
      const expected = profile(artifact);
      const module = new WebAssembly.Module(readFileSync(artifact.path));
      expect(WebAssembly.Module.imports(module)).toEqual([]);
      expect(Object.fromEntries(WebAssembly.Module.exports(module).map(({ name, kind }) => [name, kind]))).toEqual({
        memory: "memory",
        __wasm_call_ctors: "function",
        __blood_last_trap_ptr: "function",
        blood_alloc: "function",
        blood_free: "function",
        [expected.entry]: "function",
      });
      const invoke = guestRun(module, expected.entry);
      const info = invoke(infoFrame);
      const reply = parseCanonical(info);
      expect(Object.keys(reply).sort()).toEqual(["ok", "v", "value"]);
      if (expected.entry === "mayotray_sheet_xlsx_run") {
        expect(reply).toEqual({ v: 1, ok: true, value: expected.info });
      } else {
        const loaded = loadEngine(module);
        expect(loaded.info).toEqual(reply.value);
        if (expected.kit) {
          expect(reply).toMatchObject({ v: 1, ok: true, value: { abi: 1, kit: expected.kit } });
          expect(Object.keys(reply.value).sort()).toEqual(["abi", "capabilities", "hooks", "kit", "schema"]);
          if (expected.kit === "mayotray.calendar") {
            const wire = text(join(root, "blood/mayotray_calendar/wire.blood"));
            const variants = wire.match(/enum WireRequest \{([\s\S]*?)\n\}/)[1];
            const operations = [...variants.matchAll(/^\s+(\w+) \{/gm)].map(([, name]) =>
              name[0].toLowerCase() + name.slice(1)).filter(name => name !== "info").sort();
            expect(operations).toHaveLength(17);
            expect(reply.value.capabilities).toEqual(operations);
          }
        } else if (expected.entry === "mayotray_sheet_run") {
          expect(reply).toMatchObject({ v: 1, ok: true, value: expected.info });
          expect(reply.value.tzVersion).toMatch(/^\d{4}[a-z]$/);
        } else {
          expect(reply).toEqual({ v: 1, ok: true, value: expected.info });
        }
      }

      if (["mayotray_sheet_wasm", "mayotray_sheet_xlsx_wasm", "mayotray_calendar_wasm",
        "mayotray_facts_wasm", "mayotray_link_wasm"].includes(artifact.wrapper.dir)) {
        expect(parseCanonical(invoke(atNodeLimit)).code).toBe("InvalidRequest");
      }
      for (const [description, frame, code] of badFrames) {
        const first = invoke(frame);
        expect(invoke(frame), description).toBe(first);
        const refusal = parseCanonical(first);
        expect(Object.keys(refusal).sort(), description).toEqual(["code", "details", "ok", "v"]);
        expect(refusal, description).toMatchObject({ v: 1, ok: false });
        expect(refusal.code, description).toMatch(/^[A-Za-z][A-Za-z0-9._-]*$/);
        if (code) expect(refusal.code, description).toBe(code);
        expect(refusal.details, description).not.toBeNull();
        expect(typeof refusal.details, description).toBe("object");
        expect(Array.isArray(refusal.details), description).toBe(false);
      }
      expect(invoke(infoFrame)).toBe(info);
      if (expected.entry !== "mayotray_sheet_xlsx_run") {
        const oversized = badFrames.at(-1)[1];
        expect(parseCanonical(decoder.decode(run(module, oversized, { entrypoint: expected.entry })))).toEqual({
          v: 1, ok: false, code: "LimitExceeded", details: {},
        });
      }
    },
    20_000,
  );
});
