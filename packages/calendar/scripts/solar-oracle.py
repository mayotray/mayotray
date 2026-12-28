# /// script
# dependencies = ["astral==3.2"]
# ///
"""Run with uv run packages/calendar/scripts/solar-oracle.py to emit JSONL reference cases."""

import json
from datetime import date, timedelta, timezone

from astral import Observer, sun


PLACES = [
    (41.8781, -87.6298, "-05:00"),
    (51.5074, -0.1278, "+01:00"),
    (22.5726, 88.3639, "+05:30"),
    (64.1466, -21.9426, "+00:00"),
    (69.6492, 18.9553, "+02:00"),
    (-0.1807, -78.4678, "-05:00"),
    (-33.8688, 151.2093, "+10:00"),
    (1.8721, -157.4278, "+14:00"),
]
ZENITHS = [
    ("sunrise", "sunset", 90.833),
    ("civilDawn", "civilDusk", 96),
    ("nauticalDawn", "nauticalDusk", 102),
    ("astronomicalDawn", "astronomicalDusk", 108),
]


def crossing(observer, noon, direction, zenith):
    def above(seconds):
        instant = noon + timedelta(seconds=direction * seconds)
        return sun.zenith(observer, instant, with_refraction=False) < zenith

    low, high = 0, 43200
    if not above(low):
        return "alwaysBelow"
    if above(high):
        return "alwaysAbove"
    while high - low > 1:
        middle = (low + high) // 2
        if above(middle):
            low = middle
        else:
            high = middle
    return str(int(noon.timestamp() + direction * high) * 1000)


def expected(day, lat, lon, offset):
    observer = Observer(lat, lon)
    minutes = int(offset[1:3]) * 60 + int(offset[4:])
    zone = timezone(timedelta(minutes=minutes if offset[0] == "+" else -minutes))
    candidates = (sun.noon(observer, day + timedelta(days=d)) for d in (0, -1, 1))
    noon = next(t for t in candidates if t.astimezone(zone).date() == day)
    result = {"solarNoon": str(int(noon.timestamp()) * 1000)}
    for rise, setting, zenith in ZENITHS:
        result[rise] = crossing(observer, noon, -1, zenith)
        result[setting] = crossing(observer, noon, 1, zenith)
    return result


if __name__ == "__main__":
    for lat, lon, offset in PLACES:
        for index in range(365):
            day = date(2027, 1, 1) + timedelta(days=index)
            print(json.dumps({
                "date": {"year": day.year, "month": day.month, "day": day.day},
                "lat": lat, "lon": lon, "offset": offset,
                "expected": expected(day, lat, lon, offset),
            }))
