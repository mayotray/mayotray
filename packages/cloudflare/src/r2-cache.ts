import { canonical } from "@mayotray/host";
import type { Doc, Tx } from "@mayotray/host";

export type ExportIdentity = { doc: Doc; tx: Tx; digest: string; format: string };

export interface ExportBucket {
  get(key: string): Promise<{ arrayBuffer(): Promise<ArrayBuffer> } | null>;
  put(key: string, bytes: ArrayBuffer): Promise<unknown>;
}

export async function exportCacheKey({ doc, tx, digest, format }: ExportIdentity): Promise<string> {
  const tuple = new TextEncoder().encode(canonical([doc, tx, digest, format]));
  const key = new Uint8Array(await crypto.subtle.digest("SHA-256", tuple));
  return `exports/v1/${Array.from(key, byte => byte.toString(16).padStart(2, "0")).join("")}`;
}

export async function readThroughExport(
  bucket: ExportBucket,
  identity: ExportIdentity,
  render: () => ArrayBuffer | Promise<ArrayBuffer>,
): Promise<ArrayBuffer> {
  const key = await exportCacheKey(identity);
  const hit = await bucket.get(key);
  if (hit) return hit.arrayBuffer();
  const bytes = await render();
  await bucket.put(key, bytes);
  return bytes;
}
