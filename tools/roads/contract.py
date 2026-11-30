import numpy as np, pickle, math, struct
from scipy.sparse import coo_matrix
from scipy.sparse.csgraph import connected_components
dt = np.dtype([('a', '<i4'), ('b', '<i4'), ('c', 'i1'), ('lk', 'i1'), ('br', 'i1'), ('pad', 'i1'), ('nm', '<i4')])
E = np.fromfile('healed_edges.bin', dtype=dt); NX = np.fromfile('healed_nx.bin', '<i4'); NY = np.fromfile('healed_ny.bin', '<i4')
names = pickle.load(open('names.pkl', 'rb'))
n = len(NX)
# dedupe edges & drop small components
lo = np.minimum(E['a'], E['b']).astype(np.int64); hi = np.maximum(E['a'], E['b']).astype(np.int64)
_, first = np.unique(lo * n + hi, return_index=True); E = E[first]
g = coo_matrix((np.ones(len(E)), (E['a'], E['b'])), shape=(n, n))
nc, lab = connected_components(g, directed=False); cs = np.bincount(lab)
E = E[cs[lab[E['a']]] >= 200]
print('edges', len(E), flush=True)
A = E['a'].tolist(); B = E['b'].tolist(); C = E['c'].tolist(); LK = E['lk'].tolist(); NM = E['nm'].tolist()
deg = np.bincount(np.concatenate([E['a'], E['b']]), minlength=n)
# CSR adjacency
order = np.argsort(np.concatenate([E['a'], E['b']]), kind='stable')
eid = np.concatenate([np.arange(len(E)), np.arange(len(E))])[order].tolist()
off = np.zeros(n + 1, np.int64); off[1:] = np.cumsum(deg); off = off.tolist(); degl = deg.tolist()
X = NX.tolist(); Y = NY.tolist()
def other(e, v): return B[e] if A[e] == v else A[e]
def attr(e): return (C[e], LK[e], NM[e])
def is_junc(v):
    if degl[v] != 2: return True
    e1, e2 = eid[off[v]], eid[off[v] + 1]
    return attr(e1) != attr(e2)
used = bytearray(len(A))
MPU0 = 40075016.686 / 2 ** 25
def ulat(y): return math.degrees(math.atan(math.sinh(math.pi * (1 - 2 * y / 2 ** 25))))
out = []   # (u, v, chain_points, cls, lk, nm, length_m)
for s in range(n):
    if degl[s] == 0 or not is_junc(s): continue
    for k in range(off[s], off[s + 1]):
        e = eid[k]
        if used[e]: continue
        pts = [s]; v = s; ce = e
        while True:
            used[ce] = 1; w = other(ce, v); pts.append(w)
            if is_junc(w) or w == s: break
            e1, e2 = eid[off[w]], eid[off[w] + 1]
            ce = e2 if e1 == ce else e1
            if used[ce]: break
            v = w
        L = 0.0
        for i in range(len(pts) - 1):
            x0, y0, x1, y1 = X[pts[i]], Y[pts[i]], X[pts[i + 1]], Y[pts[i + 1]]
            L += math.hypot(x1 - x0, y1 - y0) * MPU0 * math.cos(math.radians(ulat((y0 + y1) / 2)))
        out.append((pts[0], pts[-1], pts, C[e], LK[e], NM[e], L))
print('contracted', len(out), flush=True)
# simplify geometry (Douglas-Peucker, 3 units ≈ 3 m)
def dp(P, tol=3.0):
    if len(P) < 3: return P
    keep = [0] * len(P); keep[0] = keep[-1] = 1; st = [(0, len(P) - 1)]
    while st:
        i, j = st.pop(); (ax, ay), (bx, by) = P[i], P[j]; dx, dy = bx - ax, by - ay; L = math.hypot(dx, dy) or 1e-9
        best = -1; bd = tol
        for k in range(i + 1, j):
            d = abs((P[k][0] - ax) * dy - (P[k][1] - ay) * dx) / L
            if d > bd: bd = d; best = k
        if best >= 0: keep[best] = 1; st.append((i, best)); st.append((best, j))
    return [P[k] for k in range(len(P)) if keep[k]]
junc = {}; jx = []; jy = []
def jid(v):
    i = junc.get(v)
    if i is None: i = junc[v] = len(jx); jx.append(X[v]); jy.append(Y[v])
    return i
ea = []; eb = []; el = []; ename = []; egoff = []; egcnt = []; ecls = []; eflg = []; geom = []
for u, v, pts, c, lk, nm, L in out:
    P = dp([(X[p], Y[p]) for p in pts])
    inner = P[1:-1]
    deltas = []; px, py = P[0]
    for (x, y) in inner:
        dx, dy = x - px, y - py
        while abs(dx) > 32000 or abs(dy) > 32000:   # long gaps: add midpoints
            sx, sy = int(dx / 2), int(dy / 2); deltas.append((sx, sy)); px += sx; py += sy; dx, dy = x - px, y - py
        deltas.append((dx, dy)); px, py = x, y
    if len(deltas) > 65535: deltas = deltas[:65535]
    ea.append(jid(u)); eb.append(jid(v)); el.append(L); ename.append(nm); egoff.append(len(geom)); egcnt.append(len(deltas))
    ecls.append(c); eflg.append(1 if lk else 0); geom += deltas
# names actually used
usedn = sorted(set(ename)); remap = {o: i for i, o in enumerate(usedn)}; ename = [remap[x] for x in ename]
nameb = '\n'.join(names[o].replace('\n', ' ') for o in usedn).encode('utf-8')
nN, nE, nG = len(jx), len(ea), len(geom)
print('junction nodes', nN, 'edges', nE, 'geom pts', nG, 'names', len(usedn), flush=True)
with open('roads.bin', 'wb') as f:
    f.write(struct.pack('<4sIIIIII4x', b'DKRG', 1, nN, nE, nG, len(usedn), len(nameb)))
    xy = np.empty(2 * nN, np.int32); xy[0::2] = jx; xy[1::2] = jy; f.write(xy.tobytes())
    for arr, t in ((ea, np.uint32), (eb, np.uint32), (el, np.float32), (ename, np.uint32), (egoff, np.uint32)): f.write(np.array(arr, t).tobytes())
    f.write(np.array(egcnt, np.uint16).tobytes())
    f.write(np.array(ecls, np.uint8).tobytes()); f.write(np.array(eflg, np.uint8).tobytes())
    pad = (-f.tell()) % 4; f.write(b'\0' * pad)
    g = np.array(geom, np.int16).reshape(-1); f.write(g.tobytes())
    pad = (-f.tell()) % 4; f.write(b'\0' * pad)
    f.write(nameb)
import os; print('size MB', os.path.getsize('roads.bin') / 1e6)
