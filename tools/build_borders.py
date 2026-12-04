"""Gulf + neighbours country outlines for border-crossing notices (from Natural Earth 10m).
usage: python3 tools/build_borders.py ne_10m_admin_0_countries.geojson > vector/borders.json"""
import json, sys
C = {'SAU': ('sa', 'المملكة العربية السعودية', 'Saudi Arabia'), 'BHR': ('bh', 'مملكة البحرين', 'Bahrain'), 'ARE': ('ae', 'الإمارات العربية المتحدة', 'United Arab Emirates'),
     'QAT': ('qa', 'دولة قطر', 'Qatar'), 'KWT': ('kw', 'دولة الكويت', 'Kuwait'), 'OMN': ('om', 'سلطنة عُمان', 'Oman'), 'YEM': ('ye', 'اليمن', 'Yemen'),
     'JOR': ('jo', 'الأردن', 'Jordan'), 'IRQ': ('iq', 'العراق', 'Iraq'), 'EGY': ('eg', 'مصر', 'Egypt'), 'SDN': ('sd', 'السودان', 'Sudan'), 'IRN': ('ir', 'إيران', 'Iran')}
def dp(P, tol):
    if len(P) < 3: return P
    keep = [0] * len(P); keep[0] = keep[-1] = 1; st = [(0, len(P) - 1)]
    while st:
        a, b = st.pop(); ax, ay = P[a]; bx, by = P[b]; dx, dy = bx - ax, by - ay; L = (dx * dx + dy * dy) or 1e-18
        best, bi = -1, -1
        for i in range(a + 1, b):
            px, py = P[i]; t = max(0, min(1, ((px - ax) * dx + (py - ay) * dy) / L)); qx, qy = ax + t * dx - px, ay + t * dy - py
            d = qx * qx + qy * qy
            if d > best: best, bi = d, i
        if bi > 0 and best > tol * tol: keep[bi] = 1; st += [(a, bi), (bi, b)]
    return [p for p, k in zip(P, keep) if k]
out = []
for f in json.load(open(sys.argv[1]))['features']:
    pr = f['properties']; iso = pr.get('ADM0_A3') or pr.get('ISO_A3')
    if iso not in C: continue
    g = f['geometry']; polys = g['coordinates'] if g['type'] == 'MultiPolygon' else [g['coordinates']]
    rings = []
    for poly in polys:
        r = poly[0]
        if len(r) < 4: continue
        s = dp(r, 0.0008)
        if len(s) >= 4: rings.append([[round(x, 4), round(y, 4)] for x, y in s])
    cc, ar, en = C[iso]
    xs = [p[0] for r in rings for p in r]; ys = [p[1] for r in rings for p in r]
    out.append({'cc': cc, 'ar': ar, 'en': en, 'bb': [min(xs), min(ys), max(xs), max(ys)], 'r': rings})
json.dump(out, sys.stdout, ensure_ascii=False, separators=(',', ':'))
