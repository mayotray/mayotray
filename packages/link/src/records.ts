import { HostError, linkRecords, type LinkRecord as RegistryRecord, type RecordModel, type RecordState } from "@mayotray/host";
import type { AckObservedInput, DeliveryRecord, Dependency, LinkClient, LinkCursor, LinkRegistry, LinkSpec } from "./index.js";

type LinkRecord = RegistryRecord<LinkSpec, LinkCursor>;
export type LinkState = RecordState<LinkRecord>;

function assemble(records: ReadonlyMap<string, LinkRecord>): LinkRegistry {
  const links: LinkSpec[] = [], cursors: LinkCursor[] = [];
  for (const [key, record] of records) {
    if (!Number.isSafeInteger(record.index) || record.index < 0 || record.index >= records.size) {
      throw new HostError("InvalidRegistry");
    }
    const i = record.index;
    if (record.kind === "link" && key === "link/" + record.link.id && !links[i]) links[i] = record.link;
    else if (record.kind === "cursor" && key === "cursor/" + record.cursor.linkId && !cursors[i]) cursors[i] = record.cursor;
    else throw new HostError("InvalidRegistry");
  }
  if (links.length + cursors.length !== records.size) throw new HostError("InvalidRegistry");
  return { schema: 1, links, cursors };
}

/** Historical evidence only. Reading or copying this document never installs links or sends deliveries. */
export function registryAt(state: LinkState): LinkRegistry {
  return structuredClone(assemble(new Map(Object.entries(state.records))));
}

export type LinkEdit =
  | { op: "add"; links: LinkSpec[]; dependencies?: Dependency[] }
  | { op: "remove"; linkId: string }
  | { op: "setEnabled"; linkId: string; enabled: boolean; dependencies?: Dependency[] }
  | { op: "recordDeliveries"; deliveries: DeliveryRecord[] }
  | ({ op: "ackObserved" } & Omit<AckObservedInput, "state">);

/** A pure model for the shared host. Rewinding live delivery cursors could repeat external effects. */
export function linkModel(client: LinkClient): RecordModel<LinkRecord, LinkEdit> {
  return {
    engine: "mayotray.link/1", build: "@mayotray/link@0.3.0", allowRevert: false,
    initial: () => new Map(),
    edit(records, edit) {
      const state = assemble(records);
      let registry: LinkRegistry;
      switch (edit.op) {
        case "add": registry = client.add(state, edit.links, edit.dependencies); break;
        case "remove": registry = client.remove(state, edit.linkId); break;
        case "setEnabled":
          registry = client.setEnabled(state, edit.linkId, edit.enabled, edit.dependencies);
          break;
        case "recordDeliveries": registry = client.recordDeliveries({ state, deliveries: edit.deliveries }); break;
        case "ackObserved":
          registry = client.ackObserved({ state, linkId: edit.linkId, sourceRev: edit.sourceRev,
            changes: edit.changes, gap: edit.gap ?? false });
          break;
        default: throw new HostError("InvalidRequest");
      }
      records.clear();
      for (const [key, value] of linkRecords(registry)) records.set(key, value);
    },
    validate(records) { client.validate(assemble(records)); },
  };
}
