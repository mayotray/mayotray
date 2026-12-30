import { copyFileSync, mkdirSync } from "node:fs";

const output = new URL("../dist/wasm/", import.meta.url);
const source = new URL(import.meta.resolve("@mayotray/sheet/wasm/sheet_xlsx.wasm"));
mkdirSync(output, { recursive: true });
for (const file of ["NOTICE", "NOTICE-tzdata", "NOTICE-runtime", "sheet_xlsx.wasm"]) {
  copyFileSync(new URL(file, source), new URL(file, output));
}
