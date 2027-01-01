import type { Finding, FindingSeverity } from "@mayotray/host";
import { canonical, findingIdentity } from "@mayotray/host";
import { causedBy, looping, runCaused, type Cause } from "./causes.js";
import { TrayError } from "./error.js";
import type { Tray } from "./runtime.js";
import type { DeliveryFailure, Frozen, TrayEvent, TrayStatus } from "./types.js";

export type HandlerEvent =
  | { type: "findingRaised"; finding: Finding }
  | { type: "findingCleared"; finding: Finding }
  | { type: "deliveryFailed"; failure: DeliveryFailure }
  | { type: "valueStale"; linkId: string }
  | { type: "settled"; status: TrayStatus };

export type HandlerFilter = {
  types?: readonly HandlerEvent["type"][];
  codes?: readonly string[];
  severities?: readonly FindingSeverity[];
  docs?: readonly string[];
  linkIds?: readonly string[];
};

/** `tray` attributes its edits to this handler, so feedback between handlers stays bounded on every platform. */
export type TrayHandler = (event: Frozen<HandlerEvent>, tray: Tray) => void | Promise<void>;
export type HandlerErrorSink = (error: unknown, event: Frozen<HandlerEvent | TrayEvent>) => void | Promise<void>;
export type HandlerEntry = { filter: HandlerFilter; handler: TrayHandler };

export function freeze<T>(value: T): T {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const item of Object.values(value)) freeze(item);
  return value;
}

export function immutable<T>(input: T): T {
  return freeze(structuredClone(input));
}

export async function handlerError(sink: HandlerErrorSink | undefined, error: unknown, event: HandlerEvent | TrayEvent,
  cause: Cause) {
  if (sink && !looping(cause, sink)) {
    try {
      await runCaused(causedBy(cause, sink), () => sink(error, immutable(event)));
      return;
    } catch (cause) {
      console.error("Tray error sink failed", cause);
    }
  }
  console.error(`Tray ${event.type} handler failed`, error);
}

export function diffFindings(previous: readonly Finding[], next: readonly Finding[]): HandlerEvent[] {
  const key = (item: Finding) => canonical([findingIdentity(item), item.severity, item.code]);
  const before = new Map(previous.map(item => [key(item), item]));
  const after = new Map(next.map(item => [key(item), item]));
  const events: HandlerEvent[] = [];
  for (const [id, finding] of after) {
    if (!before.has(id)) events.push({ type: "findingRaised", finding });
  }
  for (const [id, finding] of before) {
    if (!after.has(id)) events.push({ type: "findingCleared", finding });
  }
  return events;
}

export function matchesFilter(filter: HandlerFilter, event: HandlerEvent): boolean {
  if (filter.types && !filter.types.includes(event.type)) return false;
  const finding = "finding" in event ? event.finding : undefined;
  const code = event.type === "deliveryFailed" ? event.failure.code : finding?.code;
  const linkId = event.type === "deliveryFailed" ? event.failure.linkId
    : event.type === "valueStale" ? event.linkId : finding?.via?.at(-1)?.linkId;
  const matches = (values: readonly string[] | undefined, field?: string) =>
    values === undefined || (field !== undefined && values.includes(field));
  return matches(filter.docs, finding?.origin.doc) && matches(filter.codes, code) &&
    matches(filter.severities, finding?.severity) && matches(filter.linkIds, linkId);
}

export function copyFilter(filter: HandlerFilter) {
  if (!filter || typeof filter !== "object" || Array.isArray(filter) ||
      Object.entries(filter).some(([key, values]) =>
        !["types", "codes", "severities", "docs", "linkIds"].includes(key) ||
        !Array.isArray(values) || values.some(value => typeof value !== "string"))) {
    throw new TrayError("InvalidRequest", { field: "filter" });
  }
  return immutable(filter);
}

export async function dispatchHandlers(
  handlers: ReadonlySet<HandlerEntry>,
  events: readonly HandlerEvent[],
  cause: Cause,
  attributed: (cause: Cause) => Tray,
  sink?: HandlerErrorSink,
) {
  const entries = [...handlers];
  const stopped = new Set<object>();
  for (const event of events) {
    for (const entry of entries) {
      if (!handlers.has(entry) || !matchesFilter(entry.filter, event)) continue;
      if (looping(cause, entry)) {
        if (!stopped.has(entry)) void handlerError(sink, new TrayError("HandlerLoop"), event, cause);
        stopped.add(entry);
        continue;
      }
      const nested = causedBy(cause, entry);
      try {
        await runCaused(nested, () => entry.handler(immutable(event), attributed(nested)));
      } catch (error) {
        await handlerError(sink, error, event, cause);
      }
    }
  }
}
