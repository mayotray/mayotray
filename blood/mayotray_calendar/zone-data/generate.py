"""Generate the bounded iCalendar name index and slim TZif archive."""

import base64
import gzip
import hashlib
from pathlib import Path
import struct
import subprocess
import sys
import tarfile
import tempfile


SHA256 = "01b4a91cec5167ed48c11e8ab78f2048cead78ce94b0cafcad0ae8c5a3044d3d"
FILES = "africa antarctica asia australasia europe northamerica southamerica etcetera backward"


def generate(archive, scratch):
    if hashlib.sha256(archive.read_bytes()).hexdigest() != SHA256:
        raise ValueError("expected the pinned tzdata2026f.tar.gz archive")
    with tarfile.open(archive) as tz:
        for name in FILES.split():
            tz.extract(name, path=scratch, filter="data")
    root = scratch / "slim"
    subprocess.run(["zic", "-b", "slim", "-d", root, *FILES.split()], cwd=scratch, check=True)
    subprocess.run(["zic", "-b", "fat", "-d", "fat", "northamerica"], cwd=scratch, check=True)
    zones = {f.relative_to(root).as_posix(): f.read_bytes() for f in root.rglob("*") if f.is_file()}
    zones["America/Ojinaga"] = (scratch / "fat/America/Ojinaga").read_bytes()
    index, data, offsets = bytearray(), bytearray(), {}
    for name, raw in sorted(zones.items()):
        if raw not in offsets:
            offsets[raw] = len(data)
            data.extend(raw)
        assert len(name) <= 32
        index.extend(struct.pack(">32sIH", name.encode("ascii"), offsets[raw], len(raw)))
    encoded = base64.b64encode(gzip.compress(index + data, mtime=0)).decode("ascii")
    target = Path(__file__).resolve().parents[1] / "ics_tzdb.blood"
    target.write_text(
        "namespace mayotray.calendar\n\n"
        f"priv const ICS_ZONE_COUNT: u64 = {len(zones)}\n"
        f"priv const ICS_ZONE_BYTES: u64 = {len(index) + len(data)}\n"
        f'priv const ICS_ZONE_ARCHIVE: str = "{encoded}"\n'
    )


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as directory:
        generate(Path(sys.argv[1]), Path(directory))
