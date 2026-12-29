import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { rolldown } from "rolldown";
import { expect, it } from "vitest";
import { workerd } from "./workerd-executable.js";

async function bundle(input: string, output: string) {
  const build = await rolldown({
    input: fileURLToPath(new URL(`workerd/${input}`, import.meta.url)),
    platform: "neutral",
    external: ["cloudflare:workers", "./sheet-facet.txt", "./tier1_table.wasm", "./tier3_full.wasm",
      "./tier3_full.bin", "./build-manifest.txt", "./sheet_xlsx.wasm"],
    resolve: { alias: {
      "cloudflare-host": fileURLToPath(new URL("../src/index.ts", import.meta.url)),
    } },
  });
  try {
    await build.write({ file: output, format: "esm" });
  } finally {
    await build.close();
  }
}

it("runs the packaged Sheet, strict retention and lazy XLSX caching in workerd", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mayotray-sheet-workerd-"));
  try {
    const disk = join(dir, "disk");
    const full = await readFile(new URL(import.meta.resolve("@mayotray/sheet/wasm/tier3_full.wasm")));
    await Promise.all([
      mkdir(disk),
      bundle("sheet-worker.mjs", join(dir, "sheet.mjs")),
      bundle("sheet-fixture.mjs", join(dir, "sheet-facet.txt")),
      bundle("xlsx-worker.mjs", join(dir, "xlsx.mjs")),
      copyFile(new URL(import.meta.resolve("@mayotray/sheet/wasm/tier1_table.wasm")), join(dir, "tier1_table.wasm")),
      writeFile(join(dir, "tier3_full.wasm"), full),
      writeFile(join(dir, "build-manifest.txt"), JSON.stringify({ sha256: createHash("sha256").update(full).digest("hex") })),
      copyFile(new URL(import.meta.resolve("@mayotray/sheet/wasm/sheet_xlsx.wasm")), join(dir, "sheet_xlsx.wasm")),
      copyFile(new URL("workerd/sheet.capnp", import.meta.url), join(dir, "sheet.capnp")),
    ]);
    const { stdout, stderr } = await promisify(execFile)(
      workerd, ["test", "--experimental", "-d", `disk=${disk}`, "sheet.capnp"],
      { cwd: dir, env: { ...process.env, PWD: dir }, timeout: 60_000 },
    );
    const output = stdout + stderr;
    for (const name of ["packagedRpcSurface", "packagedAdapterSuite", "packagedPinnedRetention", "packagedLostReplyAndXlsx", "packagedSpillAndCycle", "packagedLatency"]) {
      expect(output).toMatch(new RegExp(`PASS.*${name}`));
    }
    const timing = output.match(/sheet Facet snapshot ms p50\/p95 \(n=30\): cold [\d.]+\/[\d.]+, warm [\d.]+\/[\d.]+/);
    expect(timing).not.toBeNull();
    console.info(timing![0]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 65_000);
