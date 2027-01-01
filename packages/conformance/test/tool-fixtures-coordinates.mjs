import { createHistory } from "@mayotray/history";
import { loadHistoryWasm } from "@mayotray/history/node";
import { createTimeTravel } from "@mayotray/timetravel";
import { loadTimetravelWasm } from "@mayotray/timetravel/node";
import { createPalette } from "@mayotray/palette";
import { loadPaletteWasm } from "@mayotray/palette/node";

export const fixtures = {
  "mayotray.history.select"() {
    const input = {"times":["-1","0","0","90"],"cutoff":"0"};
    const output = createHistory({ wasm: loadHistoryWasm() }).select(input);
    return [{ input, output }];
  },
  "mayotray.timetravel.advance"() {
    const input = {"positionMs":"0","elapsedMs":"1000","numerator":"86400","denominator":"1","remainder":"0"};
    const output = createTimeTravel({ wasm: loadTimetravelWasm() }).advance(input);
    return [{ input, output }];
  },
  "mayotray.palette.inspect"() {
    const input = {"value":"#ff0","background":"#000"};
    const output = createPalette({ wasm: loadPaletteWasm() }).inspect(input);
    return [{ input, output }];
  },
};
