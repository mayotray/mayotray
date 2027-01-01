import { fields, HostError } from "./brain.js";
import { canonical, parseCanonical } from "./canonical.js";
import type { DurableHostOptions } from "./commit.js";
import type {
  Action, AuthorizationContext, AuthorizationEffect, OperationAuthorization, BaseDiff, Doc, Kit, Patch,
} from "./types.js";

const effects: Record<Action, readonly AuthorizationEffect[]> = {
  head: ["read"], read: ["read"], changesSince: ["read"], seal: ["seal"], compact: ["compact"],
  create: ["write"], apply: ["write"], revertTo: ["write", "revert"], fork: ["write", "fork"],
};
const reads = new Set<Action>(["head", "read", "changesSince"]);
const origins = ["sdk", "gateway", "link", "tray"];
const modes = ["inspect", "read", "export", "mutate"];

// The record type makes a new host option a compile error until it is bound here.
const storeKeys = Object.keys({
  doc: true, actor: true, brain: true, kit: true, storage: true, engine: true, build: true, requireBuild: true,
  archive: true, resolveKit: true, tier: true, authorize: true, authorizeOperation: true, authorizationContext: true,
  sampleContext: true, sampleRecordedAtMs: true,
} satisfies Record<keyof DurableHostOptions<unknown, unknown, BaseDiff>, true>);

/** Copy store options for object spread. Services on a class prototype stay present and keep their receiver. */
export function bindStore<T extends object>(store: T): T {
  const bound = { ...store };
  for (const key of storeKeys) {
    const value: unknown = Reflect.get(store, key);
    if (value !== undefined) Reflect.set(bound, key, typeof value === "function" ? value.bind(store) : value);
  }
  return bound;
}

const text = (value: unknown) => typeof value === "string" && value.length > 0 && value.isWellFormed();

/** Attribution comes from trusted application code. Copy it once so later changes cannot alter a check. */
export function contextOf(input: AuthorizationContext = {}): AuthorizationContext {
  let context: AuthorizationContext | undefined;
  try {
    context = parseCanonical(canonical(input)) as AuthorizationContext;
  } catch { /* Report every malformed context the same way. */ }
  const { origin, tool, relatedDocs, onBehalfOf, ...rest } = context ?? { invalid: true };
  if (Array.isArray(context) || Object.keys(rest).length ||
      (origin !== undefined && !origins.includes(origin)) ||
      (tool != null && (!fields(tool, "name", "mode") || !text(tool.name) || !modes.includes(tool.mode))) ||
      (relatedDocs !== undefined && (!Array.isArray(relatedDocs) || !relatedDocs.every(link => text(link?.doc) &&
        (fields(link, "doc") || (fields(link, "doc", "linkId") && text(link.linkId)))))) ||
      (onBehalfOf !== undefined && !text(onBehalfOf))) {
    throw new HostError("InvalidRequest", { field: "authorizationContext" });
  }
  return context!;
}

function editOp(edit: unknown): unknown {
  if (!edit || typeof edit !== "object" || Array.isArray(edit)) return;
  const keys = Object.keys(edit);
  const key = ["op", "kind", "type", "action"].find(name => keys.includes(name));
  return key ? (edit as Record<string, unknown>)[key] : keys.length === 1 ? keys[0] : undefined;
}

/** Name each distinct edit operation. Report "unknown" so an allow-list cannot pass over an unnamed edit. */
export function editOpsOf<E>(kit: Pick<Kit<unknown, E, unknown>, "editOp">, edits: E[]): string[] {
  if (!Array.isArray(edits)) return [];
  return [...new Set(edits.map(edit => {
    let op: unknown;
    try { op = kit.editOp ? kit.editOp(edit) : editOp(edit); } catch { /* The engine rejects malformed edits. */ }
    return typeof op === "string" && op ? op : "unknown";
  }))];
}

/** List every changed row. Without a patch, a retained receipt can no longer prove which rows it touched. */
export function affected(doc: Doc, patch: Patch[] | undefined): Pick<OperationAuthorization, "resources" | "scope"> {
  if (!patch) return { resources: [{ doc }], scope: { kind: "listed", complete: false } };
  if (!patch.length) return { resources: [{ doc }], scope: { kind: "document" } };
  return {
    resources: patch.map(({ relation, key }) => ({ doc, namespace: relation, key })),
    scope: { kind: "listed", complete: true },
  };
}

type Detail = Partial<Pick<OperationAuthorization,
  "phase" | "editOps" | "resources" | "scope" | "base" | "relatedDocs" | "receiptDigest">>;

export function createAuthorizer({ actor, doc, engine, authorize, authorizeOperation, authorizationContext }: Pick<
  DurableHostOptions<never, never, BaseDiff>,
  "actor" | "doc" | "engine" | "authorize" | "authorizeOperation" | "authorizationContext">) {
  if ((!authorize && !authorizeOperation) ||
      [authorize, authorizeOperation].some(check => check !== undefined && typeof check !== "function")) {
    throw new HostError("InvalidRequest", { field: "store.authorize", expected: "authorize or authorizeOperation" });
  }
  const bound = contextOf(authorizationContext);

  return async function check(action: Action, target = doc, detail: Detail = {}, call: AuthorizationContext = {}) {
    if (!reads.has(action) && [bound.tool, call.tool].some(tool => tool && tool.mode !== "mutate")) {
      throw new HostError("Forbidden");
    }
    if (!authorizeOperation) {
      // Hosts with only the original hook keep its single check before the queue.
      if (detail.phase !== "commit" && await authorize!({ actor, doc: target, action }) !== true) {
        throw new HostError("Forbidden");
      }
      return;
    }
    const { origin = "sdk", tool = null, relatedDocs = [], onBehalfOf } = structuredClone({ ...bound, ...call });
    const related = [...detail.relatedDocs ?? [], ...relatedDocs];
    let allowed: boolean;
    try {
      allowed = (!authorize || await authorize({ actor, doc: target, action }) === true) && await authorizeOperation({
        phase: "request", editOps: [], resources: [{ doc: target }], scope: { kind: "document" }, base: null,
        ...detail,
        actor, doc: target, action, engine, origin, tool,
        effects: action === "fork" && target === doc ? ["read", "fork"] : [...effects[action]],
        ...(related.length && { relatedDocs: related }),
        ...(onBehalfOf !== undefined && { onBehalfOf }),
      }) === true;
    } catch (cause) {
      throw new HostError("Forbidden", {}, { cause });
    }
    if (!allowed) throw new HostError("Forbidden");
  };
}
