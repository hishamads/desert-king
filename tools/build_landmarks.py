"""Desert landmarks («معالم البر») for offline search and the map: wells, springs, wadis,
sha'ibs, mountains, hills, dunes, sand seas, plains, raudhas/depressions, oases, passes,
localities and villages of Saudi Arabia and the Gulf.

Open sources only:
  • GeoNames country dumps (CC BY 4.0, https://www.geonames.org) — Arabic name from the
    alternate names when there is one, otherwise the romanised name.
  • OpenStreetMap via Overpass (ODbL) — named wells, springs, peaks, hills, valleys, dunes,
    ridges, saddles and localities.
Writes vector/landmarks.json in the same row format as vector/search.json:
  {"v":1, "kinds":["lm:well", …], "d":[[name, en, lat, lon, kind], …]}
Runs in GitHub Actions (Actions → Build desert landmarks → Run)."""
import io, json, re, sys, time, urllib.request, urllib.parse, zipfile, math

COUNTRIES = ['SA', 'KW', 'QA', 'AE', 'OM', 'BH']
AR = re.compile(r'[ء-ي]')
NOT_AR = re.compile(r'[پچژگکی֐-׿]')   # Persian / Hebrew letters
UA = {'User-Agent': 'desert-king-landmarks/1.0 (github.com/hishamads/desert-king)'}

# GeoNames feature code → our kind
GN = {
  'WLL': 'well', 'WLLS': 'well', 'WLLSQ': 'well', 'WLLQ': 'well', 'CSTN': 'well', 'RSV': 'pool', 'RSVI': 'pool',
  'SPNG': 'spring', 'SPNS': 'spring', 'SPNT': 'spring',
  'WAD': 'wadi', 'WADS': 'wadi', 'WADB': 'wadi', 'WADJ': 'wadi', 'WADM': 'wadi', 'STMI': 'wadi', 'STMIX': 'wadi', 'STM': 'wadi', 'STMS': 'wadi', 'RVN': 'wadi',
  'PND': 'pool', 'PNDI': 'pool', 'PNDS': 'pool', 'PNDSI': 'pool', 'LKI': 'pool', 'LKSI': 'pool', 'POOLI': 'pool', 'POOL': 'pool',
  'SBKH': 'sabkha', 'SALT': 'sabkha', 'MRSH': 'sabkha',
  'MT': 'mountain', 'MTS': 'mountain', 'PK': 'peak', 'PKS': 'peak', 'HLL': 'hill', 'HLLS': 'hill', 'MESA': 'hill', 'BUTE': 'hill', 'RK': 'hill', 'RKS': 'hill',
  'RDGE': 'ridge', 'ESCT': 'ridge', 'CLF': 'ridge', 'SPUR': 'ridge',
  'DUNE': 'dune', 'DUNS': 'dune', 'ERG': 'erg', 'SAND': 'erg', 'DSRT': 'erg',
  'PLN': 'plain', 'PLNX': 'plain', 'PLAT': 'plain', 'HMDA': 'plain', 'GRVL': 'plain', 'LAVA': 'harra',
  'DPR': 'depression', 'BSNU': 'depression', 'CRTR': 'depression', 'SINK': 'depression', 'CAVE': 'cave', 'CAVES': 'cave',
  'PASS': 'pass', 'GAP': 'pass', 'GRGE': 'pass',
  'OAS': 'oasis', 'GRAZ': 'raudha', 'GRSLD': 'raudha', 'TREE': 'tree', 'GRVE': 'tree',
  'LCTY': 'locality', 'AREA': 'locality', 'RGNL': 'locality', 'TRB': 'locality',
  'PPL': 'village', 'PPLL': 'village', 'PPLF': 'village', 'PPLQ': 'village', 'PPLW': 'village', 'PPLH': 'village', 'PPLX': 'village', 'CMP': 'village', 'CMPN': 'village',
  'RUIN': 'ruin', 'ANS': 'ruin', 'HSTS': 'ruin', 'FT': 'ruin',
}
KINDS = ['well', 'spring', 'pool', 'wadi', 'sabkha', 'mountain', 'peak', 'hill', 'ridge', 'dune', 'erg', 'plain', 'harra',
         'depression', 'cave', 'pass', 'oasis', 'raudha', 'tree', 'locality', 'village', 'ruin']

def get(url, data=None, tries=4):
    for k in range(tries):
        try:
            req = urllib.request.Request(url, data=data, headers=UA)
            with urllib.request.urlopen(req, timeout=600) as r:
                return r.read()
        except Exception as e:
            print('  retry', k + 1, e, file=sys.stderr); time.sleep(20 * (k + 1))
    raise SystemExit('download failed: ' + url)

def arabic(alt, ascii_name):
    for n in (alt or '').split(','):
        n = n.strip()
        if n and AR.search(n) and not NOT_AR.search(n):
            return n
    return ''

rows = []   # name, en, lat, lon, kind, src
for cc in COUNTRIES:
    print('GeoNames', cc)
    z = zipfile.ZipFile(io.BytesIO(get(f'https://download.geonames.org/export/dump/{cc}.zip')))
    n0 = len(rows)
    for line in io.TextIOWrapper(z.open(f'{cc}.txt'), encoding='utf-8'):
        f = line.rstrip('\n').split('\t')
        if len(f) < 9: continue
        kind = GN.get(f[7])
        if not kind: continue
        ar = arabic(f[3], f[2])
        en = f[2] or f[1]
        if kind == 'village' and not ar: continue           # villages without an Arabic name add little
        rows.append([ar or en, en if ar else '', round(float(f[4]), 5), round(float(f[5]), 5), kind, 'gn'])
    print('  ', len(rows) - n0)

# OpenStreetMap (named natural features) for the same countries
OSM = [
  ('node["man_made"="water_well"]["name"]', 'well'), ('node["natural"="spring"]["name"]', 'spring'),
  ('node["natural"="peak"]["name"]', 'peak'), ('node["natural"="hill"]["name"]', 'hill'),
  ('node["natural"="volcano"]["name"]', 'peak'), ('node["natural"="saddle"]["name"]', 'pass'),
  ('node["natural"="cave_entrance"]["name"]', 'cave'), ('node["natural"="dune"]["name"]', 'dune'),
  ('nwr["natural"="valley"]["name"]', 'wadi'), ('nwr["natural"="ridge"]["name"]', 'ridge'),
  ('nwr["natural"="sand"]["name"]', 'erg'), ('nwr["natural"="dune"]["name"]', 'dune'),
  ('node["place"="locality"]["name"]', 'locality'), ('nwr["landuse"="meadow"]["name"]', 'raudha'),
  ('nwr["natural"="grassland"]["name"]', 'raudha'), ('nwr["water"~"^(pond|reservoir|basin)$"]["intermittent"="yes"]["name"]', 'pool'),
]
iso = '|'.join(COUNTRIES)
q = '[out:json][timeout:900];area["ISO3166-1"~"^(' + iso + ')$"][admin_level=2]->.a;(' + ''.join(f'{s}(area.a);' for s, _ in OSM) + ');out center tags;'
def kind_of(t):
    for s, k in OSM:
        for cond in re.findall(r'\["([^"]+)"(?:(=|~)"([^"]+)")?\]', s):
            key, op, val = cond
            if key == 'name': continue
            v = t.get(key)
            if v is None: break
            if op == '=' and v != val: break
            if op == '~' and not re.search(val, v): break
        else:
            return k
    return None
print('OpenStreetMap…')
data = None
for ep in ['https://overpass-api.de/api/interpreter', 'https://overpass.kumi.systems/api/interpreter', 'https://maps.mail.ru/osm/tools/overpass/api/interpreter']:
    try:
        data = json.loads(get(ep, ('data=' + urllib.parse.quote(q)).encode(), tries=2)); break
    except BaseException as e:
        print('  overpass failed', ep, e, file=sys.stderr)
n0 = len(rows)
for e in (data or {}).get('elements', []):
    t = e.get('tags', {}); c = e if 'lat' in e else e.get('center')
    if not c: continue
    k = kind_of(t)
    if not k: continue
    ar = t.get('name:ar') or (t.get('name') if AR.search(t.get('name', '')) else '')
    if ar and NOT_AR.search(ar): ar = ''
    en = t.get('name:en') or ('' if ar else t.get('name', ''))
    nm = ar or en
    if not nm: continue
    rows.append([nm, en if ar else '', round(c['lat'], 5), round(c['lon'], 5), k, 'osm'])
print('  ', len(rows) - n0)

# de-duplicate: same normalised name and kind group within 600 m
def norm(s):
    s = re.sub(r'[ً-ْـ]', '', s.lower())
    return s.replace('أ', 'ا').replace('إ', 'ا').replace('آ', 'ا').replace('ة', 'ه').replace('ى', 'ي').strip()
grid = {}
out = []
rows.sort(key=lambda r: (0 if AR.search(r[0]) else 1, 0 if r[5] == 'osm' else 1))   # Arabic and OSM first
for r in rows:
    key = norm(r[0]); gx, gy = int(r[2] * 100), int(r[3] * 100)
    dup = False
    for dx in (-1, 0, 1):
        for dy in (-1, 0, 1):
            for o in grid.get((gx + dx, gy + dy), []):
                if o[0] == key and abs(o[1] - r[2]) < 0.0055 and abs(o[2] - r[3]) < 0.006: dup = True; break
            if dup: break
        if dup: break
    if dup: continue
    grid.setdefault((gx, gy), []).append((key, r[2], r[3]))
    out.append(r)

kinds = ['lm:' + k for k in KINDS]
d = [[r[0], r[1], r[2], r[3], KINDS.index(r[4])] for r in out]
d.sort(key=lambda r: (r[4], r[2], r[3]))
json.dump({'v': 1, 'src': 'GeoNames (CC BY 4.0) + OpenStreetMap (ODbL)', 'kinds': kinds, 'd': d},
          open('vector/landmarks.json', 'w', encoding='utf-8'), ensure_ascii=False, separators=(',', ':'))
from collections import Counter
c = Counter(KINDS[r[4]] for r in d)
print('landmarks', len(d), 'arabic', sum(1 for r in d if AR.search(r[0])), dict(c.most_common()))
