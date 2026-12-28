import { canonical } from "@mayotray/host";

export const source = canonical(["canvas", "pipeline"]);
export const target = canonical(["canvas", "rollup"]);
export const context = { clockMs: "0", seed: "0", timeZone: "UTC", tzVersion: "2026e" };
export const address = (col, row = 1) => ({ sheetId: 1, row, col });
export const set = (col, input, row) => ({ ...address(col, row), op: "set", input });
export const key = ({ sheetId, row, col }) => canonical([sheetId, row, col]);
const endpoint = doc => ({ doc, element: { sheetCell: address(1) } });
export const spec = {
  id: "title-to-rollup", source: endpoint(source), target: endpoint(target), enabled: true, mode: "push", transform: "",
};
