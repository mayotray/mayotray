import { canonical, HostError, parseCanonical, type AuthorizationContext } from "@mayotray/host";
import { engine, text } from "./log.js";
import type { SelectionKey, SelectionOptions } from "./types.js";

export function attribution(input: AuthorizationContext = {}): AuthorizationContext {
  try {
    const copy = parseCanonical(canonical(input)) as AuthorizationContext;
    const { origin, tool, onBehalfOf, relatedDocs, ...rest } = copy;
    if (Array.isArray(copy) || Object.keys(rest).length ||
        (origin !== undefined && !["sdk", "gateway", "link", "tray"].includes(origin)) ||
        (tool != null && (Object.keys(tool).length !== 2 || !text(tool.name, 512) ||
          !["inspect", "read", "export", "mutate"].includes(tool.mode))) ||
        (onBehalfOf !== undefined && !text(onBehalfOf, 512)) ||
        (relatedDocs !== undefined && (!Array.isArray(relatedDocs) || !relatedDocs.every(link =>
          text(link?.doc, 512) && (Object.keys(link).length === 1 ||
            (Object.keys(link).length === 2 && text(link.linkId, 512))))))) throw new TypeError();
    return copy;
  } catch (cause) {
    throw new HostError("InvalidRequest", { field: "authorizationContext" }, { cause });
  }
}

export function selectionAccess<Ref>(options: SelectionOptions<Ref>) {
  const { actor, authorize, authorizeOperation, authorizationContext } = options;
  if (!text(actor, 512) || (!authorize && !authorizeOperation) ||
      [authorize, authorizeOperation].some(check => check !== undefined && typeof check !== "function")) {
    throw new HostError("InvalidRequest", { field: "store.authorize", expected: "authorize or authorizeOperation" });
  }
  const bound = attribution(authorizationContext);
  return async function access(key: SelectionKey, op?: "define" | "refresh", phase: "request" | "commit" = "request",
    call: AuthorizationContext = {}) {
    if (op && [bound.tool, call.tool].some(tool => tool && tool.mode !== "mutate")) throw new HostError("Forbidden");
    const { doc, name } = key;
    const action = op ? "apply" as const : "read" as const;
    let allowed = false;
    try {
      const { origin = "sdk", tool = null, relatedDocs, onBehalfOf } = structuredClone({ ...bound, ...call });
      allowed = (!authorize || await authorize({ actor, doc, action }) === true) && (!authorizeOperation ||
        await authorizeOperation({
          actor, doc, action, engine, phase, effects: [op ? "write" : "read"], editOps: op ? [op] : [],
          resources: [{ doc, namespace: "mayotray.selection", key: canonical(name) }],
          scope: { kind: "listed", complete: true }, base: null, origin, tool,
          ...(relatedDocs?.length && { relatedDocs }),
          ...(onBehalfOf !== undefined && { onBehalfOf }),
        }) === true);
    } catch (cause) {
      throw new HostError("Forbidden", {}, { cause });
    }
    if (!allowed) throw new HostError("Forbidden");
  };
}
