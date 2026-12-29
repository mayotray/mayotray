import { rowId, scalar } from "./protocol.js";
import type { Cell, Row, Scalar } from "./types.js";

export function rowFromLink(id: string, values: readonly Scalar[]): Row {
  if (!rowId(id)) throw new TypeError("Invalid row id");
  return { id, values: rowToLink(values) };
}

export function rowToLink(values: readonly Cell[]): Scalar[] {
  if (!Array.isArray(values)) throw new TypeError("Expected row values");
  return Array.from(values, value => {
    if (!scalar(value)) throw new TypeError("Expected a lossless Link scalar");
    return { ...value };
  });
}
