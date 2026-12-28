#!/usr/bin/env python3
"""Freeze v1 fixtures from a pinned referee, without running a mayotray candidate."""

import argparse
import hashlib
import itertools
import json
import math
import os
from pathlib import Path
import re
import shutil
import struct
import subprocess
import sys
import tempfile
from collections import defaultdict

HERE = Path(__file__).resolve().parent
REF_URL = "https://github.com/IntentionalitySoftware/chiselkit-sheet"
REF_SHA = "d82a8a791e327e404055edc72307a8a3f981c4e6"
ORACLE_SHA = "4a720464316d49ab6f00dd0365c59e8f79db8cf5"
INVENTORY_SHA = "cdf18b93889328d9c29516037d3b5d122873536898e18773eb36f658e280fb9b"
PRISTINE_SHA = "7afc164e0d8e695e5e8f921510d36c39d1b8edba0099d86f0fbeeedb1f6bd1e5"
SEED = 49158621578
TIERS = ("tier0_calc", "tier1_table", "tier2_finance", "tier3_full")
INSTALLED = range(len(TIERS))
BLANK = ["blank"]


def wire(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False)


def sha(blob):
    return hashlib.sha256(blob).hexdigest()


def cmd(*args, cwd=None, input=None):
    return subprocess.check_output(args, cwd=cwd, input=input, text=True, encoding="utf-8").strip()


def replace_once(text, needle, replacement):
    assert text.count(needle) == 1, needle
    return text.replace(needle, replacement)


def verify(ref):
    assert cmd("git", "rev-parse", "HEAD", cwd=ref) == REF_SHA
    assert cmd("git", "rev-parse", "--is-shallow-repository", cwd=ref) == "true"
    inventory = (ref / "scripts/oracle.sha256").read_bytes()
    assert sha(inventory) == INVENTORY_SHA
    entries = dict(line.split("  ", 1)[::-1] for line in inventory.decode().splitlines())
    paths = [p for p in (ref / "oracle").rglob("*") if p.is_file()]
    assert len(paths) == len(entries) == 1068 and not any(p.is_symlink() for p in paths)
    assert {p.relative_to(ref).as_posix(): sha(p.read_bytes()) for p in paths} == entries
    assert ORACLE_SHA in (ref / "oracle/PINNED").read_text()


def archive(ref, work):
    with tempfile.TemporaryFile() as tar:
        subprocess.run(["git", "archive", REF_SHA], cwd=ref, stdout=tar, check=True)
        tar.seek(0)
        subprocess.run(["tar", "xf", "-"], cwd=work, stdin=tar, check=True)


def versions():
    result = {
        "rustc": cmd("rustc", "--version").split()[1],
        "cargo": cmd("cargo", "--version").split()[1],
        "wasmBindgen": cmd("wasm-bindgen", "--version").split()[1],
        "node": cmd("node", "--version").removeprefix("v"),
        "nodeIcu": cmd("node", "-p", "process.versions.icu"),
        "nodeTz": cmd("node", "-p", "process.versions.tz"),
        "python": cmd("python3", "--version").split()[1],
    }
    assert tuple(result.values()) == ("1.99.0", "1.99.0", "0.2.129", "24.22.3", "78.3", "2026e", "3.12.3"), result
    return result


def observe(source):
    """Read committed shapes, links and formula flags in both scratch runners."""
    path = source / "tests/m5/wasm/oracle/src/lib.rs"
    body = path.read_text()
    body = replace_once(body, "    batches: Vec<Batch>,",
                        "    #[serde(default)]\n    names: Vec<(String, String)>,\n    batches: Vec<Batch>,")
    body = replace_once(body, "    for batch in req.batches {",
                        '''    for (name, formula) in req.names {
        model.new_defined_name(ironcalc_base::DefinedNameEntry::new(&name, &formula)).unwrap();
    }
    for batch in req.batches {''')
    body = replace_once(body, '    let mut rule = register::Cancellation::default();',
                        '''    let raw = serde_json::from_str::<Value>(request).unwrap()["raw"] == true;
    let mut rule = register::Cancellation::new(!raw);''')
    body = replace_once(body, "                    rule.set_input(",
                        "                    rule.set_input_with(")
    body = replace_once(body, "row, col, &input)", "row, col, &input, !raw)")
    layout = '''    use ironcalc_base::types::Cell;
    let mut layout = std::collections::BTreeMap::new();
    for p in model.get_all_cells() {
        let id = sheets[p.index as usize].0;
        let sheet = &model.workbook.worksheets[p.index as usize];
        let cell = sheet.sheet_data.cell(p.row, p.column).unwrap();
        let kind = match &*cell {
            Cell::SpillCell { a: (row, col), .. } => json!(["child", *row, *col]),
            Cell::ArrayFormula { r: (width, height), .. } => json!(["array", *height, *width]),
            Cell::CellFormula { .. } => json!(["formula"]),
            _ => continue,
        };
        layout.insert((id, p.row, p.column), json!([id, p.row, p.column, kind]));
    }
'''
    body = replace_once(body, '    json!({"sheets": sheets, "cells": cells.into_values().collect::<Vec<_>>()}).to_string()',
                        layout + '''    json!({"sheets": sheets, "cells": cells.into_values().collect::<Vec<_>>(),
           "layout": layout.into_values().collect::<Vec<_>>()}).to_string()''')
    path.write_text(body)
    path = source / "crates/diff-harness/m5/referee/src/main.rs"
    body = replace_once(path.read_text(), '    json!({"sheets":sheets,"cells":cells})',
                        '    let model = &m;\n' + layout +
                        '    json!({"sheets":sheets,"cells":cells,"layout":layout.into_values().collect::<Vec<_>>()})')
    path.write_text(body)


def cargo(source, target_dir, crate, *, release=True, target=None, locked=True):
    args = ["cargo", "build", "--manifest-path", source / crate / "Cargo.toml", "--target-dir", target_dir]
    args += ["--locked"] if locked else ["--offline"]
    if release:
        args.append("--release")
    if target:
        args.extend(["--target", target])
    subprocess.run(args, check=True, cwd=source)


class Referees:
    def __init__(self, source, target_dir):
        cargo(source, target_dir, "crates/diff-harness/m5/referee")
        self.referee = target_dir / "release/m5-referee"
        self.runner = source / "tests/m5/wasm/oracle.mjs"
        target = "wasm32-unknown-unknown"
        cargo(source, target_dir, "tests/m5/wasm/oracle", target=target)
        glue = source / "glue"
        subprocess.run(["wasm-bindgen", "--target", "web", "--out-dir", glue,
                        target_dir / target / "release/m5_upstream_wasm.wasm"], check=True)
        (glue / "package.json").write_text('{"type":"module"}\n')
        self.js = glue / "m5_upstream_wasm.js"

    def evaluate(self, requests, *, native=False):
        runner = [self.referee, "oracle"] if native else ["node", self.runner, self.js, "--jsonl"]
        lines = cmd(*runner, input="".join(wire(r) + "\n" for r in requests)).splitlines()
        assert len(lines) == len(requests)
        return list(map(json.loads, lines))


def proptest(exe, args, count):
    rows = [json.loads(line) for line in cmd(exe, *args, input="ok\n" * count).splitlines()]
    assert len(rows) == count
    return rows


def pos(a):
    return dict(zip(("sheetId", "row", "col"), a, strict=True))


def address(edit):
    return edit["sheet_id"], edit["row"], edit["col"]


def context(batch):
    return dict(clockMs=str(batch["clock_ms"]), seed=str(batch["seed"]), timeZone="UTC", tzVersion="2026e")


def edit(raw):
    if raw["op"] == "add_sheet":
        return dict(op="addSheet", sheetId=raw["sheet_id"], name=raw["name"])
    assert raw["op"] == "set"
    return dict(op="set", **pos(address(raw)), input=raw["input"])


def success(**value):
    return dict(v=1, ok=True, value=value)


def refuse(code, **details):
    return dict(v=1, ok=False, code=code, details=details)


def fnv(raw):
    if not raw or raw[0] != "=":
        return None
    h = 0xcbf29ce484222325
    for b in raw.encode("utf-8"):
        h = ((h ^ b) * 0x100000001b3) & ((1 << 64) - 1)
    return f"{h:016x}"


def cellmap(observation):
    values = {}
    for c in observation["cells"]:
        a = address(c)
        assert a not in values, a
        values[a] = c["value"]
    return values


def observed_cells(observation, authored, singletons):
    values = cellmap(observation)
    layout = {}
    for sid, row, col, typ in observation["layout"]:
        a = sid, row, col
        assert a not in layout, a
        layout[a] = typ
    cells = {}
    rectangles = {}
    for a in sorted(authored.keys() | values.keys() | layout.keys()):
        raw = authored.get(a)
        value = values.get(a, BLANK)
        kind, *args = layout.get(a, ("literal",))
        anchor = None
        if kind == "child":
            assert raw is None, a
            anchor = pos((a[0], *args))
            kind = "spill"
        elif raw is None:
            assert value == BLANK and kind == "literal", (a, layout.get(a), value)
            continue
        else:
            assert a in values, (a, raw, "authored cell absent from oracle")
            if kind == "array":
                h, w = args
                if (h, w) != (1, 1) or a in singletons:
                    rectangles[a] = dict(**pos(a), height=h, width=w)
            kind = "formula" if raw.startswith("=") or kind != "literal" else "literal"
        cells[a] = dict(**pos(a), input=raw, kind=kind, value=value, anchor=anchor)
    assert singletons <= rectangles.keys()
    expected_children = {}
    for (sid, r, c), spill in rectangles.items():
        for row in range(r, r + spill["height"]):
            for col in range(c, c + spill["width"]):
                if (row, col) != (r, c):
                    a = sid, row, col
                    assert a not in expected_children
                    expected_children[a] = pos((sid, r, c))
    assert {a: c["anchor"] for a, c in cells.items() if c["anchor"]} == expected_children
    return cells, list(rectangles.values())


def derive_diff(previous, current, before, after, touched):
    def value(cells, a):
        return cells[a]["value"] if a in cells else BLANK

    def change(a):
        return dict(**pos(a), before=value(before, a), after=value(after, a),
                    formulaHash=fnv(after[a]["input"] if a in after else None))

    changed = [change(a) for a in sorted(touched)]
    dependents = [change(a) for a in sorted((before.keys() | after.keys()) - touched)
                  if value(before, a) != value(after, a)]
    return dict(v=1, baseTx=previous["tx"], tx=current["tx"], changedInputs=changed,
                recomputedDependents=dependents, sheetsBefore=previous["sheets"],
                sheetsAfter=current["sheets"], namesBefore=previous["names"], namesAfter=current["names"])


def case(id_, batches, *, tier=None, min_tier=None, refuses=None, rulings=None, singletons=None, names=(), **tags):
    assert (tier is None) != (min_tier is None)
    return dict(id=id_, **({"tier": tier} if tier is not None else {"minTier": min_tier}), **tags,
                batches=batches, refuses=refuses or {}, rulings=rulings or {}, singletons=singletons or {}, names=names)


def oracle_request(spec, accepted):
    if spec["id"].startswith(("random", "entropy/")):
        # M5 uses keyed draws, not pristine's ambient RNG. The draw referee
        # supplies operands; both pristine targets evaluate arithmetic and spills.
        from rules import draw

        def cut(op):
            if op["op"] == "add_sheet":
                return op
            draws = (draw(accepted[-1]["seed"], len(accepted), address(op), k) for k in range(1, 5))
            raw = op["input"]
            if raw == "=RANDARRAY(2,2)":
                raw = "={" + "{},{};{},{}".format(*draws) + "}"
            elif bounds := re.fullmatch(r"=RANDBETWEEN\((-?\d+),(\d+)\)", raw):
                lo, hi = map(int, bounds.groups())
                raw = str(math.floor(lo + next(draws) * (hi + 1 - lo)))
            else:
                raw = raw.replace("IF(FALSE,RAND(),0)", "0")
                raw = re.sub(r"RAND\(\)", lambda _: repr(next(draws)), raw)
            assert "RAND" not in raw
            return dict(op, input=raw)

        assert all(not b["ops"] for b in accepted[1:])
        accepted = [dict(accepted[-1], ops=list(map(cut, accepted[0]["ops"])))]
    return wire(dict(batches=accepted, names=spec["names"]))


def freeze_cases(cases, referees):
    # Replay only accepted batches. A refusal is independently tested as a no-op:
    # neither target has seen the rejected batch at the following prefix.
    requests = {}
    for spec in cases:
        accepted = []
        for i, b in enumerate(spec["batches"]):
            if i not in spec["refuses"]:
                accepted.append(b)
                if i not in spec["rulings"]:
                    q = oracle_request(spec, accepted)
                    requests[q] = json.loads(q)
    if not requests:
        return [freeze(spec, {}) for spec in cases]
    wasm = dict(zip(requests, referees.evaluate(requests.values()), strict=True))
    native = dict(zip(requests, referees.evaluate(requests.values(), native=True), strict=True))
    # tiers.py uses pinned ICU, not native chrono-tz, for named zones on
    # both targets. Copy only the clock cells, never the rest of a response.
    for q, request in requests.items():
        clocks = {address(op) for b in request["batches"] for op in b["ops"]
                  if re.match(r'^=(NOW|TODAY)\("', op.get("input", ""), re.I)}
        if clocks:
            values = cellmap(wasm[q])
            for c in native[q]["cells"]:
                if address(c) in clocks:
                    c["value"] = values[address(c)]
    frozen = []
    for spec in cases:
        row = freeze(spec, wasm)
        peer = freeze(spec, native)
        for guest, host in zip(row["prefixes"], peer["prefixes"], strict=True):
            if guest["expected"] != host["expected"]:
                assert spec.get("tier", spec.get("minTier")) in (2, 3), spec["id"]
                guest["nativeExpected"] = host["expected"]
        frozen.append(row)
    return frozen


def freeze(spec, observations):
    assert spec["batches"]
    names = [dict(name=name, formula=formula) for name, formula in sorted(spec["names"])]
    genesis_ctx = context(spec["batches"][0])
    sheets = [dict(sheetId=1, name="Sheet1")]
    state = dict(schema=1, engine="mayotray.sheet/1", tx="0", calcTx="0", ctx=genesis_ctx,
                 locale="en", dateSystem="1900", sheets=sheets[:], names=names, cells=[], spills=[])
    initial = dict(request=dict(v=1, op="init", names=names, ctx=genesis_ctx), resp=success(state=state))
    authored, cells, accepted, prefixes = {}, {}, [], []
    cycles = []
    for i, b in enumerate(spec["batches"]):
        ctx = context(b)
        request = dict(v=1, op="apply", baseTx=state["tx"], ctx=ctx, edits=list(map(edit, b["ops"])))
        if i in spec["refuses"]:
            resp = spec["refuses"][i]
        else:
            accepted.append(b)
            touched = set()
            for raw in b["ops"]:
                if raw["op"] == "add_sheet":
                    sheets.append(dict(sheetId=raw["sheet_id"], name=raw["name"]))
                    continue
                a = address(raw)
                touched.add(a)
                if raw["input"]:
                    authored[a] = raw["input"]
                else:
                    authored.pop(a, None)
            tx = str(len(accepted))
            if i in spec["rulings"]:
                values, groups = spec["rulings"][i]
                assert set(authored) == {a for a, v in values.items() if v != BLANK or a in authored}, spec["id"]
                next_cells = {a: dict(**pos(a), input=raw, anchor=None,
                                      kind="formula" if raw.startswith("=") else "literal", value=values[a])
                              for a, raw in sorted(authored.items())}
                spills = []
                cycles = [[pos(a) for a in group] for group in groups]
            else:
                observed = observations[oracle_request(spec, accepted)]
                assert observed["sheets"] == [[s["sheetId"], s["name"]] for s in sheets], spec["id"]
                next_cells, spills = observed_cells(observed, authored, spec["singletons"].get(i, set()))
            next_state = dict(state, tx=tx, calcTx=tx, ctx=ctx, sheets=sheets[:],
                              cells=list(next_cells.values()), spills=spills)
            resp = success(state=next_state, diff=derive_diff(state, next_state, cells, next_cells, touched))
            state, cells = next_state, next_cells
        prefixes.append(dict(request=request, expected=dict(resp=resp, headTx=state["tx"],
                                                            integrity=success(cycles=cycles))))
    return dict({k: v for k, v in spec.items() if k not in ("batches", "refuses", "rulings", "singletons", "names")},
                initial=initial, prefixes=prefixes)


def group_prefixes(rows):
    histories = {}
    for label, tier, request in rows:
        id_ = re.split(r"[:/](?=\d+$)", label)[0]
        if id_ not in histories:
            histories[id_] = case(id_, request["batches"], min_tier=tier, sourceCases=[])
        spec = histories[id_]
        batches = request["batches"]
        assert tier == spec["minTier"] and batches[:len(spec["batches"])] == spec["batches"]
        spec["batches"] = batches
        spec["sourceCases"].append(label)
    return list(histories.values())


def refinement(tiers, referees):
    referee = referees.referee
    names = json.loads(cmd(referee, "catalog"))
    required = {name: 0 if name in tiers.CALC else 1 if name in tiers.TABLE
                else 2 if financial or name in ("LET", "LAMBDA") else 3 for name, financial in names}
    levels = [sorted(n for n in required if required[n] <= tier) for tier in INSTALLED]
    assert len(names) == len(required) == 497
    assert [len(level) for level in levels] == [6, 48, 105, 497]
    assert set(levels[2]) == tiers.ARGS.keys() - {"NOW", "TODAY", "INFO"}

    def scenario(tier, name, x, y, shape, offset, *, id_, forced=False, sample=None):
        minimum = required[name]
        refusals = {} if minimum <= tier else {
            1: refuse("CapabilityNotInstalled", requiredTier=TIERS[minimum], editIndex=2)}
        return case(id_, tiers.scenario(name, x, y, shape, offset, forced=forced)["batches"],
                    tier=tier, refuses=refusals, function=name, sample=sample)

    registration = [scenario(t, n, -90, 35, 0, 7, id_=f"registration/{t}/{n}", forced=True)
                    for t in INSTALLED for n in levels[3]]
    generated = []
    for t, index, x, y, shape, offset in proptest(referee, ["campaign", "64", str(SEED)], 256):
        options = levels[t] if shape % 2 == 0 else levels[3]
        sample = [index, x, y, shape, offset]
        generated.append(scenario(t, options[index % len(options)], x, y, shape, offset,
                                  id_=f"refinement/{t}/{len(generated) % 64}", sample=sample))
    # A fallback scalar and a real 1x1 result both have a stored 1x1
    # extent. Ask TYPE about the expression, not a reference to the result.
    probes = []
    for spec in registration + generated:
        if spec["tier"] == 3:
            for i in (1, 2):
                batches = json.loads(wire(spec["batches"][:i+1]))
                call = batches[1]["ops"][2]
                call["input"] = "=TYPE(" + call["input"][1:] + ")"
                probes.append((spec, i, address(call), dict(batches=batches)))
    queries = [q for _, _, _, q in probes]
    for (spec, i, a, _), guest, host in zip(probes, referees.evaluate(queries),
                                            referees.evaluate(queries, native=True), strict=True):
        is_array = cellmap(guest)[a] == number(64)
        assert is_array == (cellmap(host)[a] == number(64)), spec["id"]
        if is_array:
            spec["singletons"][i] = {a}
    frozen = freeze_cases(registration, referees)
    for row in frozen:
        if required[row["function"]] < 3 and row["prefixes"][1]["expected"]["resp"]["ok"]:
            last = row["prefixes"][-1]["expected"]["resp"]["value"]["state"]["cells"]
            assert next(c for c in last if (c["sheetId"], c["row"], c["col"]) == (1, 12, 5))["value"][0] != "error"
    catalog = [dict(name=n, minTier=required[n]) for n in levels[3]]
    return catalog, frozen, freeze_cases(generated, referees)


def pack_cycle(cases, id_, **tags):
    last = cases[-1]
    batches = last.request["batches"]
    assert not last.request.get("names")
    rulings, refusals = {}, {}
    for c in cases:
        prefix = c.request["batches"]
        assert c.tier == last.tier and prefix == batches[:len(prefix)]
        rulings[len(prefix) - 1] = c.values, c.groups
        for i in c.errors:
            refusals[i] = refuse("FormulaNestingExceeded", editIndex=len(batches[i]["ops"]) - 1)
    assert set(rulings) | set(refusals) == set(range(len(batches))), id_
    return case(id_, batches, min_tier=last.tier, rulings=rulings, refuses=refusals, **tags)


def verify_graph_cuts(graphs, referees):
    from rules import CIRC, SENTINEL, SHEET, batch, deep, executed_members, op

    requests, checks = [], []
    for spec in graphs:
        sheets, writes = [SHEET], {}
        for i, edits in enumerate(spec["batches"]):
            for edit_ in edits["ops"]:
                if edit_["op"] == "add_sheet":
                    sheets.append((edit_["sheet_id"], edit_["name"]))
                else:
                    writes[address(edit_)] = edit_["input"]
            pinned = deep(executed_members, writes, sheets)
            cut = {**writes, **{a: "=M5Sentinel!$A$1" for a in pinned}, SENTINEL: "=A1"}
            tabs = [dict(op="add_sheet", sheet_id=sid, name=name)
                    for sid, name in [*sheets[1:], (SENTINEL[0], "M5Sentinel")]]
            requests.append(dict(batches=[batch(tabs + [op(a, raw) for a, raw in cut.items()])]))
            checks.append((spec["id"], i, spec["rulings"][i][0]))
    for native in (False, True):
        for row, (id_, i, expected) in zip(referees.evaluate(requests, native=native), checks, strict=True):
            actual = cellmap(row)
            assert actual.pop(SENTINEL) == CIRC and actual == expected, (id_, i, native)


def cycles(source, target_dir):
    sys.path.insert(0, str(source / "tests/m5/cycles"))
    import corpus as cycle
    import f2
    from rules import SHEET, addr, num, CIRC

    m3 = "crates/diff-harness/m3/oracle"
    # M3 has no upstream lockfile. Seed its resolver with the pinned M5 native
    # lock and resolve offline; no newer compatible crate can be fetched.
    lock = source / m3 / "Cargo.lock"
    shutil.copyfile(source / "crates/diff-harness/m5/referee/Cargo.lock", lock)
    cargo(source, target_dir, m3, release=False, locked=False)
    assert sha(lock.read_bytes()) == "d60b08fd6bc509bbe86bf841ba6ee3daf63199ceeb56f1e7e93d33d64359cf02"
    stock = target_dir / "debug/m3-oracle"
    cargo(source, target_dir, "tests/m5/cycles/property")
    exe = target_dir / "release/m5-cycle-property"

    def history(label, tier, writes):
        return [cycle.book(stock, label, [SHEET], [cycle.at(s) for s in writes[:i]],
                           tier=tier)[0] for i in range(1, len(writes) + 1)]

    caught = history("member-pin", 1, [{"A1": "=IF(FALSE,A1,7)", "B1": "=IFERROR(A1,42)"},
                                       {"A1": "=IFERROR(A1,7)"}, {"A1": "=IF(FALSE,A1,7)"},
                                       {"A1": "=7"}])
    assert [c.groups for c in caught] == [[(addr("A1"),)]] * 3 + [[]]
    assert [c.values[addr("A1")] for c in caught] == [num(7), CIRC, num(7), num(7)]
    assert [c.values[addr("B1")] for c in caught] == [num(7), num(42), num(7), num(7)]
    fixed = [pack_cycle(caught, "member-pin"),
             *(pack_cycle(h, h[0].label.rsplit("/", 1)[0]) for h in f2.journals(stock))]
    for n in (1, 42, 64, 151, 1023):
        writes = {f"A{i}": f"=A{i+1}" for i in range(1, n + 1)}
        writes.update({f"A{n+1}": "=IF(FALSE,A1,7)", "C1": "=A1+1", "D1": "=IF(FALSE,A1,11)"})
        ring = history(f"ring/{n+1}", 0, [writes, {f"A{n+1}": "=IF(TRUE,A1,7)"}])
        assert [len(c.groups[0]) for c in ring] == [n+1, n+1]
        assert [c.values[addr("C1")] for c in ring] == [num(8), CIRC]
        fixed.append(pack_cycle(ring, f"ring/{n+1}"))
    histories = defaultdict(list)
    for c in cycle.dynamic_histories(stock):
        histories[re.sub(r"/tx\d+$", "", c.label)].append(c)
    fixed.extend(pack_cycle(rows, label) for label, rows in histories.items())
    fixed.extend(pack_cycle([c], c.label) for c in f2.mention_cases(stock) if c.tier == 3)
    fixed.sort(key=lambda c: c["minTier"] == 3)
    generated = []
    for i, sample in enumerate(proptest(exe, [str(SEED), "64"], 64)):
        rows = cycle.generated(stock, sample)
        for tier in INSTALLED:
            switches = list(itertools.islice(rows, 3))
            assert [r.tier for r in switches] == [tier] * 3
            generated.append(pack_cycle(switches, f"graph/{tier}/{i}", sample=sample))
    generated.sort(key=lambda c: c["minTier"] == 3)
    depth = defaultdict(list)
    for c in cycle.depth(stock):
        depth[c.label.split("/")[1]].append(c)
    return fixed, generated, [pack_cycle(rows, f"depth/{label}") for label, rows in depth.items()], sha(lock.read_bytes())


def number(n):
    return ["number", struct.pack(">d", n).hex()]


def entropy_cases(target_dir, referees):
    from corpus import entropy

    histories = defaultdict(list)
    for c in entropy(target_dir / "debug/m3-oracle"):
        histories[re.sub(r"/tx\d+$", "", c.label)].append(c)
    specs = []
    for label, rows in histories.items():
        last = rows[-1]
        batches = last.request["batches"]
        refuses = {i: refuse("FormulaNestingExceeded", editIndex=len(batches[i]["ops"]) - 1)
                   for i in last.errors}
        specs.append(case(label, batches, min_tier=3, refuses=refuses))
    frozen = freeze_cases(specs, referees)
    for row in frozen:
        for c in histories[row["id"]]:
            prefix = row["prefixes"][len(c.request["batches"]) - 1]
            assert "nativeExpected" not in prefix
            cells = prefix["expected"]["resp"]["value"]["state"]["cells"]
            assert {(x["sheetId"], x["row"], x["col"]): x["value"] for x in cells} == c.values
    return frozen


def wasm_cases(rows, special, referees):
    stock = referees.evaluate([q for _, _, q in rows])
    # The published digest is defined by gate.py, which hashes default Python
    # JSON spacing and sorted keys, without the added structural observations.
    pristine = [{k: row[k] for k in ("sheets", "cells")} for row in stock]
    assert len(pristine) == 38 and sha(json.dumps(pristine, sort_keys=True).encode()) == PRISTINE_SHA
    cases = group_prefixes(rows)
    for id_, tier, request in special:
        batches = request["batches"]
        failures, rulings = {}, {}
        if id_.startswith("scc"):
            members = sorted(address(op) for op in batches[0]["ops"] if op["col"] != 3)
            values = {a: ["error", "#CIRC!"] for a in members}
            rulings[0] = ({**values, (1, 1, 3): number(99)}, [members])
        elif id_ in ("masked-static", "masked-dynamic"):
            groups = [[(1, 1, 1)]] if id_ == "masked-static" else []
            rulings[0] = ({(1, 1, 1): ["error", "#CIRC!"], (1, 1, 2): number(42)}, groups)
        elif id_ == "masked-inactive":
            rulings[0] = ({(1, 1, 1): number(7), (1, 1, 2): number(7)}, [])
        elif id_ in ("random0", "random1"):
            assert len(batches) == 1
        else:
            assert id_ == "nest65", id_
            failures[1] = refuse("FormulaNestingExceeded", editIndex=1)
        cases.append(case(id_, batches, min_tier=tier, refuses=failures, rulings=rulings, sourceCases=[id_]))
    cases.sort(key=lambda c: c["minTier"] == 3)
    assert [sum(len(c["sourceCases"]) for c in cases if c["minTier"] <= t) for t in INSTALLED] == [41, 45, 46, 56]
    return freeze_cases(cases, referees)


def dag_cases(books, referees):
    rows = []
    for row in books(SEED):
        label, request = row["name"], row["request"]
        if label.startswith(("controls/", "amortization/")):
            rows.append((label, 2, request))
        if label.startswith("spill-tabs-"):
            rows.append((label, 1, request))
        if label.startswith("dag-"):
            rows.append((label, 1, request))
            # A T0 variant of the same larger-row-only graph: expand just
            # ABS(ref) into its elementary IF expression, preserving edges.
            t0 = json.loads(wire(request))
            for batch in t0["batches"]:
                for op in batch["ops"]:
                    op["input"] = re.sub(r"ABS\((A\d+)\)", r"IF(\1<0,-\1,\1)", op["input"])
            rows.append(("t0-" + label, 0, t0))
    cases = group_prefixes(rows)
    for spec in cases:
        if spec["id"].startswith("spill-tabs-"):
            # Cell D1 is SORT(UNIQUE(...)); its third result is a known
            # 1x1 array after all six inputs become 5. The upstream cell
            # stores (1,1) for both successful singleton arrays and scalars.
            spec["singletons"][2] = {(7, 1, 4)}
    return freeze_cases(cases, referees)


def cancellation_cases(source, batch, cell, referees):
    sys.path.insert(0, str(source / "tests/m9"))
    from cancellation import CASES, WIRED
    from register_check import address as a1_address

    specs, checks = [], []
    for i, (label, inputs, expected, fires) in enumerate([*CASES, (
            "unregistered final subtraction", {"A1": WIRED}, {"A1": [number(0)]}, True)]):
        writes = [cell(*a1_address(a), text) for a, text in sorted(inputs.items())]
        tier = 1 if any("ABS(" in s for s in inputs.values()) else 0
        singleton = {(1, 1, 1)} if label.startswith("1x1 array") else set()
        spec = case(f"cancel/{i}", [batch(writes)], min_tier=tier, singletons={0: singleton}, label=label)
        specs.append(spec)
        checks.append((expected, fires))
    signed = [batch([cell(1, 1, "=-0"), cell(2, 1, "=0"), cell(3, 1, "=(0.1+0.2-0.3)"),
                     cell(4, 1, "=1*(0.1+0.2-0.3)"), cell(5, 1, "=-(-0)"), cell(6, 1, "=0.1+0.2")])]
    specs.append(case("cancel/signed", signed, min_tier=0))
    result = freeze_cases(specs, referees)
    raw = referees.evaluate([dict(batches=c["batches"], raw=True) for c in specs[:-1]])
    for row, before, (expected, fires) in zip(result[:-1], raw, checks, strict=True):
        got = { (c["sheetId"], c["row"], c["col"]): c["value"]
                for c in row["prefixes"][0]["expected"]["resp"]["value"]["state"]["cells"]}
        for a, want in expected.items():
            address_ = (1, *a1_address(a))
            assert got[address_] == want[0], (row["label"], address_, got[address_], want)
        assert (cellmap(before)[1, 1, 1] != got[1, 1, 1]) == fires, row["label"]
    return result


def admission_cases(batch, cell, referees):
    def capability(tier, edit_index):
        return refuse("CapabilityNotInstalled", requiredTier=TIERS[tier], editIndex=edit_index)

    cases = [
        case("admit/dead-first-lexical-t0", [
            batch([cell(1, 1, "2"), cell(1, 2, "=A1*2")]),
            batch([cell(1, 1, "3"), cell(1, 2, "=IF(FALSE,_xlfn.XLOOKUP(1,A1,A1)+NOW(),0)"),
                   cell(1, 2, "=0")]),
            batch([cell(1, 1, "4")])], tier=0, refuses={1: capability(1, 1)}),
        case("admit/dead-first-lexical-t1", [
            batch([cell(1, 1, "2"), cell(1, 2, "=A1*2")]),
            batch([cell(1, 1, "3"), cell(1, 2, "=IF(FALSE,NPV(0.1,A1)+NOW(),0)"),
                   cell(1, 2, "=0")]),
            batch([cell(1, 1, "4")])], tier=1, refuses={1: capability(2, 1)}),
        case("admit/dead-first-lexical-t2", [
            batch([cell(1, 1, "2"), cell(1, 2, "=LET(v,A1,v*2)")]),
            batch([cell(1, 1, "3"), cell(1, 2, "=IF(FALSE,NPV(0.1,A1)+_xlfn.NOW(),0)"),
                   cell(1, 2, "=0")]),
            batch([cell(1, 1, "4")])], tier=2, refuses={1: capability(3, 1)}),
        case("admit/ordered-paste", [
            batch([cell(12, 5, "=-ABS(-4)"), cell(12, 6, "=sLn(12,0,2)"),
                   cell(13, 5, "=IF(FALSE,PI(),7)"), cell(13, 6, '="PI()"'), cell(12, 5, "11")]),
            batch([cell(12, 5, "+sLn\t(12,0,2)"), cell(12, 6, "'=_xlfn.NPV(0,2,3)")])],
             tier=2, refuses={0: capability(3, 2)}),
        case("admit/local-bindings", [batch([
            cell(1, 1, "=LET(PI,4,PI+1)"), cell(2, 1, "=LAMBDA(PI,PI+1)(4)"),
            cell(3, 1, "=LET(f,LAMBDA(n,n+1),f(4))"), cell(4, 1, "=_xludf.PI(4)"),
            cell(5, 1, '=IF(TRUE,"a ""PI("" label",4)')])], min_tier=2),
        case("admit/reference-grouping", [batch([
            cell(1, 1, "-90"), cell(2, 1, "36"), cell(12, 5, "=SUM((@A1):(A2))"),
            cell(13, 5, "=SUM(@(A1:(A2)))")])], min_tier=2),
        case("admit/quoted-and-unknown", [batch([
            cell(1, 1, '="NOW()"'), cell(2, 1, "=UNKNOWNM5FN(7)"), cell(3, 1, "=1+"),
            cell(4, 1, '=IF(TRUE, "αβ😀", "FILTER(")')])], min_tier=0),
        case("apply/sparse-noops", [
            batch([cell(1, 1, "2"), cell(1, 2, "=A1+1"), cell(3, 1, "'=literal")]),
            batch([cell(1, 1, "3"), cell(1, 1, "2"), cell(1, 2, "=A1+1"), cell(19, 1, "")]),
            batch([cell(1, 1, "3"), cell(3, 1, ""), cell(2, 2, '="😀é"')]),
            batch([])], min_tier=0),
        case("apply/spill-block-clear", [
            batch([cell(1, 1, "3"), cell(2, 1, "1"), cell(3, 1, "2"), cell(1, 2, "=SORT(A1:A3)"),
                   cell(2, 2, "blocker"), cell(1, 3, "=B2")]),
            batch([cell(2, 2, "")]),
            batch([cell(1, 2, "")])], min_tier=1),
    ]
    for name, definitions, read in [
        ("payout", [("Amount", "=3"), ("Payout", "=NPV(0,Amount,5)")], "=Payout"),
        ("lambda", [("IncByOne", "=LAMBDA(n,n+1)")], "=IncByOne(5)"),
        ("budget", [("Budget", "=LET(v,4,LAMBDA(n,n+v)(1))")], "=Budget"),
    ]:
        cases.append(case(f"admit/name-{name}", [batch([cell(1, 1, "6"), cell(2, 1, read)])],
                          min_tier=2, names=definitions))
    cases.extend([
        case("admit/date-intervals", [
            batch([cell(1, 1, '=DATEVALUE("2024-02-29")'), cell(2, 1, "=DATE(2025,3,31)"),
                   cell(3, 1, "=DATE(2021,1,1)"), cell(1, 2, '=DATEDIF(A1,A2,"M")'),
                   cell(2, 2, "=DAYS(A2,A1)"), cell(3, 2, "=DAYS360(A1,A2)"),
                   cell(4, 2, "=DAYS360(A1,A2,TRUE)"), cell(5, 2, "=WEEKNUM(A3,2)"),
                   cell(6, 2, "=ISOWEEKNUM(A3)"),
                   *[cell(basis + 1, 3, f"=YEARFRAC(A1,A2,{basis})") for basis in range(5)]]),
            batch([cell(2, 1, "=DATE(2024,12,31)"), cell(3, 1, "=DATE(2021,1,4)")])], tier=3),
        case("admit/time-parts", [
            batch([cell(1, 1, "=TIME(25,17,43)"), cell(2, 1, '=TIMEVALUE("3:30 PM")'),
                   cell(1, 2, "=HOUR(A1)"), cell(2, 2, "=MINUTE(A1)"),
                   cell(3, 2, "=SECOND(A1)"), cell(4, 2, "=HOUR(A2)")]),
            batch([cell(1, 1, "=TIME(23,59,59)"), cell(2, 1, '=TIMEVALUE("12:05 AM")')])], tier=3),
        case("admit/work-calendar", [
            batch([cell(1, 1, "=DATE(2024,7,1)"), cell(2, 1, "=DATE(2024,7,12)"),
                   cell(1, 2, "=DATE(2024,7,4)"), cell(2, 2, "=DATE(2024,7,8)"),
                   cell(1, 3, "=WORKDAY(A1,3,B1:B2)"),
                   cell(2, 3, '=WORKDAY.INTL(A1,3,"0000110",B1:B2)'),
                   cell(3, 3, "=NETWORKDAYS(A1,A2,B1:B2)"),
                   cell(4, 3, "=NETWORKDAYS.INTL(A1,A2,7,B1:B2)"),
                   cell(5, 3, "=WORKDAY(A2,-7,B1:B2)"),
                   cell(6, 3, '=NETWORKDAYS.INTL(A2,A1,"0000110",B1:B2)')]),
            batch([cell(1, 2, "=DATE(2024,7,13)")])], tier=3),
    ])
    return freeze_cases(cases, referees)


def extract(source, target_dir, tools):
    m5 = source / "tests/m5"
    sys.path[:0] = [str(m5 / "wasm"), str(m5 / "acyclic"), str(m5)]
    import tiers
    from books import books
    from corpus import batch, cell, corpus
    from gate import special

    observe(source)
    referees = Referees(source, target_dir)
    catalog, registration, generated = refinement(tiers, referees)
    data = {
        "catalog": catalog,
        "registration": registration,
        "refinement": generated,
        "acyclic": dag_cases(books, referees),
        "cancellation": cancellation_cases(source, batch, cell, referees),
        "admission": admission_cases(batch, cell, referees),
    }
    # The upstream scripts use sibling module names in standalone entrypoints.
    # Unload the Wasm pair before loading the unrelated M5 cycles/M3 pair.
    del sys.modules["corpus"], sys.modules["gate"]
    fixed, graphs, depth, cycle_lock = cycles(source, target_dir)
    verify_graph_cuts(graphs, referees)
    data.update({"wasm-corpus": wasm_cases(corpus(SEED), special(SEED), referees),
                 "cycles": freeze_cases(fixed, referees) + entropy_cases(target_dir, referees),
                 "cycle-graphs": freeze_cases(graphs, referees),
                 "depth": freeze_cases(depth, referees)})
    pins = dict(format=2, source=dict(url=REF_URL, commit=REF_SHA), ironCalcCommit=ORACLE_SHA,
                oracleInventory=dict(path="scripts/oracle.sha256", sha256=INVENTORY_SHA, files=1068),
                upstreamWasmResponsesSha256=PRISTINE_SHA, generatorSeed=SEED, tools=tools,
                targetProfiles={"wasmValueOracle": "wasm32-unknown-unknown/release/Node",
                                "nativeValueOracle": "x86_64-unknown-linux-gnu/release",
                                "catalogAndGenerators": "x86_64-unknown-linux-gnu/release",
                                "cycleCutOracle": "x86_64-unknown-linux-gnu/debug"},
                m3ResolvedLockSha256=cycle_lock)
    return pins, data


def emit(result, check):
    pins, data = result
    pins["fixtures"] = {}
    for name, rows in data.items():
        filename = name + ".jsonl"
        content = "".join(wire(row) + "\n" for row in rows).encode("utf-8")
        path = HERE / "fixtures" / filename
        if check:
            assert path.read_bytes() == content, f"not reproducible: {path}"
        else:
            path.write_bytes(content)
        print(f"{filename}: {len(rows)} rows, {len(content)} bytes, {sha(content)}")
        pins["fixtures"][filename] = sha(content)
    assert {p.name for p in (HERE / "fixtures").iterdir()} == pins["fixtures"].keys()
    path = HERE / "pins.json"
    content = (json.dumps(pins, indent=2, sort_keys=True) + "\n").encode("utf-8")
    if check:
        assert path.read_bytes() == content, f"not reproducible: {path}"
    else:
        path.write_bytes(content)


def main():
    assert __debug__, "verification requires Python assertions"
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--ref", type=Path, default=Path("~/.cache/mayotray/ref-chiselkit-sheet").expanduser())
    parser.add_argument("--check", action="store_true", help="regenerate and verify byte-for-byte")
    args = parser.parse_args()
    verify(args.ref.resolve())
    tools = versions()
    sys.dont_write_bytecode = True
    os.environ["PROPTEST_RNG_SEED"] = str(SEED)
    for key in ("PROPTEST_CASES", "PROPTEST_MAX_LOCAL_REJECTS", "PROPTEST_MAX_GLOBAL_REJECTS"):
        os.environ.pop(key, None)
    cache = Path("~/.cache/mayotray").expanduser()
    cache.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="m5-freeze-", dir=cache) as work:
        source = Path(work)
        archive(args.ref.resolve(), source)
        emit(extract(source, cache / "m5-cargo", tools), args.check)


if __name__ == "__main__":
    main()
