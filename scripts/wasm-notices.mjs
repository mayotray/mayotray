import { copyFileSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
export const bloodManifest = id => `blood/${id.replaceAll(".", "_")}/package.blood`;
export const sheetNotice = "blood/mayotray_sheet/NOTICE";
export const runtimeNotice = "blood/NOTICE-runtime";
export const zoneNotices = {
  "NOTICE-sheet-zone-data": "blood/mayotray_sheet/zone-data/NOTICE",
  "NOTICE-calendar-zone-data": "blood/mayotray_calendar/zone-data/NOTICE",
};

export function productionDeps(manifest) {
  const deps = /(?:^|[{\s])deps\s*:\s*\[([\s\S]*?)\]/.exec(manifest.replace(/\/\/[^\n]*/g, ""))?.[1] ?? "";
  return [...deps.matchAll(/\bDep\s*\{([^}]+)\}/g)].map(([, fields]) => ({
    name: /\bname\s*:\s*"([^"]+)"/.exec(fields)?.[1],
    upstream: /\bsource\s*:\s*\.Blood\b/.test(fields),
  }));
}

export function bloodClosure(ids, read) {
  const local = new Set();
  const upstream = new Set();
  function visit(id) {
    if (local.has(id)) return;
    local.add(id);
    for (const dep of productionDeps(read(bloodManifest(id)))) {
      if (dep.upstream) upstream.add(dep.name);
      else visit(dep.name);
    }
  }
  ids.forEach(visit);
  return { local, upstream };
}

export function zoneNotice(ids, local) {
  if (local.has("mayotray.sheet")) return "NOTICE-sheet-zone-data";
  if (ids.includes("mayotray.calendar_wasm")) return "NOTICE-calendar-zone-data";
}

export function copyWasmNotices(output, ids, local) {
  copyFileSync(join(root, runtimeNotice), join(output, "NOTICE-runtime"));
  const zone = zoneNotice(ids, local);
  if (zone) copyFileSync(join(root, zoneNotices[zone]), join(output, "NOTICE-tzdata"));
}
