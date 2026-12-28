import { canonical } from "@mayotray/host";

export const context = { clockMs: "-1", seed: "9007199254740993", timeZone: "UTC", tzVersion: "2026e" };
export const source = '["tenant","sheet","source","incarnation-1"]';
export const twice = "=A1*2";
export const total = "=SUM(A1:B1)";
export const address = (col, row = 1) => ({ sheetId: 1, row, col });
export const set = (col, input, row = 1) => ({ op: "set", ...address(col, row), input });

export function number(n) {
  const bits = new DataView(new ArrayBuffer(8));
  bits.setFloat64(0, n);
  return ["number", bits.getBigUint64(0).toString(16).padStart(16, "0")];
}

export function equal(actual, expected) {
  const left = canonical(structuredClone(actual));
  const right = canonical(structuredClone(expected));
  if (left !== right) throw new Error(`Expected ${right.slice(0, 750)}; received ${left.slice(0, 750)}`);
}

export async function expectReject(promise, message) {
  try {
    await promise;
  } catch (error) {
    if (!String(error).includes(message)) throw error;
    return;
  }
  throw new Error(`Expected rejection: ${message}`);
}
