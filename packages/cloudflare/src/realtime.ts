import { HostError } from "@mayotray/host";
import type { BrainPort, Decision, Doc, Entry, Patch, Revision, StorageAdapter, Tx } from "@mayotray/host";
import { sameRevision, validRevision } from "./revision.js";

export type PatchFrame = {
  type: "patch";
  tx: Tx;
  revision: Revision;
  rows: Omit<Patch, "before">[];
};
export type CatchUp = { head: Revision; patches: PatchFrame[] };
export type CommittedPatch = { base: Revision | null; frame: PatchFrame };

function patchFrame(entry: Entry): PatchFrame {
  return {
    type: "patch", tx: entry.revision.tx, revision: entry.revision,
    rows: entry.patch.map(({ relation, key, after }) => ({ relation, key, after })),
  };
}

export function committedPatch(entry: Entry, decision: Decision): CommittedPatch | null {
  return decision.kind === "committed" ? { base: entry.base, frame: patchFrame(entry) } : null;
}

const maxWindow = 128;

export async function verifiedCatchUp(
  storage: Pick<StorageAdapter, "head" | "range" | "floor">,
  brain: Pick<BrainPort, "verify">,
  doc: Doc,
  after: Revision,
  limit = maxWindow,
): Promise<CatchUp> {
  if (!validRevision(after) || !Number.isSafeInteger(limit) || limit < 0 || limit > maxWindow) {
    throw new HostError("InvalidRequest");
  }
  const head = await storage.head(doc);
  if (!validRevision(head)) throw new HostError("ResyncRequired");
  const count = BigInt(head.tx) - BigInt(after.tx);
  if (count < 0n || count > BigInt(limit)) throw new HostError("ResyncRequired", { head });
  let entries: Entry[] = [];
  if (count > 0n) {
    const floor = await storage.floor?.(doc) ?? "0";
    if (BigInt(after.tx) < BigInt(floor)) throw new HostError("ResyncRequired", { head });
    try {
      entries = await storage.range(doc, after.tx, head.tx);
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "BelowFloor") {
        throw new HostError("ResyncRequired", { head });
      }
      throw error;
    }
  }
  if (BigInt(entries.length) !== count || entries.some(entry => !validRevision(entry.base) || !validRevision(entry.revision))) {
    throw new HostError("CorruptHistory");
  }
  const links = entries.map(entry => ({ base: entry.base!, revision: entry.revision }));
  const known = links[0]?.base ?? head;
  if (brain.verify({ start: known, links, end: head }).tx !== head.tx) throw new HostError("CorruptHistory");
  if (!sameRevision(known, after)) throw new HostError("ResyncRequired", { head });
  return { head, patches: entries.map(patchFrame) };
}

interface HibernatingSocket {
  readonly readyState: number;
  send(message: string): void;
  close(code?: number, reason?: string): void;
  serializeAttachment(value: unknown): void;
  deserializeAttachment(): unknown;
}

interface HibernatingContext<Socket> {
  acceptWebSocket(socket: Socket, tags?: string[]): void;
  getWebSockets(tag?: string): Socket[];
}

const socketTag = "mayotray-patches-v1";
const open = 1;

export class PatchRoom<Socket extends HibernatingSocket> {
  #tail: Promise<unknown> = Promise.resolve();

  constructor(private readonly ctx: HibernatingContext<Socket>, private readonly doc: Doc) {}

  #ordered<T>(task: () => Promise<T>): Promise<T> {
    const run = this.#tail.then(task);
    this.#tail = run.then(() => {}, () => {});
    return run;
  }

  connect(socket: Socket, after: Revision, read: (after: Revision) => Promise<CatchUp>): Promise<void> {
    return this.#ordered(async () => {
      const { head, patches } = await read(after);
      this.ctx.acceptWebSocket(socket, [socketTag]);
      try {
        for (const patch of patches) socket.send(JSON.stringify(patch));
        socket.send(JSON.stringify({ type: "ready", revision: head }));
        socket.serializeAttachment({ doc: this.doc, sent: head });
      } catch (error) {
        this.#disconnect(socket);
        throw error;
      }
    });
  }

  commit<T>(mutate: () => Promise<{ result: T; patch: CommittedPatch | null }>): Promise<T> {
    return this.#ordered(async () => {
      const { result, patch } = await mutate();
      if (patch) this.#broadcast(patch);
      return result;
    });
  }

  #disconnect(socket: Socket): void {
    try {
      socket.close(1012, "Reconnect from last applied revision");
    } catch {}
  }

  #broadcast({ base, frame }: CommittedPatch): void {
    const message = JSON.stringify(frame);
    for (const socket of this.ctx.getWebSockets(socketTag)) {
      if (socket.readyState !== open) continue;
      try {
        const attachment = socket.deserializeAttachment() as { doc?: unknown; sent?: unknown } | null;
        if (attachment?.doc !== this.doc) continue;
        if (!validRevision(attachment.sent) || !sameRevision(attachment.sent, base)) {
          this.#disconnect(socket);
          continue;
        }
        socket.send(message);
        socket.serializeAttachment({ doc: this.doc, sent: frame.revision });
      } catch {
        this.#disconnect(socket);
      }
    }
  }
}
