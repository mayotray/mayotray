export { TrayError } from "./error.js";
export { openTray, defaultTrayContext } from "./runtime.js";
export type { Tray, TrayOptions, LinkOptions } from "./runtime.js";
export type { NamedSelections, SelectionChange, SelectionKey, SelectionLog, SelectionRule, SelectionRunner, SelectionVersion } from "./selections.js";
export { defaultDeliveryPolicy, mergePolicy } from "./policies.js";
export type { DeliveryAction, DeliveryPolicy, LinkActions, ValueExpectation } from "./policies.js";
export { emptyOverlay, overlayOf } from "./overlay.js";
export type { TrayOverlay, LastGood, BindingPolicy, DeliveryDecision, PolicyResult } from "./overlay.js";
export type { HandlerErrorSink, HandlerEvent, HandlerFilter, TrayHandler } from "./handlers.js";
export { createMemoryCoordinator } from "./store.js";
export type { CoordinatorSnapshot, DocumentRecord, PendingSetup, Transition, TrayCoordinator } from "./store.js";
export { createSheetAdapter } from "./adapters/sheet.js";
export { createSlidesAdapter } from "./adapters/slides.js";
export { createDocAdapter } from "./adapters/doc.js";
export { applyTransform, parseTransform, transformKind } from "./transforms.js";
export {
  a1, addrOf, columnLetters, endpointOf, linkId, parseA1, parseColumn, resolveDecl, sanitizeId, sheetCell, slotElement,
  slotKeyOf,
} from "./endpoints.js";
export { coerceForExpectation, fromSheetValue, scalarToSheetInput } from "./values.js";
export { isSheetHandle, isSlotHandle } from "./types.js";
export type {
  AdapterStore, Authorization, CellRef, CreateInit, DeliveryFailure, DependencyProjection, DurableEngine, EndpointDecl, EngineAdapter,
  EngineHandle, EngineKind, HostApply, LinkDecl, OpenedEngine, PublicationProfile, Settlement, SheetHandle, SlotHandle, StagedDelivery,
  TrayEvent, TrayStatus, TraySubscription, TrayWasm, WasmSource, SlotExpectation, TargetHints,
} from "./types.js";
export type { FailureClass } from "./failures.js";
export type {
  Change, CutCheck, ElementRef, Endpoint, LinkRegistry, LinkSpec, Scalar,
} from "./types.js";
