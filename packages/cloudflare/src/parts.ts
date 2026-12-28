import { HostError } from "@mayotray/host";

export type Part = { part: number; part_count: number; body: ArrayBuffer };

const partSize = 256 * 1024;
const encoder = new TextEncoder();

export function corrupt(): never {
  throw new HostError("CorruptHistory");
}

export function split(text: string): ArrayBuffer[] {
  const bytes = encoder.encode(text);
  const parts: ArrayBuffer[] = [];
  for (let start = 0; start < bytes.length; start += partSize) {
    parts.push(bytes.slice(start, start + partSize).buffer);
  }
  return parts;
}

export function checkPart(part: Part, index: number, count: number): void {
  if (part.part !== index || part.part_count !== count || !(part.body instanceof ArrayBuffer) ||
      part.body.byteLength < 1 || part.body.byteLength > partSize ||
      (index < count - 1 && part.body.byteLength !== partSize)) corrupt();
}

export function decodeText(parts: Part[]): string {
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let text = "";
  if (!parts.length) corrupt();
  try {
    for (const [index, part] of parts.entries()) {
      checkPart(part, index, parts.length);
      text += decoder.decode(part.body, { stream: index < parts.length - 1 });
    }
    return text;
  } catch {
    return corrupt();
  }
}
