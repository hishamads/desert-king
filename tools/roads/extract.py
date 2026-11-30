import sys, pickle, collections
from multiprocessing import Pool
from pmt import *
KEEP = {'highway', 'major_road', 'minor_road'}
SKIP_DETAIL = {'service', 'pedestrian', 'footway', 'cycleway', 'steps', 'path', 'bridleway', 'corridor', 'platform', 'construction', 'proposed', 'raceway', 'busway', 'bus_guideway'}
def work(args):
    tid, ln, off = args
    z, x, y = tid_to_zxy(tid)
    with open(PM, 'rb') as f:
        f.seek(DATA + off); d = f.read(ln)
    r = tile_roads(d)
    if not r: return []
    ext, feats = r
    sc = 4096 / ext
    out = []
    for p, lines in feats:
        k = p.get('kind'); kd = p.get('kind_detail') or ''
        if k not in KEEP or kd in SKIP_DETAIL: continue
        for ln_ in lines:
            for i in range(len(ln_) - 1):
                (x0, y0), (x1, y1) = ln_[i], ln_[i + 1]
                # clip exactly to the tile square (Liang-Barsky): pieces from neighbouring
                # tiles then meet at the same point on the shared edge
                dx, dy = x1 - x0, y1 - y0; t0, t1 = 0.0, 1.0; okc = True
                for pp, qq in ((-dx, x0), (dx, ext - x0), (-dy, y0), (dy, ext - y0)):
                    if pp == 0:
                        if qq < 0: okc = False; break
                    else:
                        r = qq / pp
                        if pp < 0:
                            if r > t1: okc = False; break
                            if r > t0: t0 = r
                        else:
                            if r < t0: okc = False; break
                            if r < t1: t1 = r
                if not okc or t1 - t0 <= 1e-9: continue
                ax, ay = x0 + t0 * dx, y0 + t0 * dy; bx, by = x0 + t1 * dx, y0 + t1 * dy
                out.append((int(round(x * 4096 + ax * sc)), int(round(y * 4096 + ay * sc)), int(round(x * 4096 + bx * sc)), int(round(y * 4096 + by * sc)), kd or k,
                            bool(p.get('is_link')), p.get('name:ar') or p.get('name') or '', p.get('ref') or '', bool(p.get('is_bridge')), bool(p.get('is_tunnel'))))
    return out
if __name__ == '__main__':
    f = open(PM, 'rb'); H = header(f); DATA = H['data_off']
    E = all_entries(f, H)
    jobs = []
    for tid, run, ln, off in E:
        if tid_to_zxy(tid)[0] != 13: continue
        for k in range(run): jobs.append((tid + k, ln, off))
    print('z13 tiles', len(jobs), flush=True)
    segs = []
    with Pool(8, initializer=lambda: globals().__setitem__('DATA', DATA)) as pool:
        for i, r in enumerate(pool.imap_unordered(work, jobs, chunksize=200)):
            segs += r
            if i % 20000 == 0: print(i, len(segs), flush=True)
    print('segments', len(segs))
    pickle.dump(segs, open('segs.pkl', 'wb'))
    
