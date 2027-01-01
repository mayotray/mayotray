import { createHistory, historyWasmUrl } from "@mayotray/history";
import { createTimeTravel, timetravelWasmUrl } from "@mayotray/timetravel";
import { createPalette, paletteWasmUrl } from "@mayotray/palette";
import { digest, requireInput, wasm, type Options, type Report, type Row } from "./contract.js";

export const coordinateKinds = ["history", "timetravel", "palette"];
export function coordinates(data: Row, args: Options): Report {
  requireInput(args.verb === "inspect" && !args.at && !args.query && args.time === undefined, "Expected inspect");
  function report(value: Row) { return { digest: digest(value), items: [value], summary: String(args.kind) }; }
  switch (args.kind) {
    case "history": {
      const kit = createHistory({ wasm: wasm(historyWasmUrl) });
      return report(kit.select(data as Parameters<typeof kit.select>[0]));
    }
    case "timetravel": {
      const kit = createTimeTravel({ wasm: wasm(timetravelWasmUrl) });
      return report(kit.advance(data as Parameters<typeof kit.advance>[0]));
    }
    case "palette": {
      const kit = createPalette({ wasm: wasm(paletteWasmUrl) });
      return report(kit.inspect(data as Parameters<typeof kit.inspect>[0]));
    }
    default: throw new Error("Unexpected kind");
  }
}
