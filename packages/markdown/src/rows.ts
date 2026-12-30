import { canonical, HostError, parseCanonical, type Row } from "@mayotray/host";
import { metadata, snapshot } from "./protocol.js";
import type { Snapshot } from "./types.js";

const row = (relation: string, key: unknown, value: unknown): Row => ({
  relation, key: canonical(key), body: canonical(value),
});
const indexed = (relation: string, items: readonly unknown[]) => items.map((item, i) => row(relation, i, item));

export function toRows({ markdown, frontmatter, sections, tasks, links, ...meta }: Snapshot): Row[] {
  return [
    row("meta", [], meta),
    row("document", [], markdown),
    ...Object.keys(frontmatter).sort().map(key => row("frontmatter", key, frontmatter[key])),
    ...indexed("section", sections),
    ...indexed("task", tasks),
    ...indexed("link", links),
  ];
}

function stored(condition: unknown): asserts condition {
  if (!condition) throw new HostError("CorruptHistory");
}

export function fromRows(rows: Row[]): Snapshot {
  let meta: unknown, markdown: unknown;
  const frontmatter = new Map<string, unknown>();
  const lists = { section: new Map<string, unknown>(), task: new Map<string, unknown>(), link: new Map<string, unknown>() };
  for (const { relation, key, body } of rows) {
    const value = parseCanonical(body);
    if (relation === "meta") {
      stored(meta === undefined && key === "[]");
      meta = value;
    } else if (relation === "document") {
      stored(markdown === undefined && key === "[]" && typeof value === "string");
      markdown = value;
    } else if (relation === "frontmatter") {
      const name = parseCanonical(key);
      stored(typeof name === "string" && !frontmatter.has(name));
      frontmatter.set(name, value);
    } else {
      stored(relation === "section" || relation === "task" || relation === "link");
      stored(!lists[relation].has(key));
      lists[relation].set(key, value);
    }
  }
  const ordered = (items: Map<string, unknown>) => Array.from({ length: items.size }, (_, i) => items.get(String(i)));
  stored(metadata(meta));
  const state = {
    ...meta, markdown, frontmatter: Object.fromEntries(frontmatter),
    sections: ordered(lists.section), tasks: ordered(lists.task), links: ordered(lists.link),
  };
  stored(snapshot(state));
  return state;
}
