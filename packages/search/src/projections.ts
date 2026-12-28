import type { Document, Facet } from "./types.js";

export type ResolvedArtifact = {
  root: { title: string };
  nodes: readonly {
    title: string;
    blocks: readonly { kind: string; rows: readonly (readonly { text: string }[])[] }[];
  }[];
};

export function documentFromResolvedDoc(
  id: string,
  artifact: ResolvedArtifact,
  { tags = "", facets = [] }: { tags?: string; facets?: readonly Facet[] } = {},
): Document {
  return {
    id,
    title: artifact.root.title,
    body: artifact.nodes.flatMap(node => [
      node.title,
      ...node.blocks.flatMap(({ kind, rows }) => rows.map(row => row.map(part => part.text).join(kind === "table" ? " " : ""))),
    ]).join("\n"),
    tags,
    facets,
  };
}
