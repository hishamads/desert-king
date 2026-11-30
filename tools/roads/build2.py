import pickle, math, numpy as np, gc
from scipy.sparse import coo_matrix
from scipy.sparse.csgraph import connected_components
CLS = {'motorway': 0, 'trunk': 1, 'primary': 2, 'secondary': 3, 'tertiary': 4, 'unclassified': 5, 'road': 5, 'residential': 6,
       'motorway_link': 0, 'trunk_link': 1, 'primary_link': 2, 'secondary_link': 3, 'tertiary_link': 4}
segs = pickle.load(open('segs.pkl', 'rb'))
n = len(segs)
X0 = np.empty(n, np.int64); Y0 = np.empty(n, np.int64); X1 = np.empty(n, np.int64); Y1 = np.empty(n, np.int64)
C = np.full(n, -1, np.int8); LK = np.zeros(n, np.bool_); NM = np.zeros(n, np.int32); BR = np.zeros(n, np.bool_)
names = {'': 0}; namelist = ['']
for i, s in enumerate(segs):
    c = CLS.get(s[4])
    if c is None or c == 6: continue          # residential streets left out (size); everything else kept
    X0[i], Y0[i], X1[i], Y1[i] = s[0], s[1], s[2], s[3]; C[i] = c; LK[i] = s[5]; BR[i] = s[8] or s[9]
    lab = s[6] or s[7]
    j = names.get(lab)
    if j is None: j = names[lab] = len(namelist); namelist.append(lab)
    NM[i] = j
del segs; gc.collect()
Z = 13; N = (2 ** Z) * 4096
gx = lambda lon: int((lon + 180) / 360 * N)
gy = lambda lat: int((1 - math.log(math.tan(math.radians(lat)) + 1 / math.cos(math.radians(lat))) / math.pi) / 2 * N)
import os
W_, S_, E_, N_ = map(float, os.environ.get('BBOX', '34.4,16.0,55.8,32.6').split(','))
m = (C >= 0) & (X0 >= gx(W_)) & (X0 <= gx(E_)) & (Y0 >= gy(N_)) & (Y0 <= gy(S_))
X0, Y0, X1, Y1, C, LK, NM, BR = X0[m], Y0[m], X1[m], Y1[m], C[m], LK[m], NM[m], BR[m]
print('kept segments', len(C), flush=True)
k0 = ((X0 >> 2) << 32) | (Y0 >> 2); k1 = ((X1 >> 2) << 32) | (Y1 >> 2)
keys, inv = np.unique(np.concatenate([k0, k1]), return_inverse=True)
A = inv[:len(C)]; B = inv[len(C):]
NX = (keys >> 32) * 4; NY = (keys & 0xffffffff) * 4
ok = A != B
A, B, C, LK, NM, BR = A[ok], B[ok], C[ok], LK[ok], NM[ok], BR[ok]
lo = np.minimum(A, B); hi = np.maximum(A, B)
pk = lo.astype(np.int64) * len(keys) + hi
_, first = np.unique(pk, return_index=True)
A, B, C, LK, NM, BR = lo[first], hi[first], C[first], LK[first], NM[first], BR[first]
nn = len(keys); ne = len(A)
print('nodes', nn, 'edges', ne, flush=True)
import os
NX.astype(np.int32).tofile('nx.bin'); NY.astype(np.int32).tofile('ny.bin')
A.astype(np.int32).tofile('ea.bin'); B.astype(np.int32).tofile('eb.bin'); C.astype(np.int8).tofile('ec.bin')
LK.astype(np.int8).tofile('el.bin'); BR.astype(np.int8).tofile('ebr.bin'); NM.astype(np.int32).tofile('enm.bin')
pickle.dump(namelist, open('names.pkl', 'wb'))
print('saved', nn, ne)
