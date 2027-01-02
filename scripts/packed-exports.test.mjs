import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const root = resolve(import.meta.dirname, "..");

describe("installed package exports", () => {
  let cwd;

  beforeAll(() => {
    cwd = mkdtempSync(join(tmpdir(), "mayotray-packed-exports-"));
    for (const pkg of ["host", "brain", "calendar", "cloudflare", "diagram", "link", "pdf", "sheet", "sql", "table", "video"]) {
      execFileSync("pnpm", ["-C", join(root, "packages", pkg), "pack", "--pack-destination", cwd]);
    }
    const tarballs = readdirSync(cwd).filter(file => file.endsWith(".tgz")).map(file => `./${file}`);
    execFileSync("npm", ["install", "--offline", "--ignore-scripts", "--no-audit", "--no-fund", ...tarballs], { cwd });
  }, 30_000);

  afterAll(() => {
    if (cwd) rmSync(cwd, { recursive: true, force: true });
  });

  it("resolves SDKs, Node loaders and metadata from CommonJS", () => {
    execFileSync(process.execPath, ["--input-type=commonjs", "-e", `
      const assert = require("node:assert/strict");
      for (const [pkg, factory] of [["brain", "createBrain"], ["diagram", "createDiagram"], ["sheet", "createWorkbook"],
        ["sql", "createSql"], ["table", "createTable"], ["video", "createVideo"]]) {
        const name = "@mayotray/" + pkg;
        assert.equal(typeof require(name)[factory], "function");
        assert.ok(Object.keys(require(name + "/node")).length > 0);
        const metadata = require(name + "/package.json");
        assert.equal(metadata.name, name);
        assert.equal(metadata.engines.node, ">=24");
        assert.equal(metadata.repository.directory, "packages/" + pkg);
      }
      assert.equal(typeof require("@mayotray/sheet/xlsx").createXlsxCodec, "function");
      assert.equal(typeof require("@mayotray/host").run, "function");
    `], { cwd });
  });

  it("types Worker static Wasm imports without an ambient *.wasm shim", () => {
    const worker = join(cwd, "worker.mts");
    writeFileSync(worker, `
      import brain from "@mayotray/brain/wasm/mayotray_brain.wasm";
      import xlsx from "@mayotray/cloudflare/wasm/sheet_xlsx.wasm";
      import diagram from "@mayotray/diagram/wasm/diagram.wasm";
      import calc from "@mayotray/sheet/wasm/tier0_calc.wasm";
      import sql from "@mayotray/sql/wasm/mayotray_sql.wasm";
      import csv from "@mayotray/table/wasm/csv.wasm";
      import video from "@mayotray/video/wasm/video.wasm";
      export const modules: WebAssembly.Module[] = [brain, xlsx, diagram, calc, sql, csv, video];
    `);
    const config = join(cwd, "tsconfig.json");
    writeFileSync(config, JSON.stringify({
      compilerOptions: { module: "NodeNext", strict: true, noEmit: true, lib: ["ES2024", "DOM"], types: [] },
      files: ["worker.mts"],
    }));
    execFileSync("pnpm", ["exec", "tsc", "-p", config], { cwd: root });
  });

  it("ships the Sheet XLSX module with both original notices in the Worker package", () => {
    for (const file of ["sheet_xlsx.wasm", "NOTICE", "NOTICE-tzdata"]) {
      const packed = pkg => readFileSync(join(cwd, "node_modules/@mayotray", pkg, "dist/wasm", file));
      expect(packed("cloudflare").equals(packed("sheet"))).toBe(true);
    }
  });

  it("packs the Table CSV third-party notice", () => {
    const relative = "packages/table/NOTICE";
    expect(readFileSync(join(cwd, "node_modules/@mayotray/table/NOTICE"), "utf8"))
      .toBe(readFileSync(join(root, relative), "utf8"));
  });

  it("packs the original Sheet and Calendar notices alongside the zone-data Wasm consumers", () => {
    const packed = (pkg, file) => readFileSync(join(cwd, "node_modules/@mayotray", pkg, file));
    const source = file => readFileSync(join(root, file));
    for (const file of ["LICENSE", "NOTICE-blood"]) {
      expect(packed("sheet", file)).toEqual(source(`packages/sheet/${file}`));
    }
    expect(packed("sheet", "dist/wasm/NOTICE")).toEqual(source("blood/mayotray_sheet/NOTICE"));
    for (const pkg of ["sheet", "cloudflare", "pdf", "table", "calendar"]) {
      const basename = pkg === "calendar" ? "calendar" : "sheet";
      expect(packed(pkg, "dist/wasm/NOTICE-tzdata")).toEqual(source(`blood/mayotray_${basename}/zone-data/NOTICE`));
    }
  });
});
