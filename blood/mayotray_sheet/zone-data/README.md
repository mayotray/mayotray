# Sheet zone data

`fn/volatile_zones.blood` is generated and checked in. Neither the build nor the
runtime reads the system timezone database. To regenerate on Ubuntu 24.04
(Python 3.12, `zic` from glibc 2.39), use a clean checkout of
[chiselkit-sheet](https://github.com/IntentionalitySoftware/chiselkit-sheet)
at `d82a8a791e327e404055edc72307a8a3f981c4e6`:

```sh
python3 blood/mayotray_sheet/zone-data/generate.py /path/to/chiselkit-sheet
blood test blood/mayotray_sheet/volatile_tests.blood
```

The generator compiles the nine 2026e source files and the pinned System V
rules to slim TZif. It uses the full `America/Ojinaga` file because glibc 2.39
slim output starts its recurring US rules on 2022-10-30, while the source
explicitly keeps standard time until November 30. That output conflicts with
its own TZif footer and the calendar parser correctly rejects it.

The index is sorted by uppercase name. Each 43-byte record holds the original
name padded to 32 bytes, `I` for an IANA variant or `A` for an ICU-only name,
then the six-digit byte offset and four-digit length in a string of individually
Base64-encoded TZif files. Identical files share storage. Lookup decodes only
the selected zone and delegates transitions and recurring rules to
`mayotray.calendar`. `INFO("timezones")` lists the IANA variants, not the extra
aliases or fixed UTC offsets.
