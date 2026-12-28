import type { Addr, Cell, Snapshot } from "@mayotray/sheet";
import { requireInput, type Options, type Report } from "./contract.js";

function coord(input: string) {
  const m = /^\$?([a-z]{1,3})\$?([1-9]\d{0,6})$/i.exec(input);
  if (!m) return;
  const col = [...m[1]!.toUpperCase()].reduce((n, c) => 26 * n + c.charCodeAt(0) - 64, 0);
  const row = Number(m[2]);
  if (col <= 16384 && row <= 1048576) return { row, col };
}

function nameOf(token: string) {
  return token.replace(/^'(.*)'$/, "$1").replaceAll("''", "'").toUpperCase();
}

export function address(state: Snapshot, input: string): Addr {
  const bang = input.lastIndexOf("!");
  const tab = bang < 0 ? state.sheets[0] : state.sheets.find(s => s.name.toUpperCase() === nameOf(input.slice(0, bang)));
  const point = coord(input.slice(bang + 1));
  requireInput(tab && point, "Expected A1 or Sheet!A1 on an existing sheet");
  return { sheetId: tab.sheetId, ...point };
}

export function formatter(state: Snapshot) {
  const tabs = new Map(state.sheets.map(({ sheetId, name }) => [sheetId,
    /^[a-z0-9_.]+$/i.test(name) ? name : `'${name.replaceAll("'", "''")}'`]));
  return ({ sheetId, row, col }: Addr) => {
    let letters = "";
    for (let c = col; c; c = Math.floor((c - 1) / 26)) letters = String.fromCharCode(65 + (c - 1) % 26) + letters;
    return `${tabs.get(sheetId)}!${letters}${row}`;
  };
}

export function walk(state: Snapshot, args: Options): Omit<Report, "digest"> {
  const trace = args.verb === "trace";
  const ref = formatter(state);
  const start = ref(address(state, args.target!));
  const tabs = new Map(state.sheets.map(s => [s.name.toUpperCase(), s.sheetId]));
  const names = new Map(state.names.map(n => [n.name.toUpperCase(), n.formula]));
  const cells = new Map(state.cells.map(c => [ref(c), c]));
  const edges = new Map<string, Set<string>>();
  const uncertain = new Set<string>();
  let budget = 100_000;

  function dependencies(cell: Cell) {
    const result = new Set<string>();
    if (cell.anchor) result.add(ref(cell.anchor));
    if (cell.kind !== "formula") return result;
    const pending = [cell.input];
    const expanded = new Set<string>();
    while (pending.length) {
      const formula = pending.pop()!;
      const token = /"(?:[^"]|"")*"|(?:('(?:[^']|'')+'|[\p{L}\d_.]+)!)?([\p{L}_$][\p{L}\d_.$]*)(?:\s*:\s*(\$?[a-z]{1,3}\$?\d+))?|\d+(?:\.\d*)?(?:E[+-]?\d+)?/giu;
      for (const m of formula.matchAll(token)) {
        if (!m[2]) continue;
        requireInput(--budget >= 0, "Reference work limit exceeded");
        const word = m[2].toUpperCase();
        if (/^\s*\(/.test(formula.slice(m.index + m[0].length))) {
          if (["INDIRECT", "OFFSET", "LET", "LAMBDA"].includes(word)) uncertain.add(ref(cell));
          continue;
        }
        if (!m[1] && names.has(word)) {
          if (!expanded.has(word)) pending.push(names.get(word)!);
          expanded.add(word);
          continue;
        }
        const sheetId = m[1] ? tabs.get(nameOf(m[1])) : cell.sheetId;
        const a = coord(word);
        const b = m[3] ? coord(m[3]) : a;
        if (!sheetId || !a || !b) continue;
        budget -= (Math.abs(a.row - b.row) + 1) * (Math.abs(a.col - b.col) + 1);
        requireInput(budget >= 0, "Reference work limit exceeded");
        for (let row = Math.min(a.row, b.row); row <= Math.max(a.row, b.row); row++) {
          for (let col = Math.min(a.col, b.col); col <= Math.max(a.col, b.col); col++) {
            result.add(ref({ sheetId, row, col }));
          }
        }
      }
    }
    return result;
  }

  if (!trace) for (const [key, cell] of cells) {
    for (const input of dependencies(cell)) {
      if (!edges.has(input)) edges.set(input, new Set());
      edges.get(input)!.add(key);
    }
  }
  const queue = [{ cell: start, distance: 0, from: null as string | null }];
  const seen = new Set([start]);
  const items = [];
  let omitted = 0;
  for (const visit of queue) {
    const { cell: key, distance } = visit;
    const cell = cells.get(key);
    if (trace && cell) edges.set(key, dependencies(cell));
    const next = edges.get(key) ?? new Set<string>();
    for (const target of next) {
      if (seen.has(target)) continue;
      seen.add(target);
      queue.push({ cell: target, distance: distance + 1, from: key });
    }
    if (!trace && distance === 0) continue;
    if ((trace || args.explicitDepth) && distance > args.depth) { omitted++; continue; }
    items.push({ ...visit, input: cell?.input ?? null, value: cell?.value ?? ["blank"],
      ...(trace && { dependencies: [...next] }) });
  }
  return { summary: `sheet · static ${args.verb} ${start}`, items, omitted,
    counts: { direct: edges.get(start)?.size ?? 0 },
    ...(uncertain.size && { losses: [{ reason: "Dynamic or scoped references are approximate", cells: uncertain.size }] }) };
}
