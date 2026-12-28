import { buildWasm } from "../../../scripts/build-wasm-shared.mjs";

await buildWasm({
  kit: "doc",
  artifacts: {
    "mayotray_doc.wasm": "mayotray.doc_wasm",
    "mayotray_doc_docx.wasm": "mayotray.doc.docx_wasm",
  },
});
