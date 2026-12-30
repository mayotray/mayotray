import assert from "node:assert/strict";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { parse } from "smol-toml";
import { brotliSize, outputDirectory, withWasmWorkspace } from "../../../scripts/build-wasm-shared.mjs";

const root = resolve(import.meta.dirname, "../../..");
const { values, positionals } = parseArgs({ allowPositionals: true, options: {
  peer: { type: "string" },
  tier: { type: "string", multiple: true },
  "wasm-only": { type: "boolean" },
} });
const output = outputDirectory("sheet", positionals);
const peers = values.peer ? resolve(values.peer) : join(root, ".blood/sheet-peers");
const wasmOnly = values["wasm-only"];
const source = join(root, "blood/mayotray_sheet");
const names = JSON.parse(readFileSync(join(source, "catalog.json"), "utf8"));
const manifest = parse(readFileSync(join(source, "tiers.toml"), "utf8"));
const tiers = ["tier0_calc", "tier1_table", "tier2_finance", "tier3_full"];
assert(!values.tier || (wasmOnly && values.tier.every(tier => tiers.includes(tier))),
  "--tier requires --wasm-only and a known Sheet tier");
assert(!wasmOnly || !values.peer, "--wasm-only cannot build peers");
const minimum = new Map();
assert.equal(names.length, 497);
assert.deepEqual(names, [...new Set(names)].sort());
assert(names.every((name) => /^[A-Z][A-Z0-9.]*$/.test(name)));
assert.deepEqual(Object.keys(manifest).sort(), tiers);
for (const [i, tier] of tiers.entries()) {
  const { functions, xlsx_io } = manifest[tier];
  assert.equal(xlsx_io, i === 3);
  if (i === 3) assert.deepEqual(functions, ["*"]);
  for (const name of i === 3 ? names.filter((n) => !minimum.has(n)) : functions) {
    assert(names.includes(name) && !minimum.has(name), `unexpected or duplicate function: ${name}`);
    minimum.set(name, tier);
  }
  assert.equal(minimum.size, [6, 48, 105, 497][i]);
}

function generate(tier) {
  const installed = names.filter((name) => tiers.indexOf(minimum.get(name)) <= tiers.indexOf(tier));
  const dispatch = ["CalcSet", "TableSet", "FinanceSet", "FullSet"][tiers.indexOf(tier)];
  assert(dispatch, `unsupported tier: ${tier}`);
  const variant = (name) => name[0] + name.slice(1).toLowerCase().replaceAll(".", "_");
  const cases = tiers.map((t) => {
    const choices = names.filter((n) => minimum.get(n) === t).map((n) => JSON.stringify(n));
    return `        ${choices.join(" | ")} => .Some("${t}")`;
  });
  return `namespace mayotray.sheet

priv fn installed_functions() -> ${dispatch} { ${dispatch} {} }

priv fn installed_zone(name: str) -> bool { ${tier === "tier3_full" ? "known_zone(name)" : 'name == "UTC"'} }

@derive(Copy, Eq, Show)
pub enum Installed { ${installed.map(variant).join(", ")} }

pub fn installed(name: str) -> Option<Installed> {
    match std.text.ascii_upper_str(name) {
${installed.map((n) => `        "${n}" => .Some(.${variant(n)})`).join("\n")}
        _ => .None
    }
}

priv fn canonical_tier(name: str) -> Option<str> {
    match name {
${cases.join("\n")}
        _ => .None
    }
}

pub fn minimum_tier(name: str) -> Option<str> {
    canonical_tier(std.text.ascii_upper_str(name))
}

test "the manifest supplies the installed dispatch set" {
    assert TIER == "${tier}"
    assert minimum_tier("not_a_function").is_none()
    assert installed("not_a_function").is_none()
${tiers
  .map((t) => {
    const n = names.find((name) => minimum.get(name) === t);
    return `    assert minimum_tier("${n.toLowerCase()}") == .Some("${t}")\n    assert installed("${n}").is_some() == ${installed.includes(n)}`;
  })
  .join("\n")}
}
`;
}

mkdirSync(output, { recursive: true });
if (!wasmOnly) mkdirSync(peers, { recursive: true });
cpSync(join(source, "NOTICE"), join(output, "NOTICE"));
cpSync(join(source, "zone-data/NOTICE"), join(output, "NOTICE-tzdata"));
cpSync(join(root, "blood/NOTICE-runtime"), join(output, "NOTICE-runtime"));

function buildTier(tier) {
  const packages = ["mayotray.sheet_wasm", ...(wasmOnly ? [] : ["mayotray.sheet_peer"])];
  return withWasmWorkspace(packages, async ({ cwd, blood, compile }) => {
    const dir = join(cwd, "blood/mayotray_sheet");
    const capabilities = join(dir, "capabilities.blood");
    const text = readFileSync(capabilities, "utf8");
    const fallback = 'pub const TIER: str = "tier0_calc"';
    assert(text.includes(fallback));
    writeFileSync(capabilities, text.replace(fallback, `pub const TIER: str = "${tier}"`));
    const admission = join(dir, "admit.blood");
    const admit = readFileSync(admission, "utf8");
    const catalog = admit.indexOf("priv fn installed_functions()");
    const lookup = admit.indexOf("pub fn lookup_min_tier(");
    assert(catalog > 0 && lookup > catalog);
    writeFileSync(admission, admit.slice(0, catalog) + admit.slice(lookup));
    writeFileSync(join(dir, "installed.blood"), generate(tier));
    await blood("pkg", "fetch");
    if (!wasmOnly) {
      await blood("test", "blood/mayotray_sheet/installed.blood", "--engine", "vm");
      await blood("build", "mayotray.sheet_peer.main", "--release", "-o", join(peers, tier));
    }
    const bytes = await compile("mayotray.sheet_wasm", "mayotray_sheet_run");
    writeFileSync(join(output, `${tier}.wasm`), bytes);
    if (wasmOnly) {
      console.log(`${tier}: ${bytes.length} bytes; zero imports, six exports`);
      return;
    }
    const brotli = brotliSize(bytes);
    console.log(`${tier}: ${bytes.length} bytes, ${brotli} Brotli q11 lgwin24; zero imports, six exports`);
    return { raw: bytes.length, brotli };
  });
}

const selected = tiers.filter(tier => !values.tier || values.tier.includes(tier));
const concurrency = process.env.BLOOD_DB ? 1 : Math.min(availableParallelism(), tiers.length);
let previous;
for (let i = 0; i < selected.length; i += concurrency) {
  const batch = selected.slice(i, i + concurrency);
  const results = await Promise.allSettled(batch.map(buildTier));
  for (const [index, result] of results.entries()) {
    if (result.status === "rejected") throw new Error(`${batch[index]}: ${result.reason.message}`, { cause: result.reason });
    const sizes = result.value;
    if (previous) {
      assert(previous.raw < sizes.raw && previous.brotli < sizes.brotli,
        `${batch[index]} must be larger than its predecessor in raw and Brotli bytes`);
    }
    previous = sizes;
  }
}
