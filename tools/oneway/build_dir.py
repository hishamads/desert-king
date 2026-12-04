"""One-way directions for the offline road graphs (roads.bin has none: the map tiles carry no
`oneway`). Reads OpenStreetMap one-way roads from a .pbf, matches them to each graph edge by
position + bearing, and writes roads-dir.bin next to roads.bin:
  'DKDR' u32 version=1, u32 nE, then nE bytes: 0 = both ways, 1 = only a→b, 2 = only b→a.
usage: python3 build_dir.py highways.osm.pbf vector/roads.bin [vector/countries/xx/roads.bin …]"""
import sys, struct, math, array, collections

N = 2 ** 25                       # global Web-Mercator units (z13 × 4096), as the app
CELL = 64                         # index cell ≈ 75 m
TOL_M = 10.0                      # an edge sample must lie this close to a one-way road …
COS_MIN = 0.9                     # … and run parallel to it (±25°)

def to_xy(lat, lon):
    s = math.sin(math.radians(lat))
    return ((lon + 180) / 360 * N, (0.5 - math.log((1 + s) / (1 - s)) / (4 * math.pi)) * N)

def mpu(y):                       # metres per unit at mercator y
    lat = math.degrees(math.atan(math.sinh(math.pi * (1 - 2 * y / N))))
    return 40075016.686 * math.cos(math.radians(lat)) / N

def read_graph(path):
    b = open(path, 'rb').read()
    magic, ver, nN, nE, nG, nNm, nmB = struct.unpack_from('<7I', b, 0)
    assert magic == 0x47524b44, 'bad roads file'
    o = 32
    xy = array.array('i'); xy.frombytes(b[o:o + 8 * nN]); o += 8 * nN
    ea = array.array('I'); ea.frombytes(b[o:o + 4 * nE]); o += 4 * nE
    eb = array.array('I'); eb.frombytes(b[o:o + 4 * nE]); o += 4 * nE
    o += 4 * nE                                   # el
    o += 4 * nE                                   # en
    go = array.array('I'); go.frombytes(b[o:o + 4 * nE]); o += 4 * nE
    gc = array.array('H'); gc.frombytes(b[o:o + 2 * nE]); o += 2 * nE
    o += nE + nE                                  # ec, ef
    o += (4 - o % 4) % 4
    geom = array.array('h'); geom.frombytes(b[o:o + 4 * nG])
    def pts(e):
        x, y = xy[2 * ea[e]], xy[2 * ea[e] + 1]; out = [(x, y)]
        s = go[e]
        for k in range(gc[e]):
            x += geom[2 * (s + k)]; y += geom[2 * (s + k) + 1]; out.append((x, y))
        out.append((xy[2 * eb[e]], xy[2 * eb[e] + 1]))
        return out
    return nE, pts

class OneWays:
    """One-way segments (always stored in the legal driving direction), in a grid."""
    def __init__(self):
        self.seg = []; self.grid = collections.defaultdict(list)
    def add(self, coords):                    # coords: [(lat, lon) …] in driving order
        P = [to_xy(la, lo) for la, lo in coords]
        for (ax, ay), (bx, by) in zip(P, P[1:]):
            if ax == bx and ay == by: continue
            i = len(self.seg); self.seg.append((ax, ay, bx, by))
            x0, x1 = sorted((int(ax // CELL), int(bx // CELL))); y0, y1 = sorted((int(ay // CELL), int(by // CELL)))
            for cx in range(x0, x1 + 1):
                for cy in range(y0, y1 + 1): self.grid[(cx, cy)].append(i)
    def near(self, x, y, ux, uy, tol_u):
        """+1 a one-way runs with (ux,uy), -1 against it, 0 none within tol_u."""
        best, bd = 0, tol_u
        cx, cy = int(x // CELL), int(y // CELL)
        for i in {i for dx in (-1, 0, 1) for dy in (-1, 0, 1) for i in self.grid.get((cx + dx, cy + dy), ())}:
            ax, ay, bx, by = self.seg[i]; dx, dy = bx - ax, by - ay; L2 = dx * dx + dy * dy
            t = max(0, min(1, ((x - ax) * dx + (y - ay) * dy) / L2)); d = math.hypot(ax + t * dx - x, ay + t * dy - y)
            if d >= bd: continue
            c = (dx * ux + dy * uy) / math.sqrt(L2)
            if abs(c) < COS_MIN: continue
            best, bd = (1 if c > 0 else -1), d
        return best

def match(nE, pts, ow):
    """Direction of every edge from samples every ~25 m along it."""
    out = bytearray(nE); n1 = n2 = 0
    for e in range(nE):
        P = pts(e); m = mpu(P[0][1]); tol = TOL_M / m; step = 25 / m
        fw = bw = miss = 0
        for (ax, ay), (bx, by) in zip(P, P[1:]):
            L = math.hypot(bx - ax, by - ay)
            if L == 0: continue
            ux, uy = (bx - ax) / L, (by - ay) / L
            k = max(1, int(L / step))
            for j in range(k):
                t = (j + 0.5) / k; r = ow.near(ax + t * (bx - ax), ay + t * (by - ay), ux, uy, tol)
                if r > 0: fw += 1
                elif r < 0: bw += 1
                else: miss += 1
        tot = fw + bw + miss
        if tot and (fw + bw) >= 0.6 * tot:
            if fw >= 0.85 * (fw + bw): out[e] = 1; n1 += 1
            elif bw >= 0.85 * (fw + bw): out[e] = 2; n2 += 1
    return out, n1, n2

def write(path, d):
    with open(path, 'wb') as f: f.write(struct.pack('<4sII', b'DKDR', 1, len(d))); f.write(d)

def load_pbf(path):
    import osmium
    ow = OneWays()
    ROAD = {'motorway', 'motorway_link', 'trunk', 'trunk_link', 'primary', 'primary_link', 'secondary', 'secondary_link',
            'tertiary', 'tertiary_link', 'unclassified', 'residential', 'living_street', 'road', 'service'}
    class H(osmium.SimpleHandler):
        n = 0
        def way(self, w):
            hw = w.tags.get('highway')
            if hw not in ROAD: return
            o = w.tags.get('oneway', '')
            if o in ('no', 'false', '0', 'reversible', 'alternating'): return
            rev = o == '-1'
            one = o in ('yes', 'true', '1', '-1') or hw in ('motorway', 'motorway_link') or w.tags.get('junction') in ('roundabout', 'circular')
            if not one: return
            try: c = [(n.lat, n.lon) for n in w.nodes]
            except osmium.InvalidLocationError: return
            if len(c) < 2: return
            ow.add(c[::-1] if rev else c); H.n += 1
    h = H(); h.apply_file(path, locations=True, idx='flex_mem')
    print('one-way ways:', H.n, 'segments:', len(ow.seg), flush=True)
    return ow

if __name__ == '__main__':
    ow = load_pbf(sys.argv[1])
    for g in sys.argv[2:]:
        nE, pts = read_graph(g)
        d, n1, n2 = match(nE, pts, ow)
        write(g.replace('roads.bin', 'roads-dir.bin'), d)
        print(g, 'edges', nE, 'one-way a→b', n1, 'b→a', n2, f'({100 * (n1 + n2) / max(1, nE):.1f}%)', flush=True)
