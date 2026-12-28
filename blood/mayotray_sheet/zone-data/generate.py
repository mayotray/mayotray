"""Generate the sheet's read-only TZif index from the pinned M5 checkout."""

import base64
from pathlib import Path
import re
import subprocess
import sys
import tempfile


PIN = "d82a8a791e327e404055edc72307a8a3f981c4e6"
FILES = "africa antarctica asia australasia europe northamerica southamerica etcetera backward"
SYSTEM_V = """\
Rule SysV 1902 1973 - Apr lastSun 2:00 1:00 D
Rule SysV 1902 1973 - Oct lastSun 2:00 0 S
Rule SysV 1974 only - Jan 6       2:00 1:00 D
Rule SysV 1974 only - Nov lastSun 2:00 0 S
Rule SysV 1975 only - Feb 23      2:00 1:00 D
Rule SysV 1975 max  - Oct lastSun 2:00 0 S
Rule SysV 1976 max  - Apr lastSun 2:00 1:00 D
"""


def generate(repo, scratch):
    sha = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=repo, text=True).strip()
    if sha != PIN:
        raise ValueError(f"expected {PIN}, got {sha}")
    tz = repo / "crates/engine-tzdata/tz"
    if "Release 2026e " not in (tz / "NEWS").read_text().splitlines()[2]:
        raise ValueError("expected tzdb 2026e")
    icu = (repo / "crates/engine-tz/src/icu.rs").read_text()
    aliases = dict(re.findall(r'^    \("([^"]+)", "([^"]+)"\),$', icu, re.M))
    system = re.findall(r'^    \("([^"]+)", (-\d+), (true|false)\),$', icu, re.M)
    assert len(aliases) == 27 and len(system) == 13
    source = scratch / "systemv"
    with source.open("w") as out:
        out.write(SYSTEM_V)
        for name, hours, dst in system:
            flags = "SysV %z" if dst == "true" else "- %z"
            out.write(f"Zone SystemV/{name} {hours} {flags}\n")
    target = scratch / "zoneinfo"
    subprocess.run(["zic", "-b", "slim", "-d", target, *FILES.split(), source], cwd=tz, check=True)
    zones = {p.relative_to(target).as_posix(): p.read_bytes() for p in target.rglob("*") if p.is_file()}
    full = scratch / "full"
    subprocess.run(["zic", "-b", "fat", "-d", full, "northamerica"], cwd=tz, check=True)
    zones["America/Ojinaga"] = (full / "America/Ojinaga").read_bytes()
    zones.update({alias: zones[name] for alias, name in aliases.items()})
    assert len(zones) == 637 and len({k.upper() for k in zones}) == len(zones)
    index, data, offsets = [], "", {}
    for name in sorted(zones, key=str.upper):
        tzif = zones[name]
        if tzif not in offsets:
            encoded = base64.b64encode(tzif).decode("ascii")
            offsets[tzif] = len(data), len(encoded)
            data += encoded
        start, size = offsets[tzif]
        kind = "A" if name in aliases or name.startswith("SystemV/") else "I"
        entry = f"{name:32}{kind}{start:06}{size:04}"
        assert len(entry) == 43
        index.append(entry)
    dest = Path(__file__).resolve().parents[1] / "fn/volatile_zones.blood"
    dest.write_text(
        "namespace mayotray.sheet\n\n"
        f'priv const VOLATILE_ZONE_INDEX: str = "{"".join(index)}"\n'
        f'priv const VOLATILE_TZIF: str = "{data}"\n'
    )


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as directory:
        generate(Path(sys.argv[1]).resolve(), Path(directory))
