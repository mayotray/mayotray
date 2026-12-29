# iCalendar zone data

`ics_tzdb.blood` contains only the public-domain IANA time zone database
[2026f](https://data.iana.org/time-zones/releases/tzdata2026f.tar.gz)
zones and backward links. Regenerate from the pinned archive on Linux with
Python 3.12 and `zic` 2.39:

```sh
python3 blood/mayotray_calendar/zone-data/generate.py /path/to/tzdata2026f.tar.gz
blood test mayotray.calendar -k "embedded zones"
```

The sorted index uses a 32-byte zero-padded name, a four-byte big-endian
offset into the following deduplicated TZif data, and a two-byte length.
The slim output for America/Ojinaga starts its recurring rule before its
final 2022 transition, so this one record uses the full history instead.
The generator checks the source archive digest. Neither builds nor imports
access the machine's zone database.
