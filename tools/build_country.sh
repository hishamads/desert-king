#!/usr/bin/env bash
# Builds one optional country pack into vector/countries/<cc>/ :
#   map.pmtiles.partNN (vector map, ≤90 MB parts — joined again by the app),
#   search.json (place names), pois.json (fuel, health, shops, cafes, hotels, malls,
#   tourist places) and roads.bin (offline routing graph).
# Usage: tools/build_country.sh <cc> <protomaps-build-url>   (needs ./pmtiles, python deps, gcc)
set -euo pipefail
CC=$1; SRC=$2
read W S E N ISO MAP < <(python3 -c "import json;c=json.load(open('tools/countries.json'))['$CC'];print(*c['bbox'],c['iso'],'yes' if c.get('map',True) else 'no')")
OUT=vector/countries/$CC; rm -rf "$OUT"; mkdir -p "$OUT"
WORK=$(mktemp -d)
./pmtiles extract "$SRC" "$WORK/map.pmtiles" --bbox=$W,$S,$E,$N --maxzoom=13
# map=false: the country is already inside the bundled KSA map — no map file in its pack
if [ "$MAP" = yes ]; then split -b 90m -d -a 2 "$WORK/map.pmtiles" "$OUT/map.pmtiles.part"; fi
PARTS="$WORK/map.pmtiles" OUT="$OUT/search.json" python3 tools/build_search.py
CC=$ISO OUT="$OUT/pois.json" python3 tools/build_pois.py
( cd "$WORK" && cp "$GITHUB_WORKSPACE"/tools/roads/*.py "$GITHUB_WORKSPACE"/tools/roads/*.c . && gcc -O2 -o heal heal.c -lm \
  && PM="$WORK/map.pmtiles" python3 extract.py && BBOX=$W,$S,$E,$N python3 build2.py && ./heal && python3 contract.py )
cp "$WORK/roads.bin" "$OUT/roads.bin"
rm -rf "$WORK"
ls -la "$OUT"
