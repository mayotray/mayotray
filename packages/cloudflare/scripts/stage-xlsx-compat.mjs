import { copyFileSync, mkdirSync } from "node:fs";

const output = new URL("../dist/wasm/", import.meta.url);
const source = new URL(import.meta.resolve("@mayotray/sheet/wasm/sheet_xlsx.wasm"));
mkdirSync(output, { recursive: true });
copyFileSync(source, new URL("sheet_xlsx.wasm", output));
