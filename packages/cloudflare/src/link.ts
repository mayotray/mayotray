import { createLink } from "@mayotray/link";
import type { LinkClient, LinkRegistry, LinkSpec, SourceHead, StaleTarget, WasmSource } from "@mayotray/link";

export type {
  AppliedDelivery as LinkApplied,
  Change as LinkChange,
  Delivery as LinkDelivery,
  ElementRef as LinkElement,
  Endpoint as LinkEndpoint,
  LinkRegistry,
  LinkSpec,
  RetryState as LinkRetry,
  SearchEvent,
  StaleTarget as StaleLink,
} from "@mayotray/link";

export interface LinkPort extends Omit<LinkClient, "add" | "staleTargets"> {
  add(input: { state: LinkRegistry; link: LinkSpec }): LinkRegistry;
  staleTargets(input: { state: LinkRegistry; sourceHeads: readonly SourceHead[] }): StaleTarget[];
}

export function createWasmLinkPort(options: { wasm: WasmSource }): LinkPort;
export function createWasmLinkPort(module: WebAssembly.Module): LinkPort;
export function createWasmLinkPort(source: WebAssembly.Module | { wasm: WasmSource }): LinkPort {
  const link = createLink("wasm" in source ? source : { wasm: source });
  return {
    ...link,
    add: ({ state, link: spec }) => link.add(state, spec),
    staleTargets: ({ state, sourceHeads }) => link.staleTargets(state, sourceHeads),
  };
}
