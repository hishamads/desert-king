import gzip, struct, os
PM = os.environ.get('PM', 'map.pmtiles')   # joined PMTiles archive

def rv(b, i):
    r = s = 0
    while True:
        c = b[i]; i += 1
        r |= (c & 0x7f) << s; s += 7
        if c < 0x80: return r, i

def header(f):
    f.seek(0); h = f.read(127)
    u = lambda o: struct.unpack_from('<Q', h, o)[0]
    return dict(root_off=u(8), root_len=u(16), meta_off=u(24), meta_len=u(32), leaf_off=u(40), leaf_len=u(48),
                data_off=u(56), data_len=u(64), ic=h[97], tc=h[98], minz=h[100], maxz=h[101])

def dir_entries(buf):
    buf = gzip.decompress(buf)
    n, i = rv(buf, 0)
    ids = []; last = 0
    for _ in range(n): d, i = rv(buf, i); last += d; ids.append(last)
    runs = [];
    for _ in range(n): r, i = rv(buf, i); runs.append(r)
    lens = []
    for _ in range(n): l, i = rv(buf, i); lens.append(l)
    offs = []
    for k in range(n):
        o, i = rv(buf, i)
        offs.append(offs[-1] + lens[k - 1] if (o == 0 and k > 0) else o - 1)
    return list(zip(ids, runs, lens, offs))

def all_entries(f, H):
    out = []
    f.seek(H['root_off']); root = dir_entries(f.read(H['root_len']))
    for tid, run, ln, off in root:
        if run == 0:
            f.seek(H['leaf_off'] + off); out += [e for e in dir_entries(f.read(ln))]
        else: out.append((tid, run, ln, off))
    return out

def tid_to_zxy(t):
    acc = 0; z = 0
    while True:
        n = 4 ** z
        if t < acc + n: break
        acc += n; z += 1
    pos = t - acc; n = 2 ** z
    x = y = 0; s = 1; tt = pos
    while s < n:
        rx = 1 & (tt // 2); ry = 1 & (tt ^ rx)
        if ry == 0:
            if rx == 1: x = s - 1 - x; y = s - 1 - y
            x, y = y, x
        x += s * rx; y += s * ry; tt //= 4; s *= 2
    return z, x, y

# ---- MVT ----
def zz(n): return (n >> 1) ^ -(n & 1)
def fields(b, i, end):
    while i < end:
        key, i = rv(b, i); fn, wt = key >> 3, key & 7
        if wt == 0: v, i = rv(b, i); yield fn, wt, v
        elif wt == 2: l, i = rv(b, i); yield fn, wt, (i, i + l); i += l
        elif wt == 5: yield fn, wt, struct.unpack_from('<f', b, i)[0]; i += 4
        elif wt == 1: yield fn, wt, struct.unpack_from('<d', b, i)[0]; i += 8
        else: raise ValueError(wt)
def packed(b, s, e):
    out = []; i = s
    while i < e: v, i = rv(b, i); out.append(v)
    return out
def value(b, s, e):
    for fn, wt, v in fields(b, s, e):
        if fn == 1: return b[v[0]:v[1]].decode('utf-8', 'replace')
        if fn in (2, 3): return v
        if fn in (4, 5): return v
        if fn == 6: return zz(v)
        if fn == 7: return bool(v)
def layer(b, s, e, want):
    name = None; feats = []; keys = []; vals = []; ext = 4096
    for fn, wt, v in fields(b, s, e):
        if fn == 1: name = b[v[0]:v[1]].decode()
        elif fn == 2: feats.append(v)
        elif fn == 3: keys.append(b[v[0]:v[1]].decode())
        elif fn == 4: vals.append(value(b, *v))
        elif fn == 5: ext = v
    if name != want: return None
    out = []
    for fs, fe in feats:
        tags = []; typ = 0; geom = []
        for fn, wt, v in fields(b, fs, fe):
            if fn == 2: tags = packed(b, *v)
            elif fn == 3: typ = v
            elif fn == 4: geom = packed(b, *v)
        if typ != 2: continue
        props = {keys[tags[k]]: vals[tags[k + 1]] for k in range(0, len(tags), 2)}
        lines = []; x = y = 0; i = 0; cur = None
        while i < len(geom):
            cmd = geom[i] & 7; cnt = geom[i] >> 3; i += 1
            for _ in range(cnt):
                if cmd in (1, 2):
                    x += zz(geom[i]); y += zz(geom[i + 1]); i += 2
                    if cmd == 1: cur = [(x, y)]; lines.append(cur)
                    else: cur.append((x, y))
        out.append((props, lines))
    return ext, out
def tile_roads(data):
    if data[:2] == b'\x1f\x8b': data = gzip.decompress(data)
    for fn, wt, v in fields(data, 0, len(data)):
        if fn == 3:
            r = layer(data, *v, 'roads')
            if r: return r
    return None
