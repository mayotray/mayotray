import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { SourceTextModule } from "node:vm";

const root = resolve(import.meta.dirname, "../../..");
const bun = process.env.MAYOTRAY_BUN ?? "bun";
const cwd = mkdtempSync(join(tmpdir(), "mayotray-csv-"));
const run = (command, args, input) => execFileSync(command, args, { cwd, input, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 });
try {
  assert.match(process.version, /^v24\./);
  assert.match(run(bun, ["--version"]), /^1\.4\./);
  for (const name of ["host", "table", "sheet"]) {
    execFileSync("pnpm", ["-C", `packages/${name}`, "pack", "--pack-destination", cwd], { cwd: root });
  }
  writeFileSync(join(cwd, "package.json"), '{"private":true,"type":"module"}');
  run("npm", ["install", "--offline", "--cache", join(cwd, "empty-cache"), "--ignore-scripts", "--no-fund",
    "--no-audit", ...readdirSync(cwd).filter(file => file.endsWith(".tgz"))]);
  const cases = run("python3", ["-c", String.raw`
import csv, io, json, random
random.seed(4180)
rows = [['a,b', 'a"b', 'a\r\nb\nc\rd', ''],
        ['"','""','"'*4097, '水😀'],
        ['', '  ', 'a\t;b', 'end\r\n'], ['', '', '', '']]
for _ in range(120):
    rows.append(['x' + ''.join(random.choices('a"\r\n\t,; 😀', k=random.randrange(100))) for _ in range(4)])
files = []
for delimiter in [',', ';', '\t']:
    out = io.StringIO(newline='')
    csv.writer(out, delimiter=delimiter).writerows(rows)
    files.append(dict(delimiter=delimiter, source=out.getvalue()[:-2]))
print(json.dumps(files))
`]);
  writeFileSync(join(cwd, "files.json"), cases);
  copyFileSync(join(import.meta.dirname, "csv-publication.mjs"), join(cwd, "publication.mjs"));
  writeFileSync(join(cwd, "run.mjs"), `
    import { publish } from "./publication.mjs";
    import { loadTableCsvWasm } from "@mayotray/table/csv/node";
    import { loadSheetCsvWasm } from "@mayotray/sheet/csv/node";
    import files from "./files.json" with { type: "json" };
    process.stdout.write(publish(loadTableCsvWasm(), loadSheetCsvWasm(), files));
  `);
  const node = run(process.execPath, ["run.mjs"]);
  assert.equal(run(bun, ["run.mjs"]), node);
  const report = JSON.parse(node);
  assert.equal(report.text, "id,amount\r\n9007199254740993,-92233720368547758.08\r\n");
  assert.equal(report.safe, "name,note\r\nAda,'=1+2\r\nBob,\r\n");
  assert.deepEqual(report.losses.map(loss => loss.code), ["Utf8Bom", "RaggedRow"]);
  assert.deepEqual(report.corrections.map(loss => loss.code), ["FormulaInjection"]);
  run("python3", ["-c", `
import csv, io, json, sys
files = json.load(open("files.json"))
results = json.load(sys.stdin)
assert len(results) == len(files)
for case, result in zip(files, results):
    def read(s):
        return list(csv.reader(io.StringIO(s, newline=''), delimiter=case['delimiter'], strict=True))
    assert read(case['source']) == result['rows'] == read(result['emitted'])
`], JSON.stringify(report.oracle));
  run(bun, ["build", "publication.mjs", "--target=browser", "--format=esm", "--outfile=browser.mjs"]);
  const url = pathToFileURL(join(cwd, "browser.mjs"));
  const bundle = new SourceTextModule(readFileSync(url, "utf8"), {
    initializeImportMeta(meta) { meta.url = url.href; },
  });
  await bundle.link(specifier => { throw new Error(`Unexpected browser import: ${specifier}`); });
  const load = name => new Uint8Array(readFileSync(join(cwd, "node_modules", "@mayotray", name, "dist/wasm/csv.wasm")));
  const table = load("table");
  const sheet = load("sheet");
  const globals = ["Buffer", "global", "process", "require", "module", "setImmediate", "clearImmediate"];
  const saved = globals.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]);
  let browser;
  try {
    for (const key of globals) assert.ok(Reflect.deleteProperty(globalThis, key));
    await bundle.evaluate();
    browser = bundle.namespace.publish(table, sheet, JSON.parse(cases));
  } finally {
    for (const [key, descriptor] of saved) if (descriptor) Object.defineProperty(globalThis, key, descriptor);
  }
  assert.equal(browser, node);
  console.log(`CSV: ${Buffer.byteLength(node)} identical bytes on Node 24, Bun 1.4 and browser bundle; Python csv agrees on all three dialects.`);
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
