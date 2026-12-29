import { labelWidth } from "./labels.js";
import type { DiagramState, Point, Rect } from "./types.js";

function escapeText(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;").replaceAll("'", "&apos;");
}

function text(label: string, x: number, y: number, anchor = "middle"): string {
  return `<text x="${x}" y="${y}" text-anchor="${anchor}" dominant-baseline="central" ` +
    `textLength="${labelWidth(label)}" lengthAdjust="spacingAndGlyphs" xml:space="preserve">${escapeText(label)}</text>`;
}

function centered(label: string, box: Rect): string {
  return text(label, box.x + box.width / 2, box.y + box.height / 2);
}

function entity(entityId: string | null): string {
  return entityId === null ? "" : ` data-entity-id="${entityId}"`;
}

function arrow(previous: Point, tip: Point): string {
  const dx = Math.sign(tip.x - previous.x);
  const dy = Math.sign(tip.y - previous.y);
  if (Math.abs(dx) + Math.abs(dy) !== 1) throw new TypeError("Expected an orthogonal arrow");
  const x = tip.x - dx * 10;
  const y = tip.y - dy * 10;
  return `<polygon points="${tip.x},${tip.y} ${x - dy * 5},${y + dx * 5} ${x + dy * 5},${y - dx * 5}"/>`;
}

export function renderSvg({ nodes, edges, groups }: DiagramState): string {
  let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
  function include(x: number, y: number): void {
    if (!Number.isSafeInteger(x) || !Number.isSafeInteger(y)) throw new TypeError("Invalid diagram coordinate");
    left = Math.min(left, x);
    top = Math.min(top, y);
    right = Math.max(right, x);
    bottom = Math.max(bottom, y);
  }
  function rect({ x, y, width, height }: Rect): string {
    if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0) {
      throw new TypeError("Invalid diagram box");
    }
    include(x, y);
    include(x + width, y + height);
    return `x="${x}" y="${y}" width="${width}" height="${height}"`;
  }

  const layers: string[] = [];
  for (const group of groups) {
    const box = group.box;
    layers.push(`<g data-group-id="${group.groupId}" fill="#12645f" font-weight="600">`,
      `<rect ${rect(box)} rx="8" fill="#eff8f6" stroke="#98c6bf" stroke-width="1.5"/>`,
      text(group.label, box.x + 16, box.y + 16, "start"), `</g>`);
  }
  for (const edge of edges) {
    const path = edge.points;
    if (!Array.isArray(path) || path.length < 2 || path.length > 16 ||
        (edge.label ? !edge.labelBox : edge.labelBox !== null)) {
      throw new TypeError("Invalid measured edge");
    }
    const points: string[] = [];
    for (const { x, y } of path) {
      include(x, y);
      points.push(`${x},${y}`);
    }
    layers.push(`<g data-edge-id="${edge.edgeId}" data-from="${edge.from}" data-to="${edge.to}"${entity(edge.entityId)} fill="#49647b">`,
      `<polyline points="${points.join(" ")}" fill="none" stroke="#49647b" stroke-width="2" stroke-linejoin="round"/>`,
      arrow(path.at(-2)!, path.at(-1)!), `</g>`);
  }
  for (const node of nodes) {
    layers.push(`<g data-node-id="${node.nodeId}"${entity(node.entityId)} fill="#152f48" font-weight="600">`,
      `<rect ${rect(node.box)} rx="8" fill="#fff" stroke="#365671" stroke-width="1.5"/>`,
      centered(node.label, node.box), `</g>`);
  }
  for (const edge of edges) {
    if (edge.labelBox) {
      layers.push(`<g data-label-for="${edge.edgeId}" fill="#324f69">`,
        `<rect ${rect(edge.labelBox)} rx="6" fill="#f7fafc" stroke="#bdcedc"/>`,
        centered(edge.label, edge.labelBox), `</g>`);
    }
  }
  if (!nodes.length) include(0, 0);
  const width = right - left + 48;
  const height = bottom - top + 48;
  const viewBox = `${left - 24} ${top - 24} ${width} ${height}`;
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="${viewBox}" ` +
      `font-family="ui-monospace, monospace" font-size="14" role="img">`,
    `<title>Diagram (nodes: ${nodes.length}, edges: ${edges.length}, groups: ${groups.length})</title>`,
    ...layers, `</svg>`,
  ].join("\n");
}
