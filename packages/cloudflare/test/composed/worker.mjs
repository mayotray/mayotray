import { DurableObject, RpcTarget } from "cloudflare:workers";
import { facetDocuments, readThroughExport, routedStorage } from "@mayotray/cloudflare";
import { drainOutbox } from "@mayotray/cloudflare/outbox";
import { PatchRoom, verifiedCatchUp } from "@mayotray/cloudflare/realtime";
import { canonical } from "@mayotray/host";
import { createBrainPort } from "@mayotray/sheet";
import board from "./board.txt";
import link from "./link.wasm";
import sheet from "./sheet.wasm";
import { context, source, spec, target } from "./model.mjs";
import { assertRpcSurface } from "../workerd/rpc-surface.mjs";

class Barrier extends RpcTarget {
  constructor(signal) { super(); this.signal = signal; }
  committed() { this.signal(); }
}

async function report(operation) {
  try {
    return await operation();
  } catch (error) {
    if (error.code) return { code: error.code, cause: error.cause?.message ?? null };
    throw error;
  }
}

export class Supervisor extends DurableObject {
  boot = crypto.randomUUID();
  room = new PatchRoom(this.ctx, source);
  boards = facetDocuments({
    facets: this.ctx.facets, loader: this.env.LOADER, codeId: "board-v1", className: "Board",
    code: () => ({
      compatibilityDate: "2026-12-23",
      mainModule: "board.js",
      modules: { "board.js": board, "link.wasm": link, "sheet.wasm": sheet },
    }),
  });

  #board(doc) { return this.boards.getByName(doc); }

  async #abort(doc, stale, before) {
    this.ctx.facets.abort(doc, new Error("fixture crash seam"));
    const staleError = await stale.identity().then(() => null, error => error.message);
    const after = await this.#board(doc).identity();
    return { before, after, staleError };
  }

  async #interrupt(doc, operation) {
    const stale = this.#board(doc);
    const before = await stale.identity();
    const committed = Promise.withResolvers();
    const inFlight = operation(stale, new Barrier(committed.resolve))
      .then(() => null, error => error.message);
    await Promise.race([committed.promise, inFlight.then(error => { throw Error(`RPC ended before barrier: ${error}`); })]);
    const reopened = await this.#abort(doc, stale, before);
    return { ...reopened, inFlightError: await inFlight };
  }

  #edit(command, options = {}) {
    return this.room.commit(async () => {
      const editOptions = { targetBase: await this.#board(target).head(target), ...options };
      if (options.crash) {
        const result = await this.#interrupt(source, (facet, barrier) => facet.mutate(source, "apply", command, editOptions, barrier));
        return { result, patch: null };
      }
      return this.#board(source).mutate(source, "apply", command, editOptions);
    });
  }

  async #action(op, { which = source, command, options, delivery, receipt, after, limit, query, id, link, observation, members }) {
    const board = this.#board(which);
    const src = this.#board(source);
    const dst = this.#board(target);
    switch (op) {
      case "init":
        await dst.mutate(target, "create", { requestId: "create", ctx: context });
        await src.mutate(source, "create", { requestId: "create", ctx: context });
        await src.register(spec);
        return src.state(source);
      case "edit": return this.#edit(command, options);
      case "revert": return this.room.commit(() => src.mutate(source, "revertTo", command));
      case "target-edit": return (await dst.mutate(target, "apply", command)).result;
      case "deliver": return dst.receive(delivery);
      case "crash-target": return this.#interrupt(target, (facet, barrier) => facet.receive(delivery, barrier));
      case "drain":
        return drainOutbox({
          pending: limit => src.pending(source, limit),
          acknowledge: receipt => src.acknowledge(source, receipt),
        }, delivery => dst.receive(delivery), limit);
      case "ack": return src.acknowledge(source, receipt);
      case "rebase": return src.rebase(source, id, options);
      case "register": await src.register(link); return true;
      case "observe": return src.observe(source, observation);
      case "cut": return src.cut(source, members);
      case "pending": return src.pending(source);
      case "cursor": return src.cursor(source);
      case "lag": return src.lag(source);
      case "gap": return src.gap(source, await dst.head(target));
      case "abort": return this.#abort(which, board, await board.identity());
      case "receipt": return board.receipt(which, id);
      case "state": return board.state(which);
      case "activity": return board.activity();
      case "search": return board.search(which, query);
      case "image": return board.image(which);
      case "damage-search": await board.damageSearch(which); return true;
      case "rebuild": return board.rebuild(which);
      case "catchup": return board.catchUp(which, after, limit);
      case "catchup-compacting": {
        const storage = routedStorage(() => ({
          head: doc => board.head(doc),
          floor: doc => board.floor(doc),
          range: async (doc, from, through) => {
            await board.compactHead(doc);
            return board.range(doc, from, through);
          },
        }));
        return verifiedCatchUp(storage, createBrainPort(sheet), which, after);
      }
      case "boot": return this.boot;
      case "export": {
        const { head, rows } = await board.state(which);
        let rendered = false;
        const bytes = await readThroughExport(this.env.EXPORTS, { doc: which, ...head, format: "json" }, () => {
          rendered = true;
          return new TextEncoder().encode(canonical(rows)).buffer;
        });
        return { rendered, data: new TextDecoder().decode(bytes) };
      }
      default: throw Error(`Unknown action ${op}`);
    }
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (request.headers.get("Upgrade") === "websocket") {
      const after = JSON.parse(url.searchParams.get("after"));
      const { 0: client, 1: server } = new WebSocketPair();
      await this.room.connect(server, after, revision => this.#board(source).catchUp(source, revision));
      return new Response(null, { status: 101, webSocket: client });
    }
    const input = await request.json();
    return Response.json(await report(() => this.#action(url.pathname.slice(1), input)));
  }

  async webSocketMessage(socket, message) {
    const result = await report(() => this.#edit(JSON.parse(message)));
    socket.send(JSON.stringify({ type: "result", boot: this.boot, result }));
  }

  webSocketClose(socket) { socket.close(); }
}

assertRpcSurface(Barrier, ["committed"]);
assertRpcSurface(Supervisor, ["fetch", "webSocketMessage", "webSocketClose"]);

export default {
  fetch(request, env) { return env.BOARD_SUPERVISORS.getByName("pipeline-and-rollup").fetch(request); },
};
