import { createKvHistory } from "@mayotray/history";
import { loadHistoryWasm } from "@mayotray/history/node";

export function openHistory(kv) {
  return createKvHistory({ wasm: loadHistoryWasm(), kv, namespace: "finance" });
}
