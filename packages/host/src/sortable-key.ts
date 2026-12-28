import type { JsonText } from "./types.js";

export type SortableKeyAtom =
  | Readonly<{ kind: "str" | "entity"; value: string }>
  | Readonly<{ kind: "int"; value: string }>
  | Readonly<{ kind: "bool"; value: boolean }>;

const bias = 1n << 63n;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function invalid(): never {
  throw new TypeError("Invalid sortable key");
}

export function encodeSortableKey(atoms: readonly SortableKeyAtom[]): JsonText {
  let hex = "";
  const append = (byte: number) => { hex += byte.toString(16).padStart(2, "0"); };
  for (const { kind, value } of atoms) {
    switch (kind) {
      case "int": {
        if (typeof value !== "string" || !/^(0|-?[1-9][0-9]{0,18})$/.test(value)) invalid();
        const n = BigInt(value);
        if (String(n) !== value || n < -bias || n >= bias) invalid();
        hex += `02${(n + bias).toString(16).padStart(16, "0")}`;
        break;
      }
      case "bool":
        if (typeof value !== "boolean") invalid();
        hex += value ? "0301" : "0300";
        break;
      case "str":
      case "entity":
        if (typeof value !== "string" || !value.isWellFormed()) invalid();
        hex += kind === "str" ? "01" : "04";
        for (const byte of encoder.encode(value)) {
          if (byte === 0) hex += "00ff";
          else append(byte);
        }
        hex += "0000";
        break;
      default:
        invalid();
    }
  }
  return `"${hex}"`;
}

export function decodeSortableKey(key: JsonText): SortableKeyAtom[] {
  if (typeof key !== "string" || !/^"(?:[0-9a-f]{2})*"$/.test(key) || !key.endsWith('"')) invalid();
  let offset = 1;
  function read() {
    if (offset >= key.length - 1) invalid();
    const byte = Number.parseInt(key.slice(offset, offset + 2), 16);
    offset += 2;
    return byte;
  }
  const atoms: SortableKeyAtom[] = [];
  while (offset < key.length - 1) {
    const tag = read();
    switch (tag) {
      case 2: {
        let n = 0n;
        for (let i = 0; i < 8; i++) n = n * 256n + BigInt(read());
        atoms.push({ kind: "int", value: String(n - bias) });
        break;
      }
      case 3: {
        const byte = read();
        if (byte > 1) invalid();
        atoms.push({ kind: "bool", value: byte === 1 });
        break;
      }
      case 1:
      case 4: {
        const payload = [];
        for (;;) {
          const byte = read();
          if (byte === 0) {
            const escape = read();
            if (escape === 0) break;
            if (escape !== 255) invalid();
          }
          payload.push(byte);
        }
        atoms.push({ kind: tag === 1 ? "str" : "entity", value: decoder.decode(Uint8Array.from(payload)) });
        break;
      }
      default:
        invalid();
    }
  }
  return atoms;
}
