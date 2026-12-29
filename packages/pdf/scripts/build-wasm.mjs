import { buildWasm } from "../../../scripts/build-wasm-shared.mjs";

await buildWasm({
  kit: "pdf",
  artifacts: { "mayotray_pdf.wasm": "mayotray.pdf_wasm" },
});
