"""Writes version.json — read by the Android app's «تحديث التطبيق الآن» to fetch newer
app files from the GitHub site (no reinstall). Run after changing APP_VERSION."""
import json, re, os
v = re.search(r"const APP_VERSION = '([^']+)'", open('app.js', encoding='utf-8').read()).group(1)
files = ['index.html', 'app.js', 'style.css', 'sw.js', 'lang.js', 'manifest.json',
         'vector/index.json', 'vector/pois-core.json', 'كشتات-حسب-المنطقة.gpx'] + \
        sorted('lib/' + f for f in os.listdir('lib') if f.endswith(('.js', '.css')))
for f in files: assert os.path.isfile(f), f
kb = sum(os.path.getsize(f) for f in files) // 1024
json.dump({'v': v, 'kb': kb, 'files': files}, open('version.json', 'w', encoding='utf-8'), ensure_ascii=False, indent=1)
print(v, kb, 'KB', len(files), 'files')
