import { WorkerEntrypoint } from "cloudflare:workers";
import { createXlsxCodec } from "@mayotray/sheet/xlsx";
import module from "./sheet_xlsx.wasm";

export default class extends WorkerEntrypoint {
  encode(state) { return createXlsxCodec(module).export(state); }
  decode(bytes, ctx) { return createXlsxCodec(module).import(bytes, ctx); }
}
