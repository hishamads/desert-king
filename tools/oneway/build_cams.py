"""Traffic lights and enforcement cameras from OpenStreetMap → vector/cams.json (small, offline).
  {"v":1, "s":[[lat,lon],…] traffic lights,
          "c":[[lat,lon,type,maxspeed|0,direction|-1],…] cameras}
  type: 1 speed · 2 red light · 3 seat belt · 4 mobile phone · 5 average speed · 9 traffic camera (kind unknown)
usage: python3 build_cams.py gcc.osm.pbf vector/cams.json"""
import sys, json, re
import osmium

def num(v):
    m = re.match(r'\s*(\d+)', v or ''); return int(m.group(1)) if m else 0
def direc(v):
    try: return int(float(v)) % 360
    except Exception: return -1

class H(osmium.SimpleHandler):
    def __init__(self):
        super().__init__(); self.s = []; self.c = []; self.dev = {}; self.rel = []
    def node(self, n):
        t = n.tags; hw = t.get('highway', '')
        if not n.location.valid(): return
        la, lo = round(n.location.lat, 5), round(n.location.lon, 5)
        if hw == 'traffic_signals' or t.get('crossing') == 'traffic_signals' and hw == 'crossing':
            if hw == 'traffic_signals': self.s.append([la, lo])
        kind = 0
        if hw == 'speed_camera': kind = 1
        elif t.get('man_made') == 'surveillance' and (t.get('surveillance') == 'traffic' or 'enforcement' in t or t.get('surveillance:type') == 'ALPR'):
            e = t.get('enforcement', '')
            kind = 1 if 'maxspeed' in e else 2 if 'traffic_signals' in e else 3 if 'seatbelt' in e or 'seat_belt' in e else 4 if 'phone' in e else 9
        if kind:
            self.c.append([la, lo, kind, num(t.get('maxspeed')), direc(t.get('direction') or t.get('camera:direction'))])
        self.dev[n.id] = (la, lo)
    def relation(self, r):
        if r.tags.get('type') != 'enforcement': return
        e = r.tags.get('enforcement', '')
        kind = 1 if e == 'maxspeed' else 2 if e == 'traffic_signals' else 3 if 'seat' in e else 4 if 'phone' in e else 5 if e == 'average_speed' else 9
        dev = [m.ref for m in r.members if m.type == 'n' and m.role == 'device']
        self.rel.append((kind, num(r.tags.get('maxspeed')), dev))

h = H(); h.apply_file(sys.argv[1], locations=True, idx='flex_mem')
seen = {(c[0], c[1]) for c in h.c}
for kind, ms, devs in h.rel:                   # cameras known only through an enforcement relation
    for d in devs:
        p = h.dev.get(d)
        if p and p not in seen: h.c.append([p[0], p[1], kind, ms, -1]); seen.add(p)
        elif p:                                 # refine the type of a camera already found
            for c in h.c:
                if (c[0], c[1]) == p and c[2] == 9: c[2] = kind; c[3] = c[3] or ms
json.dump({'v': 1, 's': h.s, 'c': h.c}, open(sys.argv[2], 'w'), separators=(',', ':'))
print('traffic lights', len(h.s), 'cameras', len(h.c), {k: sum(1 for c in h.c if c[2] == k) for k in (1, 2, 3, 4, 5, 9)})
