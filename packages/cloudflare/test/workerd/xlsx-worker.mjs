import { WorkerEntrypoint } from "cloudflare:workers";
import { createXlsxCodec } from "@mayotray/sheet/xlsx";
import module from "./sheet_xlsx.wasm";
import { assertRpcSurface } from "./rpc-surface.mjs";

export default class XlsxWorker extends WorkerEntrypoint {
  encode(state) { return createXlsxCodec(module).export(state); }
  decode(bytes, ctx) { return createXlsxCodec(module).import(bytes, ctx); }
}

assertRpcSurface(XlsxWorker, ["encode", "decode"]);
