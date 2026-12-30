export { TrayError } from "./error.js";
export { openTray, defaultTrayContext } from "./runtime.js";
export type { Tray, TrayOptions } from "./runtime.js";
export { createMemoryCoordinator } from "./store.js";
export type { DocumentRecord, TrayCoordinator } from "./store.js";
export { createSheetAdapter } from "./adapters/sheet.js";
export { createSlidesAdapter } from "./adapters/slides.js";
export { createDocAdapter } from "./adapters/doc.js";
export { applyTransform } from "./transforms.js";
export {
  a1, addrOf, columnLetters, endpointOf, linkId, parseA1, parseColumn, resolveDecl, sanitizeId, sheetCell, slotElement,
  slotKeyOf,
} from "./endpoints.js";
export { fromSheetValue, scalarToSheetInput } from "./values.js";
export type {
  AdapterStore, Authorization, CellRef, CreateInit, DeliveryFailure, DurableEngine, EndpointDecl, EngineAdapter,
  EngineHandle, EngineKind, HostApply, LinkDecl, OpenedEngine, Settlement, SheetHandle, SlotHandle, StagedDelivery,
  TrayEvent, TraySubscription, TrayWasm, WasmSource,
} from "./types.js";
export type {
  Change, CutCheck, ElementRef, Endpoint, LinkRegistry, LinkSpec, Scalar,
} from "./types.js";
