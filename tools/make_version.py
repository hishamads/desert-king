"""Writes version.json — read by the Android app's «تحديث التطبيق الآن»: it compares the
file fingerprints with its own copy and downloads ONLY the files that changed (whole
files; the vector map is stored on GitHub in parts and joined by the app).
Run after changing APP_VERSION or any listed file."""
import json, re, os, hashlib
v = re.search(r"const APP_VERSION = '([^']+)'", open('app.js', encoding='utf-8').read()).group(1)
files = ['index.html', 'app.js', 'style.css', 'sw.js', 'lang.js', 'manifest.json',
         'vector/index.json', 'vector/borders.json'] + (['vector/cams.json'] if os.path.exists('vector/cams.json') else []) + [ 'vector/pois-core.json', 'vector/search.json', 'vector/roads.bin'] + (['vector/roads-dir.bin'] if os.path.exists('vector/roads-dir.bin') else []) + [
         'كشتات-حسب-المنطقة.gpx'] + (['vector/landmarks.json'] if os.path.exists('vector/landmarks.json') else []) + sorted('lib/' + f for f in os.listdir('lib') if f.endswith(('.js', '.css')))
def h_of(paths):
    h = hashlib.sha1(); n = 0
    for p in paths:
        with open(p, 'rb') as fh:
            for b in iter(lambda: fh.read(1 << 20), b''): h.update(b); n += len(b)
    return h.hexdigest()[:16], n
out = []
for f in files:
    h, n = h_of([f]); out.append({'p': f, 'h': h, 's': n})
idx = json.load(open('vector/index.json'))
parts = ['vector/' + p for p in idx['parts']]
h, n = h_of(parts)
out.append({'p': 'vector/ksa.pmtiles', 'h': h, 's': n, 'parts': parts})
apk = json.load(open('tools/apk.json')) if os.path.exists('tools/apk.json') else None
json.dump(dict({'v': v, 'files': out}, **({'apk': apk} if apk else {})), open('version.json', 'w', encoding='utf-8'), ensure_ascii=False, indent=1)
print(v, len(out), 'files', sum(f['s'] for f in out) >> 20, 'MB total')
