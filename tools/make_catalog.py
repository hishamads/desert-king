"""Writes vector/countries/index.json — the list of optional country packs the app offers."""
import json, os, glob, hashlib
C = json.load(open('tools/countries.json', encoding='utf-8'))
out = []
for cc, c in C.items():
    d = f'vector/countries/{cc}'
    if not os.path.isdir(d): continue
    parts = sorted(os.path.basename(p) for p in glob.glob(d + '/map.pmtiles.part*'))
    if not parts and c.get('map', True): continue
    files = [{'p': 'map.pmtiles', 'parts': parts, 's': sum(os.path.getsize(f'{d}/{p}') for p in parts)}] if parts else []
    for f in ('search.json', 'pois.json', 'roads.bin', 'roads-dir.bin'):
        if os.path.isfile(f'{d}/{f}'): files.append({'p': f, 's': os.path.getsize(f'{d}/{f}')})
    h = hashlib.sha1(json.dumps(files, sort_keys=True).encode()).hexdigest()[:12]
    out.append({'cc': cc, 'name': c['name'], 'en': c['en'], 'bbox': c['bbox'], 'v': h, 'size': sum(f['s'] for f in files), 'files': files,
                'mapDefault': not c.get('map', True)})
json.dump({'packs': out}, open('vector/countries/index.json', 'w', encoding='utf-8'), ensure_ascii=False, indent=1)
print([(p['cc'], p['size'] >> 20) for p in out])
