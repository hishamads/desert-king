// Heal a road graph extracted from vector tiles: split crossing segments and
// connect dangling ends to nearby roads, so the network becomes routable.
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <math.h>
#include <stdint.h>
typedef struct { int32_t a, b; int8_t c, lk, br; int32_t nm; } E;
static int32_t *NX, *NY; static long nn, ncap;
static E *ed; static long ne;
static void *rd(const char *f, long *cnt, int sz) { FILE *fp = fopen(f, "rb"); fseek(fp, 0, SEEK_END); long l = ftell(fp); fseek(fp, 0, SEEK_SET); void *p = malloc(l); fread(p, 1, l, fp); fclose(fp); *cnt = l / sz; return p; }
static long addnode(int32_t x, int32_t y) { if (nn >= ncap) { ncap *= 2; NX = realloc(NX, ncap * 4); NY = realloc(NY, ncap * 4); } NX[nn] = x; NY[nn] = y; return nn++; }
typedef struct { int32_t e; float t; int32_t n; } SP; static SP *sp; static long nsp, spcap;
static void addsp(int32_t e, float t, int32_t n) { if (nsp >= spcap) { spcap = spcap ? spcap * 2 : 1 << 20; sp = realloc(sp, spcap * sizeof(SP)); } sp[nsp].e = e; sp[nsp].t = t; sp[nsp].n = n; nsp++; }
#define CS 128
typedef struct { int64_t cell; int32_t e; } CE; static CE *ce; static long nce, cecap;
static void addce(int64_t c, int32_t e) { if (nce >= cecap) { cecap = cecap ? cecap * 2 : 1 << 22; ce = realloc(ce, cecap * sizeof(CE)); } ce[nce].cell = c; ce[nce].e = e; nce++; }
static int cmpce(const void *a, const void *b) { const CE *x = a, *y = b; return x->cell < y->cell ? -1 : x->cell > y->cell ? 1 : (x->e - y->e); }
static int cmpsp(const void *a, const void *b) { const SP *x = a, *y = b; if (x->e != y->e) return x->e - y->e; return x->t < y->t ? -1 : x->t > y->t; }
static int64_t ck(int64_t cx, int64_t cy) { return (cx << 32) | (cy & 0xffffffff); }
static long findcell(int64_t c) { long lo = 0, hi = nce; while (lo < hi) { long m = (lo + hi) / 2; if (ce[m].cell < c) lo = m + 1; else hi = m; } return lo; }
int main() {
  long t; int32_t *ea = rd("ea.bin", &ne, 4), *eb = rd("eb.bin", &t, 4); int8_t *ec = rd("ec.bin", &t, 1), *el = rd("el.bin", &t, 1), *ebr = rd("ebr.bin", &t, 1); int32_t *enm = rd("enm.bin", &t, 4);
  NX = rd("nx.bin", &nn, 4); NY = rd("ny.bin", &t, 4); ncap = nn; NX = realloc(NX, ncap * 4); NY = realloc(NY, ncap * 4);
  ed = malloc(ne * sizeof(E)); for (long i = 0; i < ne; i++) { ed[i].a = ea[i]; ed[i].b = eb[i]; ed[i].c = ec[i]; ed[i].lk = el[i]; ed[i].br = ebr[i]; ed[i].nm = enm[i]; }
  // grid
  for (long i = 0; i < ne; i++) {
    int64_t x0 = NX[ed[i].a], y0 = NY[ed[i].a], x1 = NX[ed[i].b], y1 = NY[ed[i].b];
    int64_t cx0 = (x0 < x1 ? x0 : x1) / CS, cx1 = (x0 > x1 ? x0 : x1) / CS, cy0 = (y0 < y1 ? y0 : y1) / CS, cy1 = (y0 > y1 ? y0 : y1) / CS;
    for (int64_t cx = cx0; cx <= cx1; cx++) for (int64_t cy = cy0; cy <= cy1; cy++) addce(ck(cx, cy), i);
  }
  qsort(ce, nce, sizeof(CE), cmpce);
  fprintf(stderr, "grid entries %ld\n", nce);
  // 1. crossings
  long ncross = 0;
  for (long s = 0; s < nce;) {
    long e2 = s; while (e2 < nce && ce[e2].cell == ce[s].cell) e2++;
    int64_t cx = ce[s].cell >> 32, cy = (int32_t)(ce[s].cell & 0xffffffff);
    for (long i = s; i < e2; i++) for (long j = i + 1; j < e2; j++) {
      E *p = &ed[ce[i].e], *q = &ed[ce[j].e];
      if (p->a == q->a || p->a == q->b || p->b == q->a || p->b == q->b) continue;
      if (p->br || q->br) continue;
      if ((p->c == 0 && !p->lk) || (q->c == 0 && !q->lk)) continue;   // motorways only via ramps
      double x1 = NX[p->a], y1 = NY[p->a], x2 = NX[p->b], y2 = NY[p->b], x3 = NX[q->a], y3 = NY[q->a], x4 = NX[q->b], y4 = NY[q->b];
      double d = (x2 - x1) * (y4 - y3) - (y2 - y1) * (x4 - x3); if (fabs(d) < 1e-9) continue;
      double ta = ((x3 - x1) * (y4 - y3) - (y3 - y1) * (x4 - x3)) / d, tb = ((x3 - x1) * (y2 - y1) - (y3 - y1) * (x2 - x1)) / d;
      if (ta <= 0.0 || ta >= 1.0 || tb <= 0.0 || tb >= 1.0) continue;
      double ix = x1 + ta * (x2 - x1), iy = y1 + ta * (y2 - y1);
      if ((int64_t)floor(ix / CS) != cx || (int64_t)floor(iy / CS) != cy) continue;   // count once
      long n = addnode((int32_t)lround(ix), (int32_t)lround(iy));
      addsp(ce[i].e, (float)ta, n); addsp(ce[j].e, (float)tb, n); ncross++;
    }
    s = e2;
  }
  fprintf(stderr, "crossings %ld\n", ncross);
  // 2. dangling ends → nearest road within TOL
  int32_t *deg = calloc(nn, 4); for (long i = 0; i < ne; i++) { deg[ed[i].a]++; deg[ed[i].b]++; }
  int32_t *own = malloc(nn * 4); for (long i = 0; i < nn; i++) own[i] = -1; for (long i = 0; i < ne; i++) { own[ed[i].a] = i; own[ed[i].b] = i; }
  const double TOL = 16;   // ≈ 17 m
  long nlink = 0; long nn0 = nn;
  E *extra = NULL; long nex = 0, excap = 0;
  for (long v = 0; v < nn0; v++) {
    if (deg[v] != 1) continue;
    double px = NX[v], py = NY[v]; int64_t cx = (int64_t)floor(px / CS), cy = (int64_t)floor(py / CS);
    double best = TOL * TOL; long be = -1; double bt = 0;
    for (int64_t gx = cx - 1; gx <= cx + 1; gx++) for (int64_t gy = cy - 1; gy <= cy + 1; gy++) {
      long k = findcell(ck(gx, gy));
      for (; k < nce && ce[k].cell == ck(gx, gy); k++) {
        E *q = &ed[ce[k].e]; if (q->a == v || q->b == v) continue;
        if (ce[k].e == own[v]) continue;
        double x1 = NX[q->a], y1 = NY[q->a], x2 = NX[q->b], y2 = NY[q->b], dx = x2 - x1, dy = y2 - y1, L = dx * dx + dy * dy;
        double tt = L > 0 ? ((px - x1) * dx + (py - y1) * dy) / L : 0; if (tt < 0) tt = 0; if (tt > 1) tt = 1;
        double qx = x1 + tt * dx - px, qy = y1 + tt * dy - py, dd = qx * qx + qy * qy;
        if (dd < best) { best = dd; be = ce[k].e; bt = tt; }
      }
    }
    if (be < 0) continue;
    E *q = &ed[be]; long target;
    double L = sqrt((double)(NX[q->b] - NX[q->a]) * (NX[q->b] - NX[q->a]) + (double)(NY[q->b] - NY[q->a]) * (NY[q->b] - NY[q->a]));
    if (bt * L < 3) target = q->a; else if ((1 - bt) * L < 3) target = q->b;
    else { target = addnode((int32_t)lround(NX[q->a] + bt * (NX[q->b] - NX[q->a])), (int32_t)lround(NY[q->a] + bt * (NY[q->b] - NY[q->a]))); addsp(be, (float)bt, target); }
    if (nex >= excap) { excap = excap ? excap * 2 : 1 << 18; extra = realloc(extra, excap * sizeof(E)); }
    E *src = &ed[own[v]]; extra[nex].a = v; extra[nex].b = target; extra[nex].c = src->c; extra[nex].lk = src->lk; extra[nex].br = 0; extra[nex].nm = src->nm; nex++;
    nlink++;
  }
  fprintf(stderr, "dangling links %ld\n", nlink);
  // 3. apply splits
  qsort(sp, nsp, sizeof(SP), cmpsp);
  FILE *fo = fopen("healed_edges.bin", "wb"); long nout = 0; long k = 0;
  for (long i = 0; i < ne; i++) {
    long prev = ed[i].a;
    while (k < nsp && sp[k].e < i) k++;
    while (k < nsp && sp[k].e == i) { if (sp[k].n != prev) { E o = ed[i]; o.a = prev; o.b = sp[k].n; fwrite(&o, sizeof(E), 1, fo); nout++; prev = sp[k].n; } k++; }
    if (prev != ed[i].b) { E o = ed[i]; o.a = prev; fwrite(&o, sizeof(E), 1, fo); nout++; }
  }
  for (long i = 0; i < nex; i++) if (extra[i].a != extra[i].b) { fwrite(&extra[i], sizeof(E), 1, fo); nout++; }
  fclose(fo);
  FILE *fx = fopen("healed_nx.bin", "wb"); fwrite(NX, 4, nn, fx); fclose(fx); fx = fopen("healed_ny.bin", "wb"); fwrite(NY, 4, nn, fx); fclose(fx);
  fprintf(stderr, "nodes %ld edges %ld (struct %zu)\n", nn, nout, sizeof(E));
  return 0;
}
