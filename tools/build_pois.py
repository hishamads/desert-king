"""Builds the offline place layers from OpenStreetMap (Overpass) for Saudi Arabia.

vector/pois-core.json  — bundled with the app (works offline from the first run):
                         fuel, hospital, health centre, clinic, pharmacy
vector/pois-extra.json — downloaded once by the app on request:
                         supermarket, grocery, cafe
Format: {"v":1,"t":<unix>,"kinds":[...],"d":[[lat,lon,kindIdx,"name","brand"],...]}
Run:  python tools/build_pois.py   (needs internet)
"""
import json, time, urllib.request, urllib.parse, re, sys, os
from collections import Counter

EPS = ['https://overpass-api.de/api/interpreter', 'https://overpass.kumi.systems/api/interpreter',
       'https://maps.mail.ru/osm/tools/overpass/api/interpreter', 'https://overpass.private.coffee/api/interpreter']

def q(body):
    query = '[out:json][timeout:600];area["ISO3166-1"="' + CC + '"][admin_level=2]->.a;(' + body + ');out center tags;'
    for _ in range(3):
        for ep in EPS:
            try:
                req = urllib.request.Request(ep, data=urllib.parse.urlencode({'data': query}).encode(),
                                             headers={'User-Agent': 'desert-king-builder/1.0'})
                with urllib.request.urlopen(req, timeout=900) as r:
                    els = json.loads(r.read().decode()).get('elements', [])
                if els: print(ep, len(els), file=sys.stderr); return els
            except Exception as e:
                print('fail', ep, e, file=sys.stderr)
        time.sleep(30)
    raise SystemExit('overpass failed')

CC = os.environ.get('CC', 'SA').upper()

def sel(f):
    return ''.join(f'{t}[{f}](area.a);' for t in ('node', 'way'))

HC = re.compile(r'مركز\s*(الرعاية|صحي|الصحي)|رعاية\s*صحية|primary\s*health|health\s*cent', re.I)

def kind_core(t):
    a, h = t.get('amenity'), t.get('healthcare')
    n = ' '.join(t.get(k, '') for k in ('name:ar', 'name', 'name:en'))
    if a == 'fuel': return 'fuel'
    if a == 'pharmacy' or h == 'pharmacy' or t.get('shop') == 'chemist': return 'pharmacy'
    if a == 'hospital' or h == 'hospital': return 'hospital'
    if h == 'centre' or HC.search(n): return 'hc'
    if a in ('clinic', 'doctors', 'dentist') or h in ('clinic', 'doctor', 'dentist'): return 'clinic'

def kind_extra(t):
    s, a = t.get('shop'), t.get('amenity')
    if s in ('supermarket', 'hypermarket', 'wholesale'): return 'supermarket'
    if s in ('convenience', 'grocery', 'general'): return 'grocery'
    if a == 'cafe' or s == 'coffee': return 'cafe'

def kind_tour(t):
    a, s, tr, hs, le = t.get('amenity'), t.get('shop'), t.get('tourism'), t.get('historic'), t.get('leisure')
    if tr in ('hotel', 'motel', 'guest_house', 'apartment', 'hostel', 'chalet', 'resort') : return 'hotel'
    if s in ('mall', 'department_store'): return 'mall'
    if tr in ('attraction', 'museum', 'viewpoint', 'theme_park', 'zoo', 'gallery', 'aquarium') or hs in ('castle', 'fort', 'monument', 'archaeological_site', 'ruins', 'memorial') or le in ('park', 'water_park', 'beach_resort'):
        return 'tour'

def kind_all(t):
    return kind_core(t) or kind_extra(t) or kind_tour(t)

TOUR_Q = (sel('tourism~"^(hotel|motel|guest_house|apartment|hostel|chalet|resort|attraction|museum|viewpoint|theme_park|zoo|gallery|aquarium)$"') +
          sel('shop~"^(mall|department_store)$"') + sel('historic~"^(castle|fort|monument|archaeological_site|ruins|memorial)$"') +
          sel('leisure~"^(park|water_park|beach_resort)$"'))

def build(els, kf, kinds, out):
    seen = set(); d = []
    for e in els:
        t = e.get('tags') or {}; k = kf(t)
        if not k: continue
        c = e if 'lat' in e else (e.get('center') or {})
        if 'lat' not in c: continue
        la, lo = round(c['lat'], 5), round(c['lon'], 5)
        key = (k, round(la, 4), round(lo, 4))
        if key in seen: continue
        seen.add(key)
        name = (t.get('name:ar') or t.get('name') or t.get('name:en') or '').strip()[:60]
        brand = (t.get('brand:ar') or t.get('brand') or t.get('operator:ar') or t.get('operator') or '').strip()[:40]
        d.append([la, lo, kinds.index(k), name, '' if brand == name else brand])
    d.sort(key=lambda r: (r[0], r[1]))
    json.dump({'v': 1, 't': int(time.time()), 'kinds': kinds, 'd': d}, open(out, 'w', encoding='utf-8'),
              ensure_ascii=False, separators=(',', ':'))
    print(out, len(d), Counter(kinds[r[2]] for r in d), file=sys.stderr)

if __name__ == '__main__':
    what = os.environ.get('SETS', 'core,extra,tour').split(',')
    if os.environ.get('OUT'):                 # one country pack: every kind in one file
        els = q(sel('amenity~"^(fuel|hospital|clinic|doctors|dentist|pharmacy|cafe)$"') + sel('healthcare~"^(hospital|centre|clinic|doctor|dentist|pharmacy)$"') +
                sel('shop~"^(chemist|supermarket|hypermarket|wholesale|convenience|grocery|general|coffee)$"'))
        els += q(TOUR_Q)
        build(els, kind_all, ['fuel', 'hospital', 'hc', 'clinic', 'pharmacy', 'supermarket', 'grocery', 'cafe', 'hotel', 'mall', 'tour'], os.environ['OUT'])
        sys.exit(0)
    if 'core' in what:
        core = q(sel('amenity~"^(fuel|hospital|clinic|doctors|dentist|pharmacy)$"') +
                 sel('healthcare~"^(hospital|centre|clinic|doctor|dentist|pharmacy)$"') + sel('shop=chemist'))
        build(core, kind_core, ['fuel', 'hospital', 'hc', 'clinic', 'pharmacy'], 'vector/pois-core.json')
    if 'extra' in what:
        extra = q(sel('shop~"^(supermarket|hypermarket|wholesale|convenience|grocery|general|coffee)$"') + sel('amenity=cafe'))
        build(extra, kind_extra, ['supermarket', 'grocery', 'cafe'], 'vector/pois-extra.json')
    if 'tour' in what:
        build(q(TOUR_Q), kind_tour, ['hotel', 'mall', 'tour'], 'vector/pois-tour.json')
