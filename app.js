/* =====================================================================
 * ملاحة أبو فيصل — app.js
 * ---------------------------------------------------------------------
 * Offline-first desert navigation & GPS track recorder (vanilla JS).
 *
 * Module map (each is a plain object with methods):
 *   §1  Constants & configuration
 *   §2  Geo / formatting utilities
 *   §3  Store       — IndexedDB persistence (localStorage fallback)
 *   §4  S           — single in-memory application state
 *   §5  UI          — toast, sheets, frame scheduler
 *   §6  GPS         — watchPosition, speed/course derivation
 *   §7  Heading     — compass (DeviceOrientation) + GPS course fusion
 *   §8  Recorder    — start/pause/resume/save, jitter & battery filters
 *   §9  Waypoints   — save/delete/categories
 *   §10 Guide       — go-to point, follow track, backtrack (العودة على الأثر)
 *   §11 MapView     — Leaflet map, layers, markers, auto radar fallback
 *   §12 Radar       — canvas coordinate grid + tactical radar (no tiles)
 *   §13 Offline     — "حفظ المنطقة" tile pre-caching (Cache Storage)
 *   §14 GPX         — export / import (Garmin & Google Earth compatible)
 *   §15 WakeLock    — keep the screen on (iOS 16.4+, Android, desktop)
 *   §16 Lists       — waypoint / track / region list rendering
 *   §17 Telemetry   — live data bar
 *   §18 Actions     — every button (data-act="...") handler
 *   §19 Boot        — startup sequence & Service Worker registration
 * ===================================================================== */
'use strict';

/* =====================================================================
 * §1 CONSTANTS & CONFIGURATION
 * ===================================================================== */
const APP_VERSION = '3.81.0';
/** National Address (SPL) API key embedded by default — the one in Settings wins if set. */
const DEFAULT_NAT_KEY = '';
// Vector tiles on dense phone screens: drawn at 2× (sharp enough, ¼ less memory than 3× per tile → 2.25× less),
// and fewer off-screen tiles kept, so zooming out with a long route can't run the phone out of memory.
const TILE_DPR = Math.min(window.devicePixelRatio || 1, 2);
const TILE_BUF = (window.devicePixelRatio || 1) > 2 || /iP(hone|ad|od)/.test(navigator.userAgent) ? 1 : 3;
// Google Places key (owner's Google Cloud project, limited to this site and to Places API (New))
const DEFAULT_GKEY = '';


/* Android APK bridge: speech via Android TextToSpeech (WebView has no speechSynthesis) */
(function () {
  if (!window.AndroidApp || !AndroidApp.speak) return;   // WebView's own speechSynthesis is a silent stub
  window.SpeechSynthesisUtterance = function (t) { this.text = t; this.lang = 'ar-SA'; this.rate = 1; this.pitch = 1; this.volume = 1; this.voice = null; };
  const voices = [{ name: 'Android عربي', lang: 'ar-SA', localService: true, default: true }, { name: 'Android English', lang: 'en-US', localService: true, default: false }];
  const shim = {
    pending: false, speaking: false, paused: false,
    getVoices() { return voices; },
    speak(u) {
      if (!u || !(u.volume > 0) || !String(u.text || '').trim()) return;
      const go = () => { try { AndroidApp.speak(String(u.text), (u.voice && u.voice.lang) || u.lang || 'ar-SA', +u.rate || 1, +u.pitch || 1, +u.volume); } catch (e) {} };
      go();
      // the engine may still be starting (first words after launch were lost): try once more
      try { if (AndroidApp.ttsInfo && /غير جاهز/.test(AndroidApp.ttsInfo())) setTimeout(go, 1500); } catch (e) {}
      if (typeof u.onend === 'function') setTimeout(() => u.onend({}), 400 + String(u.text).length * 70);
    },
    cancel() { try { AndroidApp.stopSpeak(); } catch (e) {} },
    pause() {}, resume() {},
    addEventListener(t, f) { if (t === 'voiceschanged') setTimeout(f, 300); },
    removeEventListener() {}
  };
  try { Object.defineProperty(window, 'speechSynthesis', { value: shim, configurable: true, writable: true }); } catch (e) { window.speechSynthesis = shim; }
})();



/* =========================================================================
 * Place layers on the map («الأماكن على الخريطة»).
 *  • Core (bundled with the app, work offline from the first run, on by default):
 *    fuel, hospitals, health centres, clinics, pharmacies — ./vector/pois-core.json
 *  • Extra (downloaded once, then offline; off by default):
 *    supermarkets, groceries, cafes — ./vector/pois-extra.json
 *  Each kind can be shown/hidden in Settings. If a data file isn't available the
 *  same data is fetched once from OpenStreetMap (Overpass) and kept in IndexedDB.
 * ========================================================================= */
const POI_KINDS = {
  fuel:        { label: 'محطة وقود',        plural: 'محطات الوقود',          icon: '⛽', color: '#e8590c', core: true,  minZ: 9 },
  hospital:    { label: 'مستشفى',           plural: 'المستشفيات',            icon: '🏥', color: '#d6336c', core: true,  minZ: 8 },
  hc:          { label: 'مركز صحي',         plural: 'المراكز والوحدات الصحية', icon: '⚕️', color: '#0ca678', core: true,  minZ: 10 },
  clinic:      { label: 'عيادة / مستوصف',   plural: 'العيادات الطبية',         icon: '🩺', color: '#1c7ed6', core: true,  minZ: 11 },
  pharmacy:    { label: 'صيدلية',           plural: 'الصيدليات',             icon: '💊', color: '#2f9e44', core: true,  minZ: 11 },
  supermarket: { label: 'سوبرماركت',        plural: 'السوبرماركت',           icon: '🛒', color: '#7048e8', core: false, minZ: 11 },
  grocery:     { label: 'بقالة',            plural: 'البقالات',              icon: '🏪', color: '#f08c00', core: false, minZ: 12 },
  cafe:        { label: 'مقهى',             plural: 'المقاهي',               icon: '☕', color: '#8d5524', core: false, minZ: 12 },
  hotel:       { label: 'فندق / سكن',       plural: 'الفنادق والشقق',         icon: '🏨', color: '#5f3dc4', core: false, set: 'tour', minZ: 11 },
  mall:        { label: 'مجمع تجاري',       plural: 'المجمعات التجارية',      icon: '🛍️', color: '#c2255c', core: false, set: 'tour', minZ: 10 },
  tour:        { label: 'مكان سياحي',       plural: 'الأماكن السياحية',       icon: '🏛️', color: '#0b7285', core: false, set: 'tour', minZ: 10 }
};
/** Which download set a kind belongs to: core (bundled), extra (shops/cafes), tour (hotels, malls, tourism). */
const poiSet = k => POI_KINDS[k].core ? 'core' : (POI_KINDS[k].set || 'extra');
const POI_OVERPASS = {
  fuel: 'nwr["amenity"="fuel"](area.a);',
  hospital: 'nwr["amenity"="hospital"](area.a);',
  hc: 'nwr["healthcare"="centre"](area.a);',
  clinic: 'nwr["amenity"~"^(clinic|doctors|dentist)$"](area.a);',
  pharmacy: 'nwr["amenity"="pharmacy"](area.a);',
  supermarket: 'nwr["shop"~"^(supermarket|hypermarket|wholesale)$"](area.a);',
  grocery: 'nwr["shop"~"^(convenience|grocery|general)$"](area.a);',
  cafe: 'nwr["amenity"="cafe"](area.a);nwr["shop"="coffee"](area.a);',
  hotel: 'nwr["tourism"~"^(hotel|motel|guest_house|apartment|hostel|chalet|resort)$"](area.a);',
  mall: 'nwr["shop"~"^(mall|department_store)$"](area.a);',
  tour: 'nwr["tourism"~"^(attraction|museum|viewpoint|theme_park|zoo|gallery|aquarium)$"](area.a);nwr["historic"~"^(castle|fort|monument|archaeological_site|ruins|memorial)$"](area.a);'
};

const Poi = {
  data: {},            // kind → [[lat, lon, name, brand], …]  (all sets merged)
  sets: {},            // set name (core, extra, tour, pk:<country>) → { kind → rows }
  t: { core: 0, extra: 0, tour: 0 },
  group: null, loading: {},

  on(k) {
    const s = S.settings.poi || {};
    if (k in s) return !!s[k];
    if (k === 'fuel' && S.settings.showFuel === false) return false;
    return !!POI_KINDS[k].core;
  },
  set(k, v) { S.settings.poi = Object.assign({}, S.settings.poi || {}, { [k]: !!v }); saveSettings(); },
  has(k) { return !!(this.data[k] && this.data[k].length); },
  count(k) { return this.data[k] ? this.data[k].length : 0; },
  get pts() { return this.data.fuel || null; },          // old name, still used here and there

  /** All loaded points of the shown kinds near (lat, lon) within r metres, nearest first. */
  near(lat, lon, r, kinds) {
    const out = [], dLat = r / 111000, dLon = r / (111000 * Math.cos(lat * Math.PI / 180));
    for (const k of kinds || Object.keys(POI_KINDS)) {
      for (const p of this.data[k] || []) {
        if (Math.abs(p[0] - lat) > dLat || Math.abs(p[1] - lon) > dLon) continue;
        const d = haversine(lat, lon, p[0], p[1]); if (d <= r) out.push({ k, p, d });
      }
    }
    return out.sort((a, b) => a.d - b.d);
  },
  title(k, p) { return p[2] || p[3] || POI_KINDS[k].label; },
  sub(k, p) { return POI_KINDS[k].label + (p[2] && p[3] ? ' · ' + p[3] : ''); },
  open(k, p) { Place.openNamed({ lat: p[0], lon: p[1], name: this.title(k, p), icon: POI_KINDS[k].icon, label: this.sub(k, p) }); },

  async init() {
    try {
      const names = ['core', 'extra', 'tour'].concat(Object.keys((typeof Packs !== 'undefined' && Packs.installed) || {}).map(c => 'pk:' + c));
      for (const set of names) {
        const rec = await Vector.get('__poi_' + set);
        if (rec && rec.data) { this.sets[set] = rec.data; this.t[set] = rec.t || 0; }
      }
      if (!this.sets.core) { const old = await Vector.get('__fuel'); if (old && old.pts) this.sets.legacy = { fuel: old.pts }; }
      this.merge();
    } catch (e) {}
    if (MapView.map) {
      if (!MapView.map.getPane('fuel')) { const pn = MapView.map.createPane('fuel'); pn.style.zIndex = 450; }
      this.group = L.layerGroup().addTo(MapView.map);
      MapView.map.on('moveend zoomend', () => this.draw(true));
    }
    // Core layers ship with the app: read them from the bundled file the first time (no internet needed).
    if (!this.t.core) await this.loadFile('core', true);
    this.draw(); this.refreshUI();
    if (!this.t.core) { setTimeout(() => this.fromOverpass('core', false), 5000); addEventListener('online', () => { if (!this.t.core) this.fromOverpass('core', false); }); }
  },

  /** Read ./vector/pois-<set>.json (bundled / same site). */
  async loadFile(set, silent) {
    try {
      const r = await fetch(`./vector/pois-${set}.json`, { cache: 'no-cache' });
      if (!r.ok) return false;
      const j = await r.json(); if (!j || !j.d || !j.kinds) return false;
      const data = {}; j.kinds.forEach(k => { data[k] = []; });
      for (const row of j.d) data[j.kinds[row[2]]].push([row[0], row[1], row[3] || '', row[4] || '']);
      await this.store(set, data, (j.t || 0) * 1000 || Date.now());
      if (!silent) this.doneToast(set, data);
      return true;
    } catch (e) { return false; }
  },

  merge() {
    const d = {};
    for (const set of Object.keys(this.sets)) {
      if (set === 'legacy' && this.sets.core) continue;
      for (const k of Object.keys(this.sets[set])) { if (!POI_KINDS[k]) continue; (d[k] || (d[k] = [])).push(...this.sets[set][k]); }
    }
    this.data = d;
  },
  async store(set, data, t) {
    this.sets[set] = data; this.t[set] = t; this.merge();
    try { await Vector.put({ name: '__poi_' + set, data, t }); } catch (e) {}
    this._drawn = null; this.draw(); this.refreshUI();
  },
  async dropSet(set) {
    delete this.sets[set]; delete this.t[set]; this.merge();
    try { await Vector._req('readwrite', st => st.delete('__poi_' + set)); } catch (e) {}
    this._drawn = null; this.draw(); this.refreshUI();
  },
  doneToast(set, data) {
    const n = Object.values(data).reduce((a, b) => a + b.length, 0);
    UI.toast(`✓ تم حفظ ${n.toLocaleString('ar')} مكان — تظهر على الخريطة بدون إنترنت`, 4000);
  },

  /** Download a set once (extra = supermarkets, groceries, cafes). */
  async download(set) {
    if (this.loading[set]) return;
    if (navigator.onLine === false) { UI.toast('التنزيل يحتاج إنترنت مرة واحدة فقط'); return; }
    this.loading[set] = true; this.refreshUI();
    UI.toast('⏳ جارٍ تنزيل الأماكن…', 4000);
    const ok = (await this.loadFile(set, false)) || (await this.fromOverpass(set, true));
    if (ok) {                                   // show what was just downloaded (unless switched off before)
      const sp = S.settings.poi || {};
      Object.keys(POI_KINDS).filter(k => poiSet(k) === set && !(k in sp)).forEach(k => this.set(k, true));
    }
    this.loading[set] = false; this.refreshUI(); this.draw();
    if (!ok) UI.toast('تعذّر التنزيل — حاول لاحقاً');
  },

  /** «تحديث الأماكن الآن» — only when the user asks; runs in the background (you can keep
   *  using the map), fresh from OpenStreetMap, falling back to the copy on the site. */
  async updateNow() {
    if (this.loading.update) return;
    if (navigator.onLine === false) { UI.toast('التحديث يحتاج إنترنت'); return; }
    this.loading.update = true; this.refreshUI();
    UI.toast('🔄 جارٍ تحديث الأماكن في الخلفية — يمكنك متابعة استخدام الخريطة', 4500);
    const sets = ['core'];
    if (this.sets.extra) sets.push('extra');
    if (this.sets.tour) sets.push('tour');
    let ok = 0;
    for (const set of sets) if ((await this.fromOverpass(set, false)) || (await this.loadFile(set, true))) ok++;
    this.loading.update = false; this.refreshUI();
    const n = Object.keys(POI_KINDS).reduce((a, k) => a + this.count(k), 0);
    UI.toast(ok ? `✓ تم تحديث الأماكن (${n.toLocaleString('ar')} مكان)` : 'تعذّر التحديث — حاول لاحقاً', 4500);
  },

  /** Fallback: build a set straight from OpenStreetMap. */
  async fromOverpass(set, loud) {
    if (navigator.onLine === false) return false;
    const kinds = Object.keys(POI_KINDS).filter(k => poiSet(k) === set);
    const q = '[out:json][timeout:300];area["ISO3166-1"="SA"][admin_level=2]->.a;(' + kinds.map(k => POI_OVERPASS[k]).join('') + ');out center tags;';
    const kindOf = t => {
      const a = t.amenity, s = t.shop, h = t.healthcare;
      if (a === 'fuel') return 'fuel'; if (a === 'pharmacy') return 'pharmacy'; if (a === 'hospital') return 'hospital';
      if (h === 'centre' || /مركز\s*(الرعاية|صحي|الصحي)|رعاية\s*صحية/.test(t.name || '')) return 'hc';
      if (/^(clinic|doctors|dentist)$/.test(a || '')) return 'clinic';
      if (/^(mall|department_store)$/.test(s || '')) return 'mall';
      if (/^(hotel|motel|guest_house|apartment|hostel|chalet|resort)$/.test(t.tourism || '')) return 'hotel';
      if (t.tourism || t.historic) return 'tour';
      if (/^(supermarket|hypermarket|wholesale)$/.test(s || '')) return 'supermarket';
      if (/^(convenience|grocery|general)$/.test(s || '')) return 'grocery';
      if (a === 'cafe' || s === 'coffee') return 'cafe';
      return null;
    };
    for (const ep of ['https://overpass-api.de/api/interpreter', 'https://overpass.kumi.systems/api/interpreter', 'https://maps.mail.ru/osm/tools/overpass/api/interpreter']) {
      try {
        const r = await fetch(ep, { method: 'POST', body: 'data=' + encodeURIComponent(q), headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
        if (!r.ok) continue;
        const j = await r.json(); const data = {}; kinds.forEach(k => { data[k] = []; });
        for (const e of j.elements || []) {
          const t = e.tags || {}, k = kindOf(t); if (!k || !data[k]) continue;
          const c = e.lat != null ? e : (e.center || {}); if (c.lat == null) continue;
          const name = (t['name:ar'] || t.name || t['name:en'] || '').trim(), br = (t['brand:ar'] || t.brand || '').trim();
          data[k].push([Math.round(c.lat * 1e5) / 1e5, Math.round(c.lon * 1e5) / 1e5, name, br === name ? '' : br]);
        }
        if (Object.values(data).reduce((a, b) => a + b.length, 0) < 50) continue;
        await this.store(set, data, Date.now());
        if (loud) this.doneToast(set, data);
        return true;
      } catch (e) {}
    }
    return false;
  },

  draw(fromMove) {
    const m = MapView.map; if (!m || !this.group) return;
    const z = m.getZoom(), vb = m.getBounds();
    // while driving the map moves all the time: redraw only when the view leaves what was drawn
    if (fromMove && this._drawn && Math.abs(this._drawn.z - z) < 0.01 && this._drawn.b.contains(vb) && S.view === 'map') return;
    this.group.clearLayers();
    if (S.view !== 'map') { this._drawn = null; return; }
    const b = vb.pad(0.6), big = z >= 13;
    this._drawn = { z, b };
    let budget = big ? 500 : 1500;
    for (const k of Object.keys(POI_KINDS)) {
      const K = POI_KINDS[k];
      if (!this.on(k) || !this.data[k] || z < K.minZ) continue;
      const thin = z < 12, seen = thin ? new Set() : null;           // far out: one dot per ~24 px cell, so a district isn't a carpet of dots
      for (const p of this.data[k]) {
        if (budget <= 0) return;
        if (!b.contains([p[0], p[1]])) continue;
        if (thin) { const q = m.project([p[0], p[1]], z), key = Math.floor(q.x / 24) + ':' + Math.floor(q.y / 24); if (seen.has(key)) continue; seen.add(key); }
        budget--;
        const mk = big
          ? L.marker([p[0], p[1]], { pane: 'fuel', icon: L.divIcon({ className: 'fuel-ic poi-ic', html: K.icon, iconSize: [26, 26], iconAnchor: [13, 13] }) })
          : L.circleMarker([p[0], p[1]], { pane: 'fuel', radius: z >= 11 ? 5 : 3.5, color: '#fff', weight: 1.5, fillColor: K.color, fillOpacity: 1 });
        mk.on('click', () => this.open(k, p));
        this.group.addLayer(mk);
      }
    }
  },

  /** Settings: one switch per kind + download button for the extra set. */
  renderSettings() {
    const box = document.getElementById('poi-switches'); if (!box) return;
    box.innerHTML = Object.keys(POI_KINDS).map(k => {
      const K = POI_KINDS[k], n = this.count(k);
      const note = n ? `${n.toLocaleString('ar')} مكان محفوظ` : (K.core ? 'مدمجة مع البرنامج' : 'تحتاج تنزيلاً مرة واحدة (اختياري)');
      return `<label class="switch-row"><span>${K.icon} ${K.plural}<small class="muted" style="display:block;font-size:11px">${note}</small></span><input type="checkbox" data-poi="${k}"${this.on(k) ? ' checked' : ''}></label>`;
    }).join('');
    box.querySelectorAll('input[data-poi]').forEach(i => i.addEventListener('change', () => {
      const k = i.dataset.poi; this.set(k, i.checked);
      if (i.checked && !this.sets[poiSet(k)]) this.download(poiSet(k));
      this.draw();
    }));
  },
  refreshUI() {
    this.renderSettings();
    const h = document.getElementById('fuel-hint');
    if (h) {
      const nc = ['fuel', 'hospital', 'hc', 'clinic', 'pharmacy'].reduce((a, k) => a + this.count(k), 0);
      h.textContent = nc ? `المدمجة: ${nc.toLocaleString('ar')} مكان على الجهاز — تعمل بدون إنترنت.` : 'جارٍ تجهيز الأماكن المدمجة…';
    }
    const bu = document.getElementById('btn-poi-update');
    if (bu) {
      bu.disabled = !!this.loading.update;
      const t = Math.max(this.t.core || 0, this.t.extra || 0);
      bu.textContent = this.loading.update ? '⏳ جارٍ التحديث في الخلفية…' : '🔄 تحديث الأماكن الآن' + (t ? ` (آخر تحديث ${new Date(t).toLocaleDateString('ar-SA-u-ca-gregory')})` : '');
    }
    const bt = document.getElementById('btn-poi-tour');
    if (bt) {
      const nt = ['hotel', 'mall', 'tour'].reduce((a, k) => a + ((this.sets.tour && this.sets.tour[k]) ? this.sets.tour[k].length : 0), 0);
      bt.disabled = !!this.loading.tour;
      bt.textContent = this.loading.tour ? '⏳ جارٍ التنزيل…' : nt ? `🔄 تحديث الفنادق والمجمعات والأماكن السياحية (${nt.toLocaleString('ar')})` : '⬇ تنزيل الفنادق والمجمعات التجارية والأماكن السياحية (اختياري)';
    }
    const bx = document.getElementById('btn-poi-extra');
    if (bx) {
      const ne = ['supermarket', 'grocery', 'cafe'].reduce((a, k) => a + this.count(k), 0);
      bx.disabled = !!this.loading.extra;
      bx.textContent = this.loading.extra ? '⏳ جارٍ التنزيل…' : ne ? `🔄 تحديث السوبرماركت والبقالات والمقاهي (${ne.toLocaleString('ar')})` : '⬇ تنزيل السوبرماركت والبقالات والمقاهي (مرة واحدة)';
    }
  }
};
const Fuel = Poi;      // older code paths


/* =========================================================================
 * 3D (tilted) driving view — the map is tilted back like Google Maps' driving
 * mode: you see the road ahead to the horizon, your position sits low on the
 * screen. Pure CSS perspective on the map element (works on old WebViews too).
 * ========================================================================= */
/* 3D car («سيارة ثلاثية الأبعاد»): in the tilted view the position marker becomes a real 3D
 * car — a plane that copies the tilted map, holding stacked layers (body, cabin, lights) lifted
 * off the ground with translateZ, so it has height and you see its back with red tail lights. */
const CAR_COLORS = {      // body, side shade, dark
  blue: ['#3b8cff', '#1f63c9', '#0c3f93'], red: ['#ff5a4f', '#d8322a', '#8f1712'], white: ['#ffffff', '#d9dee5', '#9aa3ad'],
  black: ['#4a4f57', '#2a2e34', '#111317'], silver: ['#e3e7ec', '#b4bcc6', '#79838f'], green: ['#3ccf7a', '#20a35a', '#0f6b38'],
  yellow: ['#ffd43b', '#f0b400', '#a87b00'], orange: ['#ff922b', '#e8590c', '#9c3c06']
};
const CAR_COLOR_NAMES = { blue: 'أزرق', red: 'أحمر', white: 'أبيض', black: 'أسود', silver: 'فضي', green: 'أخضر', yellow: 'أصفر', orange: 'برتقالي' };

const Car3D = {
  el: null, car: null,
  /** One CSS-3D box: roof + 4 walls standing on the ground (z), centred at (x, y). */
  box(x, y, z, w, l, h, cls, faces) {
    faces = faces || {};
    const f = (c, st, inner) => `<i class="c3f ${cls} ${c}" style="${st}">${inner || ''}</i>`;
    return `<div class="c3g" style="transform:translate3d(${x}px,${y}px,${z}px)">` +
      f('top', `left:${-w / 2}px;top:${-l / 2}px;width:${w}px;height:${l}px;transform:translateZ(${h}px)`, faces.top) +
      f('rear', `left:${-w / 2}px;top:${l / 2 - h}px;width:${w}px;height:${h}px;transform-origin:50% 100%;transform:rotateX(-90deg)`, faces.rear) +
      f('front', `left:${-w / 2}px;top:${-l / 2}px;width:${w}px;height:${h}px;transform-origin:50% 0;transform:rotateX(90deg)`, faces.front) +
      f('side', `left:${-w / 2}px;top:${-l / 2}px;width:${h}px;height:${l}px;transform-origin:0 50%;transform:rotateY(-90deg)`, faces.side) +
      f('side', `left:${w / 2 - h}px;top:${-l / 2}px;width:${h}px;height:${l}px;transform-origin:100% 50%;transform:rotateY(90deg)`, faces.side) +
      '</div>';
  },
  /** Sloped glass / roof cabin (like Google's 3D cars): flat roof between rf..rr, windshield
   *  hinged at yfb, rear glass hinged at rb, trapezoid side windows. z0 = cabin base height. */
  cabin(w, yfb, rf, rr, rb, z0, h, glassRear) {
    const L = rb - yfb, d1 = rf - yfb, d2 = rb - rr;
    const hw = Math.hypot(d1, h), hr = Math.hypot(d2, h);
    const aw = Math.atan2(h, d1) * 180 / Math.PI, ar = Math.atan2(h, d2) * 180 / Math.PI;
    const f = (c, st, inner) => `<i class="c3f c3-cb ${c}" style="${st}">${inner || ''}</i>`;
    const sideL = `polygon(0px 0px, 0px ${L}px, ${h}px ${rr - yfb}px, ${h}px ${d1}px)`;
    const sideR = `polygon(${h}px 0px, ${h}px ${L}px, 0px ${rr - yfb}px, 0px ${d1}px)`;
    return f('wind', `left:${-w / 2}px;top:${yfb}px;width:${w}px;height:${hw}px;transform-origin:50% 0;transform:translateZ(${z0}px) rotateX(${aw}deg)`) +
      f(glassRear ? 'wind rearg' : 'body-c', `left:${-w / 2}px;top:${rb - hr}px;width:${w}px;height:${hr}px;transform-origin:50% 100%;transform:translateZ(${z0}px) rotateX(${-ar}deg)`) +
      f('roof', `left:${-w / 2}px;top:${rf}px;width:${w}px;height:${rr - rf}px;transform:translateZ(${z0 + h}px)`) +
      f('sidew', `left:${-w / 2}px;top:${yfb}px;width:${h}px;height:${L}px;transform-origin:0 50%;transform:translateZ(${z0}px) rotateY(-90deg);clip-path:${sideL};-webkit-clip-path:${sideL}`) +
      f('sidew', `left:${w / 2 - h}px;top:${yfb}px;width:${h}px;height:${L}px;transform-origin:100% 50%;transform:translateZ(${z0}px) rotateY(90deg);clip-path:${sideR};-webkit-clip-path:${sideR}`);
  },
  /** Extruded flat shape (arrow): stacked clipped slabs + a lighter top with a white rim. */
  slabShape(w, l, h, clip, cls) {
    let out = '';
    const sl = (z, c, extra) => `<i class="c3f ${cls} ${c}" style="left:${-w / 2}px;top:${-l / 2}px;width:${w}px;height:${l}px;clip-path:${clip};-webkit-clip-path:${clip};transform:translateZ(${z}px)${extra || ''}"></i>`;
    for (let z = 1; z < h; z++) out += sl(z, 'wall');
    out += sl(h - 0.2, 'rim', ' scale(1.16)') + sl(h, 'top');
    return out;
  },
  build() {
    this.el = document.getElementById('car3d'); if (!this.el) return;
    const st = ME_STYLES[S.settings.meStyle] ? S.settings.meStyle : 'car';
    this.style = st;
    const col = CAR_COLORS[S.settings.carColor] || CAR_COLORS.blue;
    this.el.style.setProperty('--c1', col[0]); this.el.style.setProperty('--c2', col[1]); this.el.style.setProperty('--c3', col[2]);
    let parts = '', bb = '', ground = '<i class="c3-shadow"></i>', beam = '', cone = '';
    if (st === 'car' || st === 'suv' || st === 'pickup') {
      const model = st === 'pickup' ? 'pickup' : st === 'suv' ? 'suv' : 'sedan';
      const W = model === 'sedan' ? 34 : 36, L = model === 'sedan' ? 72 : 76, Hb = model === 'suv' ? 15 : 12, zb = 4;
      const wheel = (x, y) => this.box(x, y, 0, 7, 15, 10, 'c3-wh');
      parts = wheel(-W / 2 + 3, -L / 2 + 14) + wheel(W / 2 - 3, -L / 2 + 14) + wheel(-W / 2 + 3, L / 2 - 14) + wheel(W / 2 - 3, L / 2 - 14) +
        this.box(0, 0, zb, W, L, Hb, 'c3-bd', {
          rear: '<b class="tl l"></b><b class="tl r"></b><b class="plate"></b>',
          front: '<b class="hl l"></b><b class="hl r"></b><b class="grill"></b>' });
      const zc = zb + Hb, yF = -L / 2;
      if (model === 'sedan') parts += this.cabin(W - 5, yF + 22, yF + 34, yF + 52, yF + 62, zc, 10, true);
      else if (model === 'suv') parts += this.cabin(W - 4, yF + 20, yF + 30, yF + 70, yF + 73, zc, 12, true);
      else parts += this.cabin(W - 4, yF + 20, yF + 29, yF + 40, yF + 44, zc, 11, true) +
        `<i class="c3f c3-bed" style="left:${-W / 2 + 3}px;top:${yF + 46}px;width:${W - 6}px;height:${L - 49}px;transform:translateZ(${zc + 0.3}px)"></i>` +
        this.box(-W / 2 + 1.5, yF + 46 + (L - 49) / 2, zc, 3, L - 49, 5, 'c3-bd') + this.box(W / 2 - 1.5, yF + 46 + (L - 49) / 2, zc, 3, L - 49, 5, 'c3-bd') +
        this.box(0, L / 2 - 2, zc, W - 3, 3, 5, 'c3-bd');
      beam = '<i class="c3-beam"></i>';
    } else if (st === 'bike') {
      parts = this.box(0, -17, 0, 4, 14, 13, 'c3-wh') + this.box(0, 17, 0, 4, 14, 13, 'c3-wh') +
        this.box(0, 0, 6, 9, 30, 7, 'c3-bd', { rear: '<b class="tl c"></b>', front: '<b class="hl c"></b>' }) +
        this.box(0, 7, 13, 8, 11, 2, 'c3-seat') + this.box(0, -11, 13, 22, 3, 3, 'c3-bar') +
        this.box(0, 5, 15, 11, 8, 13, 'c3-rider') + this.box(0, 4, 28, 8, 8, 8, 'c3-helmet');
      beam = '<i class="c3-beam narrow"></i>';
      ground = '<i class="c3-shadow bike"></i>';
    } else if (st === 'arrow') {
      parts = this.slabShape(36, 42, 7, 'polygon(50% 0, 100% 100%, 50% 76%, 0 100%)', 'c3-arrow');
      ground = '<i class="c3-shadow arrow"></i>';
    } else if (st === 'dot') {
      cone = '<i class="c3-cone"></i>';
      bb = '<div class="c3-ball"></div>';
      ground = '<i class="c3-shadow dot"></i>';
    } else {                       // walking person
      cone = '<i class="c3-cone"></i>';
      bb = `<svg class="c3-walker" viewBox="0 0 30 56" width="30" height="56">
        <circle cx="15" cy="7" r="6" fill="#ffd8a8" stroke="#fff" stroke-width="1.5"/>
        <path d="M9 16 Q15 13 21 16 L22 33 L8 33 Z" fill="${col[1]}" stroke="#fff" stroke-width="1.5"/>
        <path d="M10 33 L8 53 M20 33 L22 53" stroke="${col[2]}" stroke-width="5" stroke-linecap="round"/>
        <path d="M9 18 L4 30 M21 18 L26 30" stroke="${col[1]}" stroke-width="4" stroke-linecap="round"/></svg>`;
      ground = '<i class="c3-shadow dot"></i>';
    }
    this.el.innerHTML = `<div class="c3"><i class="c3-pulse"></i><div class="c3-rot">${beam}${ground}${cone}<div class="c3-lean">${parts}</div></div>` +
      (bb ? `<div class="c3-bb">${bb}</div>` : '') + '</div>';
    this.car = this.el.firstElementChild;
    this.rot = this.car.querySelector('.c3-rot'); this.lean = this.car.querySelector('.c3-lean'); this.bbEl = this.car.querySelector('.c3-bb');
    this.el.className = 'st-' + st;
  },
  rebuild() { this.el = null; this.build(); this.update(); },
  active() {
    return !!(View3D.on() && S.view === 'map' && S.pos && MapView.map);
  },
  /** Size follows the zoom (bigger close up, smaller zoomed out), within sensible limits. */
  scale() {
    const z = MapView.map ? MapView.map.getZoom() : 16;
    const st = S.settings.meStyle || 'car', base = (st === 'dot' || st === 'walk') ? 0.95 : 0.72;
    return base * Math.max(0.9, Math.min(1.15, Math.pow(2, (z - 16) * 0.1)));
  },
  /** Like Google: the car stays about as wide as a main road (a little wider), growing only
   *  slightly when you zoom in and shrinking slightly when you zoom out. */
  scale3d() {
    const z = MapView.map ? MapView.map.getZoom() : 16;
    return Math.max(0.55, Math.min(0.75, 0.62 * Math.pow(2, (z - 16) * 0.12)));
  },
  update() {
    const sc = this.scale();
    const mi = document.querySelector('.me');
    if (mi) {
      mi.style.setProperty('--mes', sc.toFixed(3));                                         // flat marker too
      mi.classList.toggle('stopped', !!S.pos && !(S.pos.speed > 0.4));
    }
    if (!this.el || this.style !== (ME_STYLES[S.settings.meStyle] ? S.settings.meStyle : 'car')) this.build();
    if (!this.el) return;
    const on = this.active();
    this.el.style.display = on ? 'block' : 'none';
    document.body.classList.toggle('car3d-on', on);
    if (!on) return;
    const np = MapView.navPos || S.pos, m = MapView.map, p = m.latLngToContainerPoint([np.lat, np.lon]);
    // the overlay is a zero-size plane at the map's pivot (bottom-centre): place the car relative to it
    const me = m.getContainer(), stg = document.getElementById('stage');
    const piv = { x: me.offsetLeft + me.offsetWidth / 2, y: me.offsetTop + me.offsetHeight };
    this.el.style.left = piv.x + 'px'; this.el.style.top = piv.y + 'px';
    this.car.style.transform = `translate(${(p.x - me.offsetWidth / 2).toFixed(1)}px, ${(p.y - me.offsetHeight).toFixed(1)}px)`;
    const heading = MapView._lastHd != null ? MapView._lastHd : (S.heading || 0);
    const hd = heading - MapView.screenRot();
    const s3 = this.scale3d().toFixed(3);
    this.rot.style.transform = `rotateZ(${hd.toFixed(1)}deg) scale3d(${s3}, ${s3}, ${s3})`;
    // standing pieces (ball, walker) face the camera: undo the map's tilt
    if (this.bbEl) {
      const tilt = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--tilt')) || 58;
      this.bbEl.style.transform = `translateZ(1px) rotateX(${-tilt}deg) scale(${(this.scale3d() * 1.5).toFixed(3)})`;
    }
    // pulse ring when standing still
    const stopped = !(S.pos.speed > 0.4);
    this.car.classList.toggle('stopped', stopped);
    this.car.style.setProperty('--ps', s3);
    // lean into turns (vehicles): roll by how fast the heading is changing
    const now = Date.now();
    if (this._ph != null && now > this._pt) {
      let d = ((heading - this._ph + 540) % 360) - 180;
      const rate = d / ((now - this._pt) / 1000);                       // deg/s
      const want = stopped ? 0 : Math.max(-9, Math.min(9, rate * 0.35));
      this._lean = (this._lean || 0) * 0.6 + want * 0.4;
    }
    if (now - (this._pt || 0) > 250) { this._ph = heading; this._pt = now; }
    if (this.lean) this.lean.style.transform = `rotateY(${(this._lean || 0).toFixed(1)}deg)`;
  }
};

const View3D = {
  on() { return !!(S.settings.view3d || S.nav3d) && !this.far(); },   // your setting, or the tilted driving camera while guiding
  /** Zoomed far out the map is shown flat (as Google does): a tilted view of a whole region
   *  needs a drawing surface several times the screen, which phones can't hold in memory. */
  far() { const m = MapView.map; return !!(m && m.getZoom && m.getZoom() < 11); },
  apply() {
    const st = document.getElementById('stage');
    if (st) st.classList.toggle('v3d', this.on() && S.view === 'map');
    document.documentElement.style.setProperty('--tilt', ([50, 58, 64].includes(S.settings.tilt) ? S.settings.tilt : 58) + 'deg');
    if (st) st.style.setProperty('--persp', Math.round((st.clientHeight || 500) * 1.4) + 'px');   // eye distance ∝ screen height
    this.fit();
    const b = document.getElementById('btn-3d'); if (b) b.classList.toggle('on', this.on());
    setTimeout(() => Car3D.update(), 120);
    const c = document.getElementById('set-3d'); if (c) c.checked = this.on();
    setTimeout(() => {
      try {
        if (!MapView.map) return;
        MapView.map.invalidateSize({ animate: false });
        if (S.follow && S.pos) { MapView.map.setView([S.pos.lat, S.pos.lon], MapView.map.getZoom(), { animate: false }); MapView.followTo(L.latLng(S.pos.lat, S.pos.lon), false); }
      } catch (e) {}
    }, 60);
  },
  /** The tilted map must reach every corner of the screen below the sky band; its size
   *  is worked out from the perspective (inverse projection of the screen corners), so
   *  wide car screens get no empty triangles at the sides. */
  fit() {
    const st = document.getElementById('stage'), mapEl = document.getElementById('map'), car = document.getElementById('car3d');
    const els = [mapEl].filter(Boolean);
    if (car) { car.style.top = car.style.left = car.style.width = car.style.height = ''; }
    if (!st || !this.on() || S.view !== 'map') { els.forEach(e => { e.style.top = e.style.left = e.style.width = e.style.height = ''; }); return; }
    const W0 = st.clientWidth || 800, H0 = st.clientHeight || 500;
    const d = H0 * 1.4, oy = H0 * 0.35, a = ([50, 58, 64].includes(S.settings.tilt) ? S.settings.tilt : 58) * Math.PI / 180;
    const yTop = H0 * 0.1;                                   // above this the sky covers the map
    const v = H0 * 0 + d * (yTop - H0) / (d * Math.cos(a) + (yTop - oy) * Math.sin(a));
    const k = d / (d - v * Math.sin(a));
    let U = Math.min(W0 * 3, (W0 / 2) / k * 1.08 + 24), V = Math.min(H0 * 5, -v * 1.06 + 24);
    // dense phone screens (×3): keep the tilted map's drawing surface within a safe size
    const dpr = Math.max(1, window.devicePixelRatio || 1), budget = (dpr > 2 ? 9e6 : 14e6) / (dpr * dpr), area = 2 * U * V;
    if (area > budget) { const f = Math.sqrt(budget / area); U = Math.max(W0 * 0.75, U * f); V = Math.max(H0 * 1.4, V * f); }
    els.forEach(e => {
      e.style.left = Math.round(W0 / 2 - U) + 'px'; e.style.width = Math.round(2 * U) + 'px';
      e.style.top = Math.round(H0 - V) + 'px'; e.style.height = Math.round(V) + 'px';
    });
  },
  toggle() {
    if (S.nav3d) { S.nav3d = false; S.settings.view3d = false; }       // leave the tilted driving camera
    else S.settings.view3d = !this.on();
    saveSettings();
    if (this.on() && S.pos) setFollow(true);
    this.apply();
    UI.toast(this.on() ? '🏔️ عرض ثلاثي الأبعاد' : '🗺️ عرض مسطّح');
  }
};


/* =========================================================================
 * Night mode (option): off / on / auto (between sunset and sunrise at your
 * position). Dark interface, dark vector map, dimmed satellite and inverted
 * street maps so the screen does not dazzle at night.
 * ========================================================================= */
/* =========================================================================
 * Speed limits (OpenStreetMap «maxspeed»), like Google's limit sign.
 * • With internet, small map squares (≈2 km) around you — and along a planned
 *   route — are fetched once from Overpass and kept on the device, so they also
 *   work later without internet.
 * • The limit of the road you're on = nearest tagged road piece (≤ 20 m) running
 *   your way. Unknown → no sign (no guessing).
 * • Over the limit (+ margin, for 3 s): the speed bubble turns red and one soft
 *   beep + short vibration — once per episode, at most once a minute.
 * ========================================================================= */
const SpeedLimit = {
  G: 0.02,                       // square size (degrees ≈ 2.2 km)
  tiles: new Map(),              // key → [[lat1,lon1,lat2,lon2,kmh], …] | 'busy' | 'none'
  cur: null, cand: null, candN: 0, lastSeen: 0,
  over: false, overSince: 0, lastAlert: 0, under: 0,

  key(lat, lon) { return Math.floor(lat / this.G) + ':' + Math.floor(lon / this.G); },
  parse(v) {
    if (!v) return null;
    const m = String(v).match(/(\d+(?:\.\d+)?)\s*(mph)?/i);
    if (!m) return null;
    const k = +m[1] * (m[2] ? 1.609 : 1);
    return k >= 5 && k <= 160 ? Math.round(k) : null;
  },
  async load(k) {
    if (this.tiles.has(k)) return;
    this.tiles.set(k, 'busy');
    let got = null;
    try { got = await Store.kvGet('sl:' + k, null); } catch (e) {}
    if (got && Date.now() - (got.t || 0) < 90 * 864e5) { this.tiles.set(k, got.w || []); return; }
    if (navigator.onLine === false) { this.tiles.delete(k); return; }
    const [a, b] = k.split(':').map(Number), s = a * this.G, w = b * this.G, n = s + this.G, e = w + this.G;
    const q = `[out:json][timeout:20];way["highway"]["maxspeed"](${s.toFixed(4)},${w.toFixed(4)},${n.toFixed(4)},${e.toFixed(4)});out tags geom;`;
    for (const ep of ['https://overpass-api.de/api/interpreter', 'https://overpass.kumi.systems/api/interpreter']) {
      try {
        const ctrl = new AbortController(); const tm = setTimeout(() => ctrl.abort(), 25000);
        const r = await fetch(ep, { method: 'POST', body: 'data=' + encodeURIComponent(q), headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, signal: ctrl.signal });
        clearTimeout(tm);
        if (!r.ok) continue;
        const j = await r.json(), segs = [];
        for (const el of j.elements || []) {
          const kmh = this.parse(el.tags && (el.tags['maxspeed'] || el.tags['maxspeed:forward']));
          const g = el.geometry; if (!kmh || !g) continue;
          for (let i = 1; i < g.length; i++) segs.push([+g[i - 1].lat.toFixed(5), +g[i - 1].lon.toFixed(5), +g[i].lat.toFixed(5), +g[i].lon.toFixed(5), kmh]);
        }
        this.tiles.set(k, segs);
        Store.kvSet('sl:' + k, { t: Date.now(), w: segs }).catch(() => {});
        return;
      } catch (e) {}
    }
    this.tiles.delete(k);                                   // try again later
  },
  /** Fetch the squares a planned route passes through (in the background, one by one). */
  async prefetchRoute(pts) {
    if (!pts || navigator.onLine === false) return;
    const ks = [];
    for (let i = 0; i < pts.length; i += 3) { const k = this.key(pts[i][0], pts[i][1]); if (ks[ks.length - 1] !== k && !ks.includes(k)) ks.push(k); }
    for (const k of ks.slice(0, 250)) { if (!this.tiles.has(k)) await this.load(k); }
  },
  /** Limit of the road under you (km/h) or null. */
  lookup(lat, lon, hdg) {
    const a = Math.floor(lat / this.G), b = Math.floor(lon / this.G);
    const cos = Math.cos(lat * Math.PI / 180);
    let best = null, bd = 20;
    for (let da = -1; da <= 1; da++) for (let db = -1; db <= 1; db++) {
      const segs = this.tiles.get((a + da) + ':' + (b + db));
      if (!Array.isArray(segs)) { if (da === 0 && db === 0 && !this.tiles.has(a + ':' + b)) this.load(a + ':' + b); continue; }
      for (const g of segs) {
        if (Math.abs(g[0] - lat) > 0.003 && Math.abs(g[2] - lat) > 0.003) continue;
        if (Math.abs(g[1] - lon) > 0.003 && Math.abs(g[3] - lon) > 0.003) continue;
        const ax = (g[1] - lon) * cos * 111320, ay = (g[0] - lat) * 110540, bx = (g[3] - lon) * cos * 111320, by = (g[2] - lat) * 110540;
        const dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy;
        const u = L2 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / L2)) : 0;
        const d = Math.hypot(ax + u * dx, ay + u * dy);
        if (d >= bd) continue;
        if (hdg != null && L2 > 4) {                          // same direction as you (either way along it)
          const sb = (Math.atan2(dx, dy) * 180 / Math.PI + 360) % 360, df = Math.abs(angleDiff(sb, hdg));
          if (df > 35 && df < 145) continue;
        }
        bd = d; best = g[4];
      }
    }
    return best;
  },
  /** Every GPS fix. */
  onPos(p) {
    if (!S.settings.speedLimit || !p) { this.show(null); LimAhead.hide(); return; }
    const kmh = p.speed != null ? p.speed * 3.6 : null;
    if (kmh == null || kmh < 5) { this.paint(kmh); return; }               // standing: keep the last sign
    const lim = this.lookup(p.lat, p.lon, MapView._lastHd != null ? MapView._lastHd : S.heading);
    const now = Date.now();
    if (lim != null) {
      this.lastSeen = now;
      if (lim === this.cur) this.candN = 0;
      else if (lim === this.cand) { if (++this.candN >= 2) { this.cur = lim; this.candN = 0; } }
      else { this.cand = lim; this.candN = 1; if (this.cur == null) this.cur = lim; }
    } else if (now - this.lastSeen > 15000) this.cur = null;                 // left the tagged road
    this.paint(kmh);
    try { LimAhead.run(p); } catch (e) {}
  },
  paint(kmh) {
    this.show(this.cur);
    const lim = this.cur, now = Date.now(), margin = +S.settings.speedMargin || 5;
    // visual alert: immediately when you are even 1 km/h over the limit; clears the moment you are back at or under it
    this.over = lim != null && kmh != null && Math.round(kmh) > lim;
    // the chime keeps its own tolerance (setting) and a 3 s delay, once a minute
    const overSound = lim != null && kmh != null && kmh > lim + margin;
    if (overSound) {
      if (!this.overSince) this.overSince = now;
      if (now - this.overSince > 3000 && S.settings.speedWarn !== false && now - this.lastAlert > 60000) { this.lastAlert = now; this.beep(); }
    } else this.overSince = 0;
    document.body.classList.toggle('overspeed', this.over);
  },
  show(lim) {
    const el = $('#sl-sign'); if (!el) return;
    const was = el.hidden;
    el.hidden = lim == null;
    if (was !== el.hidden) requestAnimationFrame(() => { try { LeftFit.run(); } catch (e) {} });
    if (lim != null) setTxt(el.firstElementChild, lim);
    if (lim == null) document.body.classList.remove('overspeed');
  },
  /** One soft two-tone chime + a short buzz — noticeable, not alarming. */
  beep() {
    try { navigator.vibrate && navigator.vibrate([90, 60, 90]); } catch (e) {}
    try {
      const AC = window.AudioContext || window.webkitAudioContext; if (!AC) return;
      const ac = this.ac || (this.ac = new AC()); if (ac.state === 'suspended') ac.resume();
      [[880, 0], [660, 0.18]].forEach(([f, at]) => {
        const o = ac.createOscillator(), g = ac.createGain(); o.type = 'sine'; o.frequency.value = f;
        const t0 = ac.currentTime + at; g.gain.setValueAtTime(0.0001, t0); g.gain.exponentialRampToValueAtTime(0.25, t0 + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.16);
        o.connect(g); g.connect(ac.destination); o.start(t0); o.stop(t0 + 0.18);
      });
    } catch (e) {}
  }
};

/** Look-ahead on the planned route: "بعد 500 م: الحد ينخفض إلى 60" — a banner under the guidance bar and one spoken sentence. */
const LimAhead = {
  _t: 0, said: '',
  hide() { const el = document.getElementById('lim-banner'); if (el) el.hidden = true; },
  ptAt(t, s) {                                              // point s metres further along the route, with its bearing
    const c = t.cum, n = c.length - 1; if (s >= c[n]) return null;
    let lo = 0, hi = n; while (hi - lo > 1) { const m = (lo + hi) >> 1; if (c[m] <= s) lo = m; else hi = m; }
    const f = (s - c[lo]) / ((c[lo + 1] - c[lo]) || 1), a = t.pts[lo], b = t.pts[lo + 1];
    return { lat: a[0] + (b[0] - a[0]) * f, lon: a[1] + (b[1] - a[1]) * f, brg: bearing(a[0], a[1], b[0], b[1]) };
  },
  run(p) {
    const t = S.target, cur = SpeedLimit.cur;
    if (!t || t.mode !== 'track' || !t.cum || !p || cur == null || S.settings.limAhead === false || (p.speed || 0) * 3.6 < 15) { this.hide(); return; }
    const now = Date.now(); if (now - this._t < 1500) return; this._t = now;
    const win = Math.max(400, Math.min(800, (p.speed || 0) * 20));        // ≈ 20 s ahead: 500 m at 90 km/h
    let hit = null;
    for (let d = 60; d <= win && !hit; d += 40) {
      const a = this.ptAt(t, (t.along || 0) + d); if (!a) break;
      const l = SpeedLimit.lookup(a.lat, a.lon, a.brg); if (l == null || l === cur) continue;
      const b = this.ptAt(t, (t.along || 0) + d + 40), l2 = b ? SpeedLimit.lookup(b.lat, b.lon, b.brg) : l;   // must hold on the next stretch too
      if (l2 == null || l2 === l) hit = { d, l };
    }
    if (!hit) { this.hide(); return; }
    const en = S.settings.voiceLang === 'en', down = hit.l < cur, dd = Math.max(50, Math.round(hit.d / 50) * 50);
    let el = document.getElementById('lim-banner');
    if (!el) {
      el = document.createElement('div'); el.id = 'lim-banner'; el.className = 'cam-banner lim-banner'; el.setAttribute('role', 'status');
      el.innerHTML = '<i class="lim-sign"></i><div><b></b></div><strong class="ltr"></strong>';
      (document.getElementById('stage') || document.body).appendChild(el);
    }
    el.querySelector('i').textContent = hit.l;
    el.querySelector('b').textContent = en ? `Limit ${down ? 'drops' : 'rises'} to ${hit.l}` : `الحد ${down ? 'ينخفض' : 'يرتفع'} إلى ${hit.l}`;
    el.querySelector('strong').textContent = dd + (en ? ' m' : ' م');
    el.className = 'cam-banner lim-banner ' + (down ? (dd <= 200 ? 'red' : 'orange') : 'yellow');
    el.hidden = false;
    // under the guidance bar — and under the camera banner when that one is showing
    const g = document.getElementById('guide'), cb = document.getElementById('cam-banner'), W = innerWidth, w = Math.min(340, W - 20);
    const top = Math.max(g && !g.hidden ? g.getBoundingClientRect().bottom + 8 : 90, cb && !cb.hidden ? cb.getBoundingClientRect().bottom + 6 : 0);
    el.style.cssText = `transform:none;width:${w}px;max-width:none;right:auto;bottom:auto;left:${Math.round((W - w) / 2)}px;top:${Math.round(top)}px`;
    const key = hit.l + ':' + Math.round(((t.along || 0) + hit.d) / 200);
    if (this.said !== key) {                                  // one sentence per change
      this.said = key;
      Voice.say(en ? `In ${dd} meters, the limit ${down ? 'drops' : 'rises'} to ${hit.l}.` : `بعد ${Voice.arMeters(dd)}، الحد ${down ? 'ينخفض' : 'يرتفع'} إلى ${hit.l}`, { alert: down });
    }
  }
};

/* =========================================================================
 * Spatial-intelligence overlays (like «خرائط الصحراء»), all free, no account:
 *  🌱 spring  — Sentinel-2 NDVI (green = plants), Esri's public Sentinel-2 service
 *  💧 water   — Sentinel-2 moisture index (blue = water / wet ground after rain)
 *  🌧️ rain    — RainViewer radar, last frame of the past 2 hours (refreshed every 10 min)
 *  ⛰️ shade   — Esri world hillshade
 *  〰️ contour — contour lines with heights, drawn on the phone from free AWS elevation tiles
 * Plus a 7-day rain forecast for the map centre (Open-Meteo), kept for offline viewing.
 * ========================================================================= */
const S2_URL = 'https://sentinel.arcgis.com/arcgis/rest/services/Sentinel2/ImageServer/exportImage';
const Overlays = {
  layers: {},
  DEF: {
    spring: { fn: 'NDVI Colormap', op: 0.6 },
    water:  { fn: 'NDMI Colorized', op: 0.6 },
    rain:   { op: 0.75 },
    shade:  { op: 0.45 },
    contour:{ op: 1 }
  },
  on(k) { return (S.settings.overlays || []).includes(k); },
  s2Layer(fn) {
    const L2 = L.TileLayer.extend({
      getTileUrl(c) {
        const R = 20037508.342789244, res = 2 * R / Math.pow(2, c.z);
        const x0 = -R + c.x * res, y1 = R - c.y * res;
        return `${S2_URL}?bbox=${x0.toFixed(1)},${(y1 - res).toFixed(1)},${(x0 + res).toFixed(1)},${y1.toFixed(1)}&bboxSR=3857&imageSR=3857&size=256,256&format=png32&transparent=true&f=image&renderingRule=${encodeURIComponent(JSON.stringify({ rasterFunction: fn }))}`;
      }
    });
    return new L2('', { minZoom: 7, maxNativeZoom: 15, maxZoom: 20, zIndex: 6, crossOrigin: false, attribution: 'Sentinel‑2 © ESA / Esri' });
  },
  /** Contour lines: elevation tiles (Terrarium, free, no key) → marching squares → canvas.
   *  Interval follows the zoom; every 5th line is thicker and carries its height. */
  contourLayer() {
    const m = MapView.map;
    // Own pane: contours always sit ABOVE every map/overlay tile layer (and under tracks and markers).
    if (!m.getPane('contour')) { const pn = m.createPane('contour'); pn.style.zIndex = 350; pn.style.pointerEvents = 'none'; }
    this.cErr = 0; this.cOk = 0; this.cWarned = false;
    const HOST = 'https://s3.amazonaws.com/elevation-tiles-prod';
    const warn = msg => { if (!this.cWarned) { this.cWarned = true; UI.toast(msg, 6000); } };
    // Elevation grid (metres above sea level) of one tile image.
    const decode = img => {
      const t = document.createElement('canvas'); t.width = t.height = 256;
      const tc = t.getContext('2d', { willReadFrequently: true }); tc.drawImage(img, 0, 0);
      const d = tc.getImageData(0, 0, 256, 256).data, g = new Float32Array(65536);
      for (let i = 0, j = 0; i < 65536; i++, j += 4) g[i] = d[j] * 256 + d[j + 1] + d[j + 2] / 256 - 32768;
      return g;
    };
    const fetchImg = (z, x, y) => new Promise((res, rej) => {
      const img = new Image(); img.crossOrigin = 'anonymous';
      img.onload = () => res(img); img.onerror = () => rej(new Error('tile'));
      img.src = `${HOST}/terrarium/${z}/${x}/${y}.png`;
    });
    const CL = L.GridLayer.extend({
      createTile(c, done) {
        const cv = document.createElement('canvas'); cv.width = cv.height = 256;
        (async () => {
          let grid = null, dz = 0;
          // The tile itself, else a coarser parent that is on the device (offline pack) — scaled up smoothly.
          for (; dz <= 4 && c.z - dz >= 6 && !grid; dz++) {
            try { grid = decode(await fetchImg(c.z - dz, c.x >> dz, c.y >> dz)); break; } catch (e) { /* try the next coarser tile (the offline pack) */ }
          }
          if (!grid) { Overlays.cErr++; if (Overlays.cErr >= 3 && !Overlays.cOk) warn(navigator.onLine === false ? 'الكنتور: ارتفاعات هذه المنطقة غير محمّلة — نزّلها من «حفظ المنطقة»' : 'الكنتور: تعذّر تحميل بيانات الارتفاع — تحقق من الإنترنت'); return done(null, cv); }
          const k = 1 << dz, ox = (c.x & (k - 1)) * 256 / k, oy = (c.y & (k - 1)) * 256 / k, sc = 1 / k;
          const el = (x, y) => {                                   // bilinear in elevation space (never in colour space)
            const fx = Math.min(255, ox + x * sc), fy = Math.min(255, oy + y * sc), x0 = Math.floor(fx), y0 = Math.floor(fy);
            const x1 = Math.min(255, x0 + 1), y1 = Math.min(255, y0 + 1), tx = fx - x0, ty = fy - y0;
            return (grid[y0 * 256 + x0] * (1 - tx) + grid[y0 * 256 + x1] * tx) * (1 - ty) + (grid[y1 * 256 + x0] * (1 - tx) + grid[y1 * 256 + x1] * tx) * ty;
          };
          try {
            let lo = 1e9, hi = -1e9; for (let i = 0; i < 65536; i += 97) { const v = grid[i]; if (v < lo) lo = v; if (v > hi) hi = v; }
            const s = Overlays.cStat || (Overlays.cStat = { lo: 1e9, hi: -1e9 }); s.lo = Math.min(s.lo, lo); s.hi = Math.max(s.hi, hi);
            Overlays.drawContours(cv, el, c.z); Overlays.cOk++; Overlays.cStatShow();
          } catch (e) { Overlays.cErr++; Overlays.cStatShow(); }
          done(null, cv);
        })();
        return cv;
      }
    });
    return new CL({ pane: 'contour', minZoom: 6, maxNativeZoom: 14, maxZoom: 20, tileSize: 256, attribution: 'Elevation © Mapzen / AWS Terrain Tiles (SRTM)' });
  },
  cStatShow() {
    clearTimeout(this._cst); this._cst = setTimeout(() => {
      const e = $('#lo-stat'); if (!e) return; const s = this.cStat;
      const cs = Object.assign({ iv: 0 }, S.settings.contourCfg || {});
      e.textContent = `مربعات محمّلة: ${this.cOk || 0} · أخطاء: ${this.cErr || 0}` + (s && s.hi > -1e8 ? ` · الارتفاع في المنطقة ${Math.round(s.lo)}–${Math.round(s.hi)} م` + (s.hi - s.lo < 15 ? ' — منطقة شبه مستوية: اختر فاصل 2 أو 5 م' : '') : '');
      this.cStat = null;
    }, 400);
  },
  drawContours(cv, el, z) {
    const W = 256, step = 2, n = W / step, DPR = 2;              // drawn at 2× so lines stay sharp on phones
    cv.width = cv.height = W * DPR;
    const g = []; for (let j = 0; j <= n; j++) { const row = []; for (let i = 0; i <= n; i++) row.push(el(i * step, j * step)); g.push(row); }
    const cs = Object.assign({ color: '#ffb703', w: 1, iv: 0, labels: true }, S.settings.contourCfg || {});
    const iv = +cs.iv || (z <= 7 ? 500 : z <= 9 ? 200 : z <= 11 ? 100 : z <= 12 ? 50 : z <= 13 ? 25 : z <= 14 ? 20 : 10);
    const ctx = cv.getContext('2d'); ctx.scale(DPR, DPR); ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    const lerp = (a, b, v) => (v - a) / (b - a);
    // Collect segments per kind, then draw every line twice: a dark casing, then a bright line on top
    // (readable on satellite, dark night map and light street map alike).
    const minor = [], major = [], labels = []; let cnt = 0;
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
      const a = g[j][i], b = g[j][i + 1], c2 = g[j + 1][i + 1], dd = g[j + 1][i];
      const lo = Math.min(a, b, c2, dd), hi = Math.max(a, b, c2, dd);
      for (let v = Math.ceil(lo / iv) * iv; v <= hi; v += iv) {
        if (v === lo && v === hi) continue;
        const pts = [];
        if ((a < v) !== (b < v)) pts.push([i + lerp(a, b, v), j]);
        if ((b < v) !== (c2 < v)) pts.push([i + 1, j + lerp(b, c2, v)]);
        if ((dd < v) !== (c2 < v)) pts.push([i + lerp(dd, c2, v), j + 1]);
        if ((a < v) !== (dd < v)) pts.push([i, j + lerp(a, dd, v)]);
        if (pts.length < 2) continue;
        const idx = Math.round(v / iv) % 5 === 0, tgt = idx ? major : minor;
        tgt.push([pts[0][0] * step, pts[0][1] * step, pts[1][0] * step, pts[1][1] * step]);
        if (pts.length === 4) tgt.push([pts[2][0] * step, pts[2][1] * step, pts[3][0] * step, pts[3][1] * step]);
        if (idx && ++cnt % 70 === 0) labels.push([pts[0][0] * step, pts[0][1] * step, Math.round(v)]);
      }
    }
    const stroke = (list, color, w) => { ctx.strokeStyle = color; ctx.lineWidth = w; ctx.beginPath(); for (const q of list) { ctx.moveTo(q[0], q[1]); ctx.lineTo(q[2], q[3]); } ctx.stroke(); };
    const rgb = (cs.color.match(/[0-9a-f]{2}/gi) || ['ff', 'b7', '03']).map(x => parseInt(x, 16)), lum = (0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2]) / 255;
    const casing = lum > 0.45 ? 'rgba(0,0,0,.8)' : 'rgba(255,255,255,.85)', k = +cs.w || 1;     // casing contrasts with the line colour
    stroke(minor, casing, 3.4 * k); stroke(major, casing, 5 * k);
    stroke(minor, cs.color, 1.6 * k);
    stroke(major, cs.color, 3 * k);
    ctx.font = '800 13px sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    for (const [x, y, v] of (cs.labels === false ? [] : labels)) {
      if (x < 16 || x > W - 16 || y < 9 || y > W - 9) continue;
      ctx.lineWidth = 3.5; ctx.strokeStyle = casing; ctx.strokeText(v, x, y);
      ctx.fillStyle = cs.color; ctx.fillText(v, x, y);
    }
  },
  async make(k) {
    if (k === 'contour') return this.contourLayer();
    if (k === 'spring' || k === 'water') return this.s2Layer(this.DEF[k].fn);
    if (k === 'shade') return L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/Elevation/World_Hillshade/MapServer/tile/{z}/{y}/{x}', { maxNativeZoom: 16, maxZoom: 20, zIndex: 5, attribution: 'Hillshade © Esri' });
    if (k === 'rain') {
      const r = await fetch('https://api.rainviewer.com/public/weather-maps.json', { cache: 'no-store' });
      const j = await r.json(), fr = j.radar && j.radar.past && j.radar.past[j.radar.past.length - 1];
      if (!fr) throw new Error('no radar');
      this.rainAt = fr.time * 1000;
      return L.tileLayer(`${j.host}${fr.path}/256/{z}/{x}/{y}/2/1_1.png`, { maxNativeZoom: 7, maxZoom: 20, zIndex: 7, attribution: 'Radar © RainViewer' });
    }
  },
  async apply() {
    const m = MapView.map; if (!m) return;
    for (const k of Object.keys(this.DEF)) {
      const want = this.on(k), have = this.layers[k];
      if (want && !have) {
        if (navigator.onLine === false && k !== 'contour') { UI.toast('هذه الطبقة تحتاج إنترنت'); continue; }
        try {
          const ly = await this.make(k); if (!this.on(k)) continue;
          ly.setOpacity(+((S.settings.ovOpacity || {})[k]) || this.DEF[k].op);
          ly.addTo(m); this.layers[k] = ly;
          if (k === 'rain') UI.toast('🌧️ الأمطار: صور الأمطار (حيث تتوفر تغطية) + توقعات الساعات الست القادمة بالأزرق', 4000);
        } catch (e) { if (k !== 'rain') UI.toast('تعذّر تحميل الطبقة — تحقق من الإنترنت'); else this.layers.rain = L.layerGroup().addTo(m); }
      } else if (!want && have) { m.removeLayer(have); delete this.layers[k]; }
    }
    if (this.on('rain')) { this.rainGrid(); if (!this._rgOn) { this._rgOn = 1; m.on('moveend', () => { clearTimeout(this._rgT); this._rgT = setTimeout(() => this.rainGrid(), 800); }); } }
    else if (this.grid) { m.removeLayer(this.grid); this.grid = null; this._rgKey = ''; }
    this.syncUI(); try { Quick.render(); } catch (e) {}
    clearInterval(this._rt);
    if (this.on('rain')) this._rt = setInterval(() => { const ly = this.layers.rain; if (ly) { MapView.map.removeLayer(ly); delete this.layers.rain; this.apply(); } }, 600000);
  },
  toggle(k) {
    const a = new Set(S.settings.overlays || []);
    if (a.has(k)) a.delete(k); else a.add(k);
    S.settings.overlays = [...a]; this.last = a.has(k) ? k : this.last; saveSettings(); this.apply();
    if (a.has(k) && k === 'contour' && MapView.map && MapView.map.getZoom() < 6) UI.toast('قرّب الخريطة قليلاً لتظهر الخطوط الكنتورية', 4000);
    if (a.has(k) && (k === 'spring' || k === 'water') && MapView.map && MapView.map.getZoom() < 7) UI.toast('قرّب الخريطة لتظهر الطبقة (من مستوى المدينة وأقرب)', 4000);
  },
  syncUI() {
    $$('#ov-grid .ov-btn').forEach(b => b.classList.toggle('on', this.on(b.dataset.k)));
    try { syncStackUI(); } catch (e) {}
    const k = this.last && this.on(this.last) && this.last !== 'contour' ? this.last : (S.settings.overlays || []).filter(x => x !== 'contour')[0];
    const row = $('#ov-op-row'); if (!row) return;
    row.hidden = !k;
    if (k) { const v = +((S.settings.ovOpacity || {})[k]) || this.DEF[k].op; $('#ov-op').value = v; $('#ov-op').dataset.k = k; }
  },
  setOpacity(k, v) {
    S.settings.ovOpacity = Object.assign({}, S.settings.ovOpacity, { [k]: v }); saveSettings();
    if (this.layers[k]) this.layers[k].setOpacity(v);
  },

  /** Weather at your position (or the map centre): now, the next 12 hours and 7 days —
   *  temperature, rain, wind (Open-Meteo, no key), saved for offline viewing. */
  WMO: { 0: ['☀️', 'صحو'], 1: ['🌤️', 'صحو غالباً'], 2: ['⛅', 'غائم جزئياً'], 3: ['☁️', 'غائم'], 45: ['🌫️', 'ضباب'], 48: ['🌫️', 'ضباب'],
         51: ['🌦️', 'رذاذ خفيف'], 53: ['🌦️', 'رذاذ'], 55: ['🌧️', 'رذاذ كثيف'], 61: ['🌦️', 'مطر خفيف'], 63: ['🌧️', 'مطر'], 65: ['🌧️', 'مطر غزير'],
         66: ['🌧️', 'مطر متجمد'], 67: ['🌧️', 'مطر متجمد'], 71: ['🌨️', 'ثلج خفيف'], 73: ['🌨️', 'ثلج'], 75: ['❄️', 'ثلج كثيف'], 77: ['🌨️', 'حبيبات ثلج'],
         80: ['🌦️', 'زخات خفيفة'], 81: ['🌧️', 'زخات'], 82: ['⛈️', 'زخات غزيرة'], 85: ['🌨️', 'زخات ثلج'], 86: ['🌨️', 'زخات ثلج'],
         95: ['⛈️', 'عاصفة رعدية'], 96: ['⛈️', 'عاصفة رعدية وبَرَد'], 99: ['⛈️', 'عاصفة رعدية وبَرَد'] },
  wmo(c) { return this.WMO[c] || this.WMO[Math.floor(c / 10) * 10] || ['🌡️', '']; },
  /** Tides (Open-Meteo marine sea level, which includes the tide): high/low times and a curve for the chosen day.
   *  Hidden inland, where the marine model has no data. */
  async tides(box, c, days, chart, dayIdx, H) {
    const card = box.querySelector('#wx-tide'); if (!card) return;
    card.innerHTML = '<h4>🌊 المد والجزر</h4><p class="hint">جارٍ التحميل…</p>';
    const key = 'tide2:' + c.lat.toFixed(1) + ',' + c.lng.toFixed(1);
    this._tc = this._tc || {};
    let m = this._tc[key];
    if (!m) {
      try { m = await Store.kvGet(key); if (m && Date.now() - (m.at || 0) > 6 * 3600e3) m = null; } catch (e) { m = null; }
      if (!m) {
        // the marine model is a coarse sea grid: look at the spot itself, then rings of points around it, and take the nearest one with sea data
        const pts = [[0, 0]]; for (const rr of [0.1, 0.25, 0.5, 0.9]) for (let a = 0; a < 8; a++) pts.push([rr * Math.cos(a * Math.PI / 4), rr * Math.sin(a * Math.PI / 4)]);
        const P = pts.map(p => [c.lat + p[0], c.lng + p[1] / Math.max(0.3, Math.cos(c.lat * Math.PI / 180))]);
        try {
          const r = await fetch(`https://marine-api.open-meteo.com/v1/marine?latitude=${P.map(p => p[0].toFixed(3)).join(',')}&longitude=${P.map(p => p[1].toFixed(3)).join(',')}&hourly=sea_level_height_msl&timezone=auto&forecast_days=8`);
          let j = await r.json(); j = Array.isArray(j) ? j : [j];
          for (let q = 0; q < j.length; q++) {
            const h = j[q] && j[q].hourly; if (!h || !h.time || !h.sea_level_height_msl) continue;
            if (h.sea_level_height_msl.filter(v => v != null).length < 100) continue;
            const dk = Math.hypot((P[q][0] - c.lat) * 111, (P[q][1] - c.lng) * 111 * Math.cos(c.lat * Math.PI / 180));
            m = { at: Date.now(), t: h.time, v: h.sea_level_height_msl, km: dk }; try { Store.kvSet(key, m); } catch (e) {} break;
          }
        } catch (e) {}
      }
      if (m) this._tc[key] = m;
    }
    if (!m || !m.v) { card.innerHTML = '<p class="hint">🌊 لا تتوفر بيانات مد وجزر قريبة من هذا الموقع (أو لا يوجد اتصال).</p>'; card.hidden = false; return; }
    try {
      const tiles = box.querySelector('.wx-tiles');
      if (tiles && !tiles.querySelector('.wx-tide-tile')) { const cmx = v => (v >= 0 ? '+' : '−') + Math.abs(v).toFixed(2), ni = this._tideNow(m, cmx);
        if (ni.when !== undefined) { const d = document.createElement('div'); d.className = 'wx-tile wx-tide-tile'; d.innerHTML = `<small>🌊 المد والجزر</small><b>${ni.rising ? '▲ مد' : '▼ جزر'}</b><span>${ni.rising ? 'ذروة' : 'أدنى'} بعد ${ni.when}</span>`; d.onclick = () => box._setTab && box._setTab(3); tiles.appendChild(d); } }
    } catch (e) {}
    // tide row inside the hourly table: arrow + level, strong blue = high tide, amber = lowest ebb
    try {
      const ex = []; for (let q = 1; q < m.v.length - 1; q++) { const a1 = m.v[q - 1], b1 = m.v[q], d1 = m.v[q + 1]; if (a1 == null || b1 == null || d1 == null) continue; if (b1 > a1 && b1 >= d1) ex.push({ q, hi: 1 }); else if (b1 < a1 && b1 <= d1) ex.push({ q, hi: 0 }); }
      const tbl = box.querySelector('.wxm table'), hr = tbl && tbl.querySelectorAll('tr')[1];
      if (tbl && hr && !tbl.querySelector('.wxm-tide')) {
        const vals = m.v.filter(v => v != null), lo = Math.min(...vals), hi = Math.max(...vals), tm = [...hr.querySelectorAll('td')];
        const tr = document.createElement('tr'); tr.className = 'wxm-tide';
        tr.innerHTML = '<th>🌊 مد/جزر م</th>' + tm.map(td => {
          const q = m.t.indexOf(td.dataset.t); if (q < 1 || m.v[q] == null) return '<td>–</td>';
          const e = ex.find(x => Math.abs(x.q - q) <= 1 && x.q >= q - 1 && x.q < q + 2), v = m.v[q], rise = m.v[q] >= m.v[q - 1];
          const lvl = (v >= 0 ? '+' : '−') + Math.abs(v).toFixed(1), f = (v - lo) / Math.max(0.01, hi - lo);
          if (e) return `<td class="tide-x ${e.hi ? 'tide-hi' : 'tide-lo'}"><b>${e.hi ? '▲ مد' : '▼ جزر'}</b><br><small>${lvl}</small></td>`;
          return `<td style="background:rgba(14,165,233,${(0.08 + f * 0.4).toFixed(2)})">${rise ? '↗' : '↘'}<br><small>${lvl}</small></td>`;
        }).join('');
        tbl.appendChild(tr);
      }
    } catch (e) {}
    const fm = t => new Date(t).toLocaleTimeString('ar-SA-u-nu-latn', { hour: 'numeric', minute: '2-digit' });
    const draw = k => {
      const dt = days[k].t, ix = m.t.map((t, i) => t.slice(0, 10) === dt ? i : -1).filter(i => i >= 0), V = ix.map(i => m.v[i]);
      if (V.length < 20 || V.some(v => v == null)) { card.innerHTML = '<h4>🌊 المد والجزر</h4><p class="hint">لا بيانات لهذا اليوم.</p>'; return; }
      const ext = [];
      for (let q = 1; q < m.v.length - 1; q++) {
        const a = m.v[q - 1], b = m.v[q], d = m.v[q + 1]; if (a == null || b == null || d == null) continue;
        const hi = b > a && b >= d, lo = b < a && b <= d; if (!hi && !lo) continue;
        if (m.t[q].slice(0, 10) !== dt) continue;
        const den = a - 2 * b + d, off = den ? 0.5 * (a - d) / den : 0, tm = new Date(new Date(m.t[q]).getTime() + off * 3600e3);
        ext.push({ hi, t: tm, h: b - 0.25 * (a - d) * off });
      }
      const cm = v => (v >= 0 ? '+' : '−') + Math.abs(v).toFixed(2);
      const rows = ext.map(e => `<div><small>${e.hi ? '🔼 مد (أعلى)' : '🔽 جزر (أدنى)'}</small><b class="ltr">${e.t.toLocaleTimeString('ar-SA-u-nu-latn', { hour: 'numeric', minute: '2-digit' })}</b><small class="ltr">${cm(e.h)} م</small></div>`).join('');
      const rng = Math.max(...V) - Math.min(...V);
      const nowTxt = k === 0 ? this._tideNow(m, cm).html : '';
      const chips = `<div class="wx-chips">${days.map((x, q) => `<button type="button" class="wx-chip tc${q === k ? ' on' : ''}" data-k="${q}"><small>${q ? new Date(x.t + 'T12:00').toLocaleDateString('ar-SA', { weekday: 'short' }) : 'اليوم'}</small><b>${new Date(x.t + 'T12:00').toLocaleDateString('ar-SA-u-nu-latn', { day: 'numeric' })}</b></button>`).join('')}</div>`;
      card.innerHTML = `<h4>🌊 المد والجزر</h4>${chips}${k === 0 ? nowTxt : ''}<p class="wx-cmp">المدى اليوم ${rng.toFixed(2)} م — ${rng < 0.5 ? 'ضعيف' : rng < 1.2 ? 'متوسط' : 'كبير'}.${m.km > 3 ? ` (أقرب نقطة بحرية على بُعد نحو ${Math.round(m.km)} كم)` : ''}</p>
        <div class="wx-rows">${rows || '<small>لا ذروة واضحة اليوم</small>'}</div>${chart(V, { color: '#0ea5e9', mark: 1, dec: 1, unit: ' م' })}
        <p class="hint">مستوى سطح البحر بالمتر عن المتوسط (نموذج تقديري بدقة نحو 8 كم، لا يغني عن جداول الموانئ الرسمية).</p>`;
      card.hidden = false;
    };
    draw(0);
    card.addEventListener('click', e => { const b = e.target.closest('.tc'); if (b) draw(+b.dataset.k); });
  },
  /** Tide right now: rising or falling, time to the next peak/low, current level. Also fills a tile on the Now tab. */
  _tideNow(m, cm) {
    const nowT = Date.now(), q = m.t.findIndex(t => new Date(t).getTime() > nowT);
    if (!(q > 0 && m.v[q] != null && m.v[q - 1] != null)) return { html: '' };
    const rising = m.v[q] > m.v[q - 1]; let n2 = null;
    for (let u = q; u < m.v.length - 1; u++) { const aa = m.v[u - 1], bb = m.v[u], dd = m.v[u + 1]; if (aa == null || bb == null || dd == null) continue; if (rising ? (bb >= aa && bb > dd) : (bb <= aa && bb < dd)) { n2 = u; break; } }
    const mins = n2 ? Math.round((new Date(m.t[n2]).getTime() - nowT) / 60000) : null;
    const when = mins != null ? `${Math.floor(mins / 60)} س ${mins % 60} د` : '';
    return { rising, mins, when, lvl: cm(m.v[q]), html: `<div class="wx-sec"><h5>الآن</h5><p>${rising ? '🔼 المد يرتفع' : '🔽 الماء ينخفض (جزر)'}${mins != null ? ` — ${rising ? 'ذروة المد' : 'أدنى جزر'} بعد ${when}` : ''}. المستوى الحالي ${cm(m.v[q])} م.</p></div>` };
  },
  /** Day details as sub-tabs: temperature / rain / wind / humidity / tides (one chart at a time). */
  detTabs(box) {
    const detc = box.querySelector('#wx-detc'), det = box.querySelector('#wx-det'); if (!detc || !det) return;
    const items = [...det.children].map(el => { const h = el.querySelector('h5'); return { el, t: h ? h.textContent : '' }; }).filter(x => x.t);
    let bar = detc.querySelector('.wx-subtabs');
    if (!bar) { bar = document.createElement('div'); bar.className = 'wx-subtabs'; bar.setAttribute('role', 'tablist'); const chips = detc.querySelector('.wx-chips'); (chips ? chips.after(bar) : detc.prepend(bar)); bar.addEventListener('click', e => { const b = e.target.closest('button'); if (b) { this._wxSub = b.dataset.t; this.detTabs(box); } }); }
    const tb = detc.querySelector('.wx-tbl'); if (tb) items.push({ el: tb, t: 'جدول الأسبوع' });
    const cur = items.find(x => x.t === this._wxSub) || items[0]; if (cur) this._wxSub = cur.t;
    detc.classList.toggle('wx-tblon', !!(cur && cur.el === tb));
    const ic = { 'درجة الحرارة': '🌡️', 'احتمال الهطول': '🌧️', 'إجمالي الهطول': '💧', 'الرياح': '💨', 'الرطوبة': '💦', 'المطر': '🌧️', 'جدول الأسبوع': '🗓️' };
    bar.innerHTML = items.map(x => `<button type="button" role="tab" data-t="${x.t}" aria-selected="${x === cur}">${ic[x.t] || ''} ${x.t}</button>`).join('');
    detc.classList.add('wx-subbed');
    items.forEach(x => x.el.classList.toggle('wxs-cur', x === cur));
    try { const sb = bar.querySelector('[aria-selected="true"]'); if (sb) bar.scrollTo({ left: sb.offsetLeft - bar.clientWidth / 2 + sb.offsetWidth / 2 }); } catch (e) {}
  },
  /** Weather tabs: the long page is split into Now / 7 days / Hourly table / Day details / Tides. */
  wxTabs(box) {
    const map = [['🌡️', 'الآن', null], ['📅', 'الأيام', null], ['⏱️', 'الساعات', null], ['🌊', 'المد والجزر', null]];
    const kids = [...box.children], tabOf = el => {
      if (el.dataset && el.dataset.wxt) return +el.dataset.wxt;
      if (el.classList.contains('wx-hero') || el.classList.contains('wx-off') || el.classList.contains('srch-gby')) return -1;
      const h = el.querySelector && el.querySelector('h4'), t = h ? h.textContent : '';
      if (t.includes('مقارنة')) return 1;
      return 0;
    };
    kids.forEach(el => { const i = tabOf(el); if (i >= 0) el.dataset.wxt = i; });
    const bar = document.createElement('div'); bar.className = 'wx-tabs'; bar.setAttribute('role', 'tablist');
    bar.innerHTML = map.map((m, i) => `<button type="button" role="tab" data-i="${i}"><span>${m[0]}</span> ${m[1]}</button>`).join('');
    const hero = box.querySelector('.wx-hero'); (hero ? hero.after(bar) : box.prepend(bar));
    const set = i => {
      this._wxTab = i; box.classList.add('wx-tabbed');
      box.querySelectorAll('[data-wxt]').forEach(el => el.classList.toggle('wxt-cur', +el.dataset.wxt === i));
      bar.querySelectorAll('button').forEach(b => b.setAttribute('aria-selected', +b.dataset.i === i ? 'true' : 'false'));
    };
    bar.addEventListener('click', e => { const b = e.target.closest('button'); if (b) { set(+b.dataset.i); const sc = box.closest('.sheet-body, .sheet') || box; try { bar.scrollIntoView({ block: 'nearest' }); } catch (x) {} } });
    const tide = box.querySelector('#wx-tide'), detc = box.querySelector('#wx-detc');
    const tcard = kids.find(el => el.querySelector && el.querySelector('.wxm'));
    if (tcard && detc) { delete tcard.dataset.wxt; tcard.classList.add('wx-tbl'); detc.appendChild(tcard); }
    box.querySelectorAll('.wk-tabs button').forEach(b => b.onclick = () => {
      box.querySelectorAll('.wk-tabs button').forEach(x => x.setAttribute('aria-selected', x === b ? 'true' : 'false'));
      box.querySelectorAll('.wk-sec').forEach(x => x.classList.toggle('wxs-cur', x.dataset.n === b.dataset.n));
    });
    box._setTab = set;
    try {          // when the big temperature scrolls away, a small readout joins the sticky tab bar
      const hero2 = box.querySelector('.wx-hero');
      if (hero2 && 'IntersectionObserver' in window) {
        const mini = document.createElement('span'); mini.className = 'wx-mini';
        mini.textContent = ((hero2.querySelector('b') || {}).textContent || '') + ' ' + (((hero2.querySelector('span') || {}).textContent || '').trim());
        bar.prepend(mini);
        const sc = (el => { while (el && el !== document.body) { const o = getComputedStyle(el).overflowY; if (o === 'auto' || o === 'scroll') return el; el = el.parentElement; } return null; })(box);
        new IntersectionObserver(en => bar.classList.toggle('stuck', !en[0].isIntersecting), { root: sc, threshold: 0 }).observe(hero2);
      }
    } catch (e) {}
    this.detTabs(box);
set(this._wxTab != null ? this._wxTab : 0);
  },
  async forecast(boxSel, at) {
    const box = $(boxSel || '#rain-fc'); if (!box) return; box.hidden = false;
    const mc = MapView.map ? MapView.map.getCenter() : null;
    const c = at ? { lat: at.lat, lng: at.lon, name: at.name } : S.pos ? { lat: S.pos.lat, lng: S.pos.lon, me: true } : mc ? { lat: mc.lat, lng: mc.lng } : null;
    if (!c) { box.innerHTML = '<p class="hint">لا يوجد موقع بعد.</p>'; return; }
    const show = (d, cached) => {
      const cur = d.current || {}, w = this.wmo(cur.weather_code);
      const nowH = (cur.time || '').slice(0, 13);
      let hi = d.hourly ? d.hourly.time.findIndex(t => t.slice(0, 13) >= nowH) : -1; if (hi < 0) hi = 0;
      const hrs = d.hourly ? d.hourly.time.slice(hi, hi + 12).map((t, k) => ({ t, temp: d.hourly.temperature_2m[hi + k], p: d.hourly.precipitation_probability ? d.hourly.precipitation_probability[hi + k] : null, c: d.hourly.weather_code[hi + k] })) : [];
      const allDays = d.daily.time.map((t, i) => ({ t, mm: d.daily.precipitation_sum[i] || 0, p: d.daily.precipitation_probability_max ? d.daily.precipitation_probability_max[i] : null,
        mx: d.daily.temperature_2m_max[i], mn: d.daily.temperature_2m_min[i], c: d.daily.weather_code[i], wind: d.daily.wind_speed_10m_max ? d.daily.wind_speed_10m_max[i] : null,
        gust: d.daily.wind_gusts_10m_max ? d.daily.wind_gusts_10m_max[i] : null, dir: d.daily.wind_direction_10m_dominant ? d.daily.wind_direction_10m_dominant[i] : null,
        rh: (() => { if (!d.hourly || !d.hourly.relative_humidity_2m) return null; const v = d.hourly.relative_humidity_2m.filter((_, k) => (d.hourly.time[k] || '').slice(0, 10) === t && _ != null); return v.length ? v.reduce((p, q) => p + q, 0) / v.length : null; })() }));
      const today = (cur.time || '').slice(0, 10) || (allDays[0] || {}).t;
      const days = allDays.filter(x => x.t >= today), yday = allDays.find(x => x.t < today) || null;
      const arrow = deg => deg == null ? '' : `<i class="wx-ar" style="transform:rotate(${Math.round(deg + 180)}deg)">↑</i>`;      // points where the wind blows TO
      const dirName = deg => deg == null ? '' : ['شمالية', 'شمالية شرقية', 'شرقية', 'جنوبية شرقية', 'جنوبية', 'جنوبية غربية', 'غربية', 'شمالية غربية'][Math.round(deg / 45) % 8];
      const r = v => v == null ? '–' : Math.round(v);
      const t0 = days[0] || {}, lo = Math.min(...days.map(x => x.mn)), hi2 = Math.max(...days.map(x => x.mx)), span = Math.max(1, hi2 - lo);
      const tc = t => `hsl(${Math.max(12, Math.min(215, 215 - (t - 5) * 5.8))} 85% 55%)`;
      const place = d._at2 ? escapeHtml(d._at2) : d._me ? 'موقعي' : 'مركز الخريطة';
      const bits = [];
      if ((cur.wind_gusts_10m || 0) >= 50) bits.push(`رياح قوية — الهبّات حتى ${r(cur.wind_gusts_10m)} كم/س، احذر الغبار وضعف الرؤية.`);
      else if ((cur.wind_speed_10m || 0) >= 30) bits.push(`رياح نشطة ${dirName(cur.wind_direction_10m)}.`);
      if (cur.temperature_2m >= 40) bits.push('حرارة عالية — اشرب ماءً كثيرًا وتجنب الظهيرة.'); else if (cur.temperature_2m <= 5) bits.push('برد شديد — تدفّأ جيدًا.');
      const rainDay = days.findIndex(x => (x.p || 0) >= 40 || x.mm >= 1);
      if (rainDay === 0) bits.push(`احتمال مطر اليوم ${r(t0.p)}%.`); else if (rainDay > 0) bits.push(`أول مطر متوقع ${new Date(days[rainDay].t + 'T12:00').toLocaleDateString('ar-SA', { weekday: 'long' })}.`); else bits.push('لا مطر متوقع هذا الأسبوع.');
      // 7-day charts (replace the per-day text lines)
      const wkc = (series, o) => {
        const W = 300, Hh = 96, n = days.length, all = series.flatMap(q => q.v).filter(v => v != null);
        const mn = o.min != null ? o.min : Math.min(...all), mxv = Math.max(...all, o.min != null ? o.min + 1e-6 : -1e9), sp = Math.max(1e-6, mxv - mn);
        const X = i => 18 + i * (W - 36) / Math.max(1, n - 1), Y = v => 24 + (Hh - 56) * (1 - ((v == null ? mn : v) - mn) / sp);
        const lab = (v, i, y, c) => `<text x="${X(i).toFixed(1)}" y="${y.toFixed(1)}" text-anchor="middle" font-size="10.5" fill="${c}">${o.dec ? (+v).toFixed(1) : r(v)}</text>`;
        let body = '';
        series.forEach((q, qi) => {
          if (o.bars) body += q.v.map((v, i) => `<rect x="${(X(i) - 9).toFixed(1)}" y="${Y(v).toFixed(1)}" width="18" height="${Math.max(1, Y(mn) - Y(v)).toFixed(1)}" rx="3" fill="${q.c}" opacity=".85"/>${lab(v, i, Y(v) - 4, 'currentColor')}`).join('');
          else body += `<path d="${q.v.map((v, i) => (i ? 'L' : 'M') + X(i).toFixed(1) + ' ' + Y(v).toFixed(1)).join(' ')}" fill="none" stroke="${q.c}" stroke-width="2.4" stroke-linejoin="round"/>` + q.v.map((v, i) => `<circle cx="${X(i).toFixed(1)}" cy="${Y(v).toFixed(1)}" r="2.6" fill="${q.c}"/>${lab(v, i, qi ? Y(v) + 14 : Y(v) - 7, 'currentColor')}`).join('');
        });
        const ax = days.map((x, i) => `<text x="${X(i).toFixed(1)}" y="${Hh + 4}" text-anchor="middle" font-size="10" fill="currentColor" opacity=".65">${i ? new Date(x.t + 'T12:00').toLocaleDateString('ar-SA', { weekday: 'short' }) : 'اليوم'}</text>`).join('');
        return `<svg class="wx-svg" viewBox="0 0 ${W} ${Hh + 12}" direction="ltr" role="img">${ax}${body}</svg>`;
      };
      const wsec = (h, sub, svg) => `<div class="wx-sec"><h5>${h}</h5><p>${sub}</p>${svg}</div>`;
      const wkSecs = [
        ['الرياح', 'أقصى سرعة كم/س', wkc([{ v: days.map(x => x.wind == null ? 0 : x.wind), c: '#10b981' }], { bars: 1, min: 0 })],
        days.some(x => x.mm >= 0.1) ? ['المطر', 'مجموع اليوم بالمليمتر', wkc([{ v: days.map(x => x.mm || 0), c: '#3b82f6' }], { bars: 1, min: 0, dec: 1 })] : null,
        days.some(x => x.rh != null) ? ['الرطوبة', 'متوسط اليوم %', wkc([{ v: days.map(x => x.rh), c: '#8b5cf6' }], { min: 0 })] : null
      ].filter(Boolean);
      const wkCard = `<div class="wx-card wx-wk" data-wxt="1"><h4>📊 اتجاهات الأسبوع</h4><div class="wx-subtabs wk-tabs">${wkSecs.map((q, n) => `<button type="button" data-n="${n}" aria-selected="${n === 0}">${q[0]}</button>`).join('')}</div>` +
        wkSecs.map((q, n) => `<div class="wx-sec wk-sec${n === 0 ? ' wxs-cur' : ''}" data-n="${n}"><p>${q[1]}</p>${q[2]}</div>`).join('') + `</div>`;
      // Windy-style table: time runs across (3-hourly, all week), one row per measure, colour-coded cells, row names stay put while you scroll
      const mx = (() => {
        const Hh = d.hourly; if (!Hh) return '';
        const idx = []; for (let i = hi; i < Hh.time.length; i++) if (+Hh.time[i].slice(11, 13) % 3 === 0) idx.push(i);
        if (idx.length < 4) return '';
        const wc = v => v == null ? '' : v >= 55 ? '#ef4444' : v >= 40 ? '#fb923c' : v >= 30 ? '#facc15' : v >= 20 ? '#86efac' : v >= 10 ? '#bae6fd' : '#f0f9ff';
        const rc = v => v == null || v < 0.1 ? '' : v >= 5 ? '#a78bfa' : v >= 1 ? '#60a5fa' : '#bae6fd';
        const hc = v => v == null ? '' : `hsl(255 70% ${Math.round(97 - v * 0.38)}%)`;
        const dkey = i => Hh.time[i].slice(0, 10), groups = [];
        idx.forEach(i => { const g = groups[groups.length - 1]; if (g && g.d === dkey(i)) g.n++; else groups.push({ d: dkey(i), n: 1, i0: i }); });
        const dn = (dt, k) => k === 0 && dt === today ? 'اليوم' : new Date(dt + 'T12:00').toLocaleDateString('ar-SA-u-nu-latn', { weekday: 'long', day: 'numeric' });
        const get = (key, i) => Hh[key] ? Hh[key][i] : null;
        const row = (label, fn) => `<tr><th>${label}</th>${idx.map((i, k) => { const c = fn(i); return `<td data-t="${Hh.time[i]}"${c.bg ? ` style="background:${c.bg}${c.dk ? ';color:#111' : ''}"` : ''}${c.cls || (k === 0) ? ` class="${(c.cls || '') + (k === 0 ? ' now' : '')}"` : ''}>${c.h}</td>`; }).join('')}</tr>`;
        const strip = groups.map((g, k) => { const mxw = Math.max(...idx.filter(i => dkey(i) === g.d).map(i => get('wind_gusts_10m', i) != null ? get('wind_gusts_10m', i) : get('wind_speed_10m', i) || 0)); return `<button type="button" class="wxm-d" data-d="${g.d}" style="flex:${g.n};background:${wc(mxw) || '#f0f9ff'}"><b>${dn(g.d, k).split(' ')[0]}</b></button>`; }).join('');
        return `<div class="wx-card"><h4>🗓️ جدول الساعات — أسبوع كامل</h4><div class="wxm-strip" dir="ltr">${strip}</div>
          <div class="wxm" dir="ltr"><table><tr class="wxm-dr"><th></th>${groups.map((g, k) => `<td colspan="${g.n}" data-d="${g.d}">${dn(g.d, k)}</td>`).join('')}</tr>
          ${row('الساعة', i => ({ h: `<small>${new Date(Hh.time[i]).toLocaleTimeString('ar-SA-u-nu-latn', { hour: 'numeric' })}</small>` }))}
          ${row('', i => ({ h: this.wmo(get('weather_code', i))[0] }))}
          ${row('حرارة °', i => ({ h: `<b>${r(get('temperature_2m', i))}°</b>`, bg: `color-mix(in srgb, ${tc(get('temperature_2m', i))} 28%, transparent)` }))}
          ${row('رياح كم/س', i => ({ h: `${arrow(get('wind_direction_10m', i))}${r(get('wind_speed_10m', i))}`, bg: wc(get('wind_speed_10m', i)), dk: 1 }))}
          ${row('هبّات', i => ({ h: `${r(get('wind_gusts_10m', i))}`, bg: wc(get('wind_gusts_10m', i)), dk: 1 }))}
          ${row('مطر مم', i => { const mm = Hh.precipitation ? idx.length && [0, 1, 2].reduce((p, o) => p + (Hh.precipitation[i - o] || 0), 0) : null; return { h: mm >= 0.1 ? mm.toFixed(1) : '·', bg: rc(mm), dk: 1 }; })}
          ${row('احتمال %', i => { const p = get('precipitation_probability', i); return { h: p == null ? '–' : p, bg: p >= 40 ? '#bfdbfe' : '', dk: 1 }; })}
          ${row('رطوبة %', i => ({ h: r(get('relative_humidity_2m', i)), bg: hc(get('relative_humidity_2m', i)), dk: 1 }))}
          </table></div></div>`;
      })();
      const tile = (ic, h, v, sub) => `<div class="wx-tile"><small>${ic} ${h}</small><b>${v}</b><span>${sub || ''}</span></div>`;
      box.innerHTML = (cached ? `<p class="hint wx-off">⚠️ بدون إنترنت — توقعات محفوظة من ${fmtDate(d._at)}</p>` : '') +
        `<div class="wx-hero"><small>${d._me ? '📍 ' : ''}${place}</small><b class="ltr">${r(cur.temperature_2m)}°</b><span>${w[0]} ${w[1]}</span><em class="ltr">أعلى ${r(t0.mx)}° · أدنى ${r(t0.mn)}°</em></div>
        <div class="wx-card wx-sum">${bits.join(' ')}</div>
        <div class="wx-card"><h4>🕐 الساعات القادمة</h4><div class="wx-hours">${hrs.map((h, k) => `<div><small>${k ? new Date(h.t).toLocaleTimeString('ar-SA-u-nu-latn', { hour: 'numeric' }) : 'الآن'}</small><span>${this.wmo(h.c)[0]}</span><b class="ltr">${r(h.temp)}°</b>${h.p >= 10 ? `<small class="wx-p">${h.p}%</small>` : '<small>&nbsp;</small>'}</div>`).join('')}</div></div>
        <div class="wx-card" data-wxt="1"><h4>📅 توقعات 7 أيام</h4><p class="hint wx-tap">اضغط أي يوم لعرض ساعاته</p>` + days.map((x, k) => {
          const dn = k ? new Date(x.t + 'T12:00').toLocaleDateString('ar-SA', { weekday: 'long' }) : 'اليوم';
          const a = (x.mn - lo) / span * 100, bw = Math.max(6, (x.mx - x.mn) / span * 100);
          return `<div class="fc-row2"><b class="fc-d">${dn}</b><span class="fc-i">${this.wmo(x.c)[0]}${x.p >= 20 ? `<small>${x.p}%</small>` : ''}</span><span class="fc-lo ltr">${r(x.mn)}°</span>
            <span class="fc-bar"><i style="inset-inline-start:${a.toFixed(1)}%;width:${bw.toFixed(1)}%;background:linear-gradient(270deg,${tc(x.mn)},${tc(x.mx)})"></i>${k === 0 && cur.temperature_2m != null ? `<u style="inset-inline-start:${Math.max(0, Math.min(100, (cur.temperature_2m - lo) / span * 100)).toFixed(1)}%"></u>` : ''}</span><span class="fc-hi ltr">${r(x.mx)}°</span>
          </div>`;
        }).join('') + `</div>${wkCard}${mx}
        <div class="wx-tiles">${tile('🌡️', 'الإحساس', r(cur.apparent_temperature) + '°', cur.apparent_temperature < cur.temperature_2m - 1 ? 'أبرد بسبب الرياح' : cur.apparent_temperature > cur.temperature_2m + 1 ? 'أدفأ بسبب الرطوبة' : 'قريب من الفعلية')}
          ${tile('💧', 'الرطوبة', r(cur.relative_humidity_2m) + '%', cur.relative_humidity_2m < 30 ? 'جو جاف' : cur.relative_humidity_2m > 70 ? 'رطب' : 'معتدلة')}
          ${tile('🌧️', 'المطر', `${r(Math.max(0, ...hrs.map(h => h.p || 0)))}<small>%</small>`, 'أعلى احتمال خلال 12 ساعة')}
          ${tile('💨', 'الرياح', `${r(cur.wind_speed_10m)}<small> كم/س</small>`, `${arrow(cur.wind_direction_10m)} ${dirName(cur.wind_direction_10m)}`)}
          ${tile('🌬️', 'الهبّات', cur.wind_gusts_10m != null ? `${r(cur.wind_gusts_10m)}<small> كم/س</small>` : '–', cur.wind_gusts_10m >= 50 ? 'قوية — احذر الغبار' : cur.wind_gusts_10m >= 35 ? 'نشطة' : 'خفيفة')}</div>
        <div class="wx-card" id="wx-detc" data-wxt="2"><h4>📈 الساعات</h4><div class="wx-chips">${days.map((x, k) => `<button type="button" class="wx-chip${k ? '' : ' on'}" data-k="${k}"><small>${k ? new Date(x.t + 'T12:00').toLocaleDateString('ar-SA', { weekday: 'short' }) : 'اليوم'}</small><b>${new Date(x.t + 'T12:00').toLocaleDateString('en-GB', { day: 'numeric' })}</b></button>`).join('')}</div><div id="wx-det"></div></div>
        <div class="wx-card" id="wx-tide" data-wxt="3"></div>
        ${yday ? `<div class="wx-card"><h4>↔️ مقارنة يومية</h4><p class="wx-cmp">${(() => { const df = Math.round(t0.mx - yday.mx); return df === 0 ? 'العظمى اليوم مثل أمس.' : `العظمى اليوم أ${df > 0 ? 'على' : 'برد'} من أمس بـ ${Math.abs(df)}°.`; })()}</p>${[['اليوم', t0], ['أمس', yday]].map(([n, x]) => `<div class="fc-row2 cmp"><b class="fc-d">${n}</b><span></span><span class="fc-lo ltr">${r(x.mn)}°</span><span class="fc-bar"><i style="inset-inline-start:${((x.mn - lo) / span * 100).toFixed(1)}%;width:${Math.max(6, (x.mx - x.mn) / span * 100).toFixed(1)}%;background:linear-gradient(270deg,${tc(x.mn)},${tc(x.mx)})"></i></span><span class="fc-hi ltr">${r(x.mx)}°</span></div>`).join('')}</div>` : ''}
        <p class="srch-gby">Open-Meteo</p>`;
      // day detail charts (temperature curve, rain chance, wind, humidity) for the chosen day
      const H = d.hourly || {}, dayIdx = dt => (H.time || []).map((t, i) => t.slice(0, 10) === dt ? i : -1).filter(i => i >= 0);
      const chart = (vals, o) => {
        const W = 300, Hh = 84, n = vals.length; if (!n) return '';
        const mn = o.min != null ? o.min : Math.min(...vals), mxv = o.max != null ? o.max : Math.max(...vals), sp = Math.max(1e-6, mxv - mn);
        const X = i => 4 + i * (W - 8) / Math.max(1, n - 1), Y = v => 20 + (Hh - 30) * (1 - (v - mn) / sp);
        const pts = vals.map((v, i) => [X(i), Y(v == null ? mn : v)]);
        const line = pts.map((p, i) => (i ? 'L' : 'M') + p[0].toFixed(1) + ' ' + p[1].toFixed(1)).join(' ');
        const body = o.bars ? vals.map((v, i) => `<rect x="${(X(i) - 4.5).toFixed(1)}" y="${Y(v)}" width="9" height="${Math.max(0, Hh - 8 - Y(v)).toFixed(1)}" rx="2" fill="${o.color}" opacity=".85"/>`).join('')
          : `<path d="${line} L${pts[n - 1][0]} ${Hh - 8} L${pts[0][0]} ${Hh - 8} Z" fill="${o.color}" opacity=".18"/><path d="${line}" fill="none" stroke="${o.color}" stroke-width="2.4" stroke-linejoin="round"/>`;
        const imax = vals.indexOf(Math.max(...vals)), imin = vals.indexOf(Math.min(...vals));
        const mk = o.mark ? `<circle cx="${pts[imax][0]}" cy="${pts[imax][1]}" r="3.5" fill="${o.color}"/><text x="${pts[imax][0]}" y="${pts[imax][1] - 7}" text-anchor="middle" font-size="11" fill="currentColor">${o.dec ? vals[imax].toFixed(1) : r(vals[imax])}${o.unit || ''}</text><circle cx="${pts[imin][0]}" cy="${pts[imin][1]}" r="3.5" fill="${o.color}"/><text x="${pts[imin][0]}" y="${pts[imin][1] + 14}" text-anchor="middle" font-size="11" fill="currentColor">${o.dec ? vals[imin].toFixed(1) : r(vals[imin])}${o.unit || ''}</text>` : '';
        const ax = [0, 6, 12, 18].map(h => `<text x="${X(h)}" y="${Hh + 12}" text-anchor="${h === 0 ? 'start' : 'middle'}" font-size="10" fill="currentColor" opacity=".6">${h === 0 ? '12ص' : h === 12 ? '12م' : (h % 12) + (h < 12 ? 'ص' : 'م')}</text><line x1="${X(h)}" x2="${X(h)}" y1="4" y2="${Hh - 8}" stroke="currentColor" opacity=".12" stroke-dasharray="3 3"/>`).join('');
        return `<svg class="wx-svg" viewBox="0 0 ${W} ${Hh + 16}" direction="ltr" role="img">${ax}${body}${mk}</svg>`;
      };
      const showDay = k => {
        const x = days[k], ix = dayIdx(x.t), pick = key => ix.map(i => (H[key] || [])[i]);
        const T = pick('temperature_2m'), P = pick('precipitation_probability'), WS = pick('wind_speed_10m'), RH = pick('relative_humidity_2m'), PR = pick('precipitation');
        const ok = a => a.length >= 20 && a.every(v => v != null);
        const sum = a => a.reduce((p, q) => p + (q || 0), 0);
        const nowI = (H.time || []).findIndex(t => t.slice(0, 13) >= nowH), last24 = nowI > 0 ? sum((H.precipitation || []).slice(Math.max(0, nowI - 24), nowI)) : null, next24 = nowI >= 0 ? sum((H.precipitation || []).slice(nowI, nowI + 24)) : null;
        const sec = (h, sub, svg) => svg ? `<div class="wx-sec"><h5>${h}</h5><p>${sub}</p>${svg}</div>` : '';
        const rainTot = x.mm != null ? `<div class="wx-rows"><div><small>آخر 24 ساعة</small><b>${last24 == null ? '–' : last24.toFixed(1)} مم</b></div><div><small>الـ 24 ساعة القادمة</small><b>${next24 == null ? '–' : next24.toFixed(1)} مم</b></div><div><small>مجموع هذا اليوم</small><b>${x.mm.toFixed(1)} مم</b></div></div>` : '';
        $('#wx-det', box).innerHTML =
          sec('درجة الحرارة', `بين ${r(x.mn)}° و${r(x.mx)}°`, ok(T) ? chart(T, { color: '#f59e0b', mark: 1, unit: '°' }) : '') +
          sec('الرياح', `حتى ${r(x.wind)} كم/س ${arrow(x.dir)} ${dirName(x.dir)}`, ok(WS) ? chart(WS, { color: '#10b981', min: 0 }) : '') +
          sec('المطر', `احتمال الهطول — الأعلى ${r(x.p || 0)}%`, ok(P) ? chart(P, { color: '#3b82f6', bars: 1, min: 0, max: 100 }) + rainTot : rainTot) +
          sec('الرطوبة', `المتوسط ${r(x.rh)}%`, ok(RH) ? chart(RH, { color: '#8b5cf6', min: 0, max: 100 }) : '');
        box.querySelectorAll('#wx-detc .wx-chip').forEach(b => b.classList.toggle('on', +b.dataset.k === k));
        try { this.detTabs(box); } catch (e) {}
      };
      box.querySelectorAll('#wx-detc .wx-chip').forEach(b => b.onclick = () => showDay(+b.dataset.k));
      box.querySelectorAll('.wxm-d').forEach(b => b.onclick = () => {                 // jump to a day in the table
        const sc = box.querySelector('.wxm'), td = sc && sc.querySelector(`.wxm-dr td[data-d="${b.dataset.d}"]`);
        if (sc && td) sc.scrollTo({ left: td.offsetLeft - 76, behavior: 'smooth' });
      });
      showDay(0);
      try { this.tides(box, c, days, chart, dayIdx, H); } catch (e) {}
      try { this.wxTabs(box); } catch (e) {}
      box.querySelectorAll('.fc-row2').forEach((el, k) => { el.tabIndex = 0; el.setAttribute('role', 'button'); const go = () => { showDay(k); if (box._setTab) box._setTab(2); try { box.querySelector('.wx-tabs').scrollIntoView({ block: 'nearest' }); } catch (e) {} }; el.onclick = go; el.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); go(); } }; });
    };
    box.innerHTML = '<p class="hint">جارٍ تحميل الطقس…</p>';
    try {
      const u = `https://api.open-meteo.com/v1/forecast?latitude=${c.lat.toFixed(3)}&longitude=${c.lng.toFixed(3)}` +
        '&current=temperature_2m,apparent_temperature,relative_humidity_2m,wind_speed_10m,wind_direction_10m,wind_gusts_10m,weather_code,precipitation' +
        '&hourly=temperature_2m,precipitation_probability,precipitation,weather_code,relative_humidity_2m,wind_speed_10m,wind_gusts_10m,wind_direction_10m&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_sum,precipitation_probability_max,wind_speed_10m_max,wind_gusts_10m_max,wind_direction_10m_dominant' +
        '&forecast_days=7&past_days=1&timezone=auto&wind_speed_unit=kmh';
      const r = await fetch(u); const d = await r.json(); if (!d.daily) throw new Error('bad');
      d._at = Date.now(); d._me = !!c.me;
      if (at) { d._at2 = c.name || 'المكان المحدد'; show(d, false); return; }   // a chosen place: not saved as «my» weather
      Store.kvSet('wxFc', d).catch(() => {}); show(d, false);
      this.nowTemp = d.current && d.current.temperature_2m; try { Quick.render(); } catch (e) {}
    } catch (e) {
      const d = at ? null : await Store.kvGet('wxFc', null).catch(() => null);
      if (d && d.current) show(d, true); else box.innerHTML = '<p class="hint">تعذّر تحميل الطقس — تحقق من الإنترنت.</p>';
    }
  },

  /** «الأمطار المتوقعة» on the map: radar barely covers Saudi Arabia, so a grid of the
   *  weather model's rain for the next hours is drawn over the view (blue = rain). */
  async rainGrid() {
    const m = MapView.map; if (!m || !this.on('rain')) return;
    const b = m.getBounds(), N = 6, pts = [];
    for (let i = 0; i < N; i++) for (let k = 0; k < N; k++)
      pts.push([b.getSouth() + (i + 0.5) * (b.getNorth() - b.getSouth()) / N, b.getWest() + (k + 0.5) * (b.getEast() - b.getWest()) / N]);
    const key = pts[0].map(v => v.toFixed(1)).join() + m.getZoom();
    if (this._rgKey === key && Date.now() - this._rgAt < 600000) return;
    this._rgKey = key; this._rgAt = Date.now();
    try {
      const r = await fetch('https://api.open-meteo.com/v1/forecast?latitude=' + pts.map(p => p[0].toFixed(3)).join(',') + '&longitude=' + pts.map(p => p[1].toFixed(3)).join(',') +
        '&hourly=precipitation,precipitation_probability&forecast_hours=6&timezone=auto');
      let j = await r.json(); if (!Array.isArray(j)) j = [j];
      if (!this.on('rain')) return;
      if (this.grid) m.removeLayer(this.grid);
      const g = L.layerGroup();
      const dy = (b.getNorth() - b.getSouth()) / N / 2, dx = (b.getEast() - b.getWest()) / N / 2;
      j.forEach((d, n) => {
        if (!d.hourly) return;
        const mm = Math.max(...d.hourly.precipitation.slice(0, 6)), p = Math.max(...(d.hourly.precipitation_probability || [0]).slice(0, 6));
        if (mm < 0.1 && p < 30) return;
        const a = Math.min(0.55, 0.12 + mm * 0.08 + p / 400), [la, lo] = pts[n];
        L.rectangle([[la - dy, lo - dx], [la + dy, lo + dx]], { stroke: false, fillColor: mm >= 5 ? '#5b21b6' : mm >= 1 ? '#1d4ed8' : '#38bdf8', fillOpacity: a, interactive: false }).addTo(g);
        if (mm >= 0.1 || p >= 50) L.marker([la, lo], { interactive: false, icon: L.divIcon({ className: 'rg-lbl', html: `${mm >= 0.1 ? mm.toFixed(1) + ' مم' : ''}${p ? ' · ' + p + '%' : ''}` }) }).addTo(g);
      });
      g.addTo(m); this.grid = g;
    } catch (e) {}
  }
};

/* =========================================================================
 * 🆘 SOS — one message with where you are, your last saved position (and when),
 * battery and connection; sent by SMS (works without internet), WhatsApp or share.
 * ========================================================================= */
const SOS = {
  text: '',
  remember(p) {                                     // last good fix, kept across restarts
    const now = Date.now();
    if (!p || now - (this._t || 0) < 20000) return; this._t = now;
    try { localStorage.setItem('lastFix', JSON.stringify({ lat: p.lat, lon: p.lon, acc: p.acc, t: now })); } catch (e) {}
  },
  async build() {
    const L1 = [];
    const t = new Date(), p = S.pos;
    const fmtT = d => d.toLocaleString('ar-SA-u-ca-gregory-nu-latn', { weekday: 'short', hour: '2-digit', minute: '2-digit', day: 'numeric', month: 'short' });
    L1.push('🆘 استغاثة — ملاحة أبو فيصل');
    L1.push('وقت الرسالة: ' + fmtT(t));
    if (p) {
      L1.push(`موقعي الآن: ${p.lat.toFixed(6)}, ${p.lon.toFixed(6)}${p.acc ? ' (±' + Math.round(p.acc) + ' م)' : ''}`);
      L1.push(`https://maps.google.com/?q=${p.lat.toFixed(6)},${p.lon.toFixed(6)}`);
      L1.push(toDMS(p.lat, true) + ' ' + toDMS(p.lon, false));
    } else L1.push('موقعي الآن: غير متاح (لا توجد إشارة GPS)');
    let lf = null; try { lf = JSON.parse(localStorage.getItem('lastFix') || 'null'); } catch (e) {}
    if (lf && (!p || haversine(lf.lat, lf.lon, p.lat, p.lon) > 30)) {
      L1.push(`آخر موقع محفوظ: ${lf.lat.toFixed(6)}, ${lf.lon.toFixed(6)} — ${fmtT(new Date(lf.t))}`);
      L1.push(`https://maps.google.com/?q=${lf.lat.toFixed(6)},${lf.lon.toFixed(6)}`);
    }
    try { if (navigator.getBattery) { const b = await navigator.getBattery(); L1.push(`البطارية: ${Math.round(b.level * 100)}%${b.charging ? ' (يشحن)' : ''}`); } } catch (e) {}
    L1.push('الاتصال: ' + (navigator.onLine === false ? 'بدون إنترنت' : 'متصل بالإنترنت'));
    if (p && p.alt != null) L1.push('الارتفاع: ' + Math.round(p.alt) + ' م');
    this.text = L1.join('\n');
    return this.text;
  },
  async open() {
    UI.closeSheet(); $('#sos-text').textContent = 'جارٍ تجهيز الرسالة…'; UI.openSheet('sheet-sos');
    $('#sos-text').textContent = await this.build();
    this.broadcast();
  },
  /** Everyone on the same radio frequency gets an alarm with your position. */
  async broadcast(again) {
    const box = $('#sos-radio');
    if (!Radio.topic()) { if (box) box.innerHTML = '<div class="sos-r off">📻 لا يوجد تردد — اكتب تردداً في «اللاسلكي» ليصل نداء الاستغاثة لكل من عليه.</div>'; return; }
    if (navigator.onLine === false) { if (box) box.innerHTML = '<div class="sos-r off">📻 لا يوجد إنترنت — لم يُبث النداء على التردد. استخدم الرسالة النصية.</div>'; return; }
    const p = S.pos; let lf = null; try { lf = JSON.parse(localStorage.getItem('lastFix') || 'null'); } catch (e) {}
    const q = p || lf; let bat = null;
    try { if (navigator.getBattery) { const b = await navigator.getBattery(); bat = Math.round(b.level * 100); } } catch (e) {}
    const ok = await Radio.sig({ t: 'sos', n: Radio.name(), lat: q ? +q.lat.toFixed(6) : null, lon: q ? +q.lon.toFixed(6) : null, acc: p ? Math.round(p.acc || 0) : null, old: !p, bat, at: Date.now() });
    if (!ok) { if (box) box.innerHTML = '<div class="sos-r off">📻 تعذّر بث النداء على التردد — تحقق من الإنترنت، واستخدم الرسالة النصية.</div><div class="btn-row"><button type="button" class="btn" data-act="sos-again">📻 حاول مرة أخرى</button></div>'; return; }
    this.sentAt = Date.now();
    try { localStorage.setItem('sosActive', JSON.stringify({ at: Date.now(), tp: Radio.topic() })); } catch (e) {}
    this.sync();
    if (box) box.innerHTML = `<div class="sos-r">📻 بُثّ نداء الاستغاثة على التردد ${escapeHtml(S.settings.radioFreq || '')} ${again ? '(مرة أخرى) ' : ''}— يصل لكل من اللاسلكي عنده شغّال.</div>
      <div class="btn-row"><button type="button" class="btn" data-act="sos-again">📻 إعادة البث بموقعي الآن</button><button type="button" class="btn" data-act="sos-cancel">إلغاء الاستغاثة</button></div>`;
  },
  active() { try { return JSON.parse(localStorage.getItem('sosActive') || 'null'); } catch (e) { return null; } },
  /** The red bar on the map while your call for help is out; tap it to cancel. */
  sync() { const a = this.active(), b = $('#sos-active'); if (b) b.hidden = !a; },
  manage() {
    UI.closeSheet(); UI.openSheet('sheet-sos');
    $('#sos-text').textContent = this.text || '';
    const box = $('#sos-radio');
    if (box) box.innerHTML = `<div class="sos-r">🆘 استغاثتك ما زالت نشطة على التردد — كل من عليه يرى موقعك.</div>
      <div class="btn-row"><button type="button" class="btn btn-danger" data-act="sos-cancel">✖ إلغاء الاستغاثة</button><button type="button" class="btn" data-act="sos-again">📻 إعادة البث بموقعي الآن</button></div>`;
  },
  async cancel() {
    const a = this.active();
    try { localStorage.removeItem('sosActive'); } catch (e) {}
    this.sync();
    const ok = Radio.topic() ? await Radio.sig({ t: 'sosoff', n: Radio.name() }) : false;
    UI.toast(ok ? '✅ أُلغيت الاستغاثة — وصل الإلغاء لكل من على التردد' : (a && Radio.topic() ? '⚠️ أُلغيت عندك، لكن تعذّر إرسال الإلغاء (الإنترنت) — أعد المحاولة' : '✅ أُلغيت الاستغاثة'), 4000);
    const box = $('#sos-radio'); if (box) box.innerHTML = '<div class="sos-r off">✅ أُلغيت الاستغاثة.</div>';
    if (!ok && a && Radio.topic()) { try { localStorage.setItem('sosActive', JSON.stringify(a)); } catch (e) {} this.sync(); }
  },
  sms() { location.href = 'sms:?&body=' + encodeURIComponent(this.text); },
  wa() { window.open('https://wa.me/?text=' + encodeURIComponent(this.text), '_blank'); },
  async share() { try { if (navigator.share) { await navigator.share({ text: this.text }); return; } } catch (e) { return; } this.copy(); },
  copy() { copyText(this.text).then(() => UI.toast('📋 نُسخت رسالة الاستغاثة')); }
};

/* =========================================================================
 * 📻 Radio — a live walkie-talkie over the internet.
 * Everyone on the same «تردد» (+ optional private code) stays connected to each
 * other (WebRTC, peer to peer; ntfy.sh only introduces the devices). Your mic is
 * muted until you press the button: while you hold it, the others hear you LIVE.
 * No message list. If a direct connection to someone can't be made (some mobile
 * networks block it), what you said is sent to them as a short clip instead and
 * * (Nothing is ever recorded: no clips, no files — live only.)
 * ========================================================================= */
const Radio = {
  HOST: 'https://ntfy.sh/',
  // the channel runs on Ably (6 million messages a month on the owner's free account; key limited
  // to publish / subscribe / history). Voice goes as 4-second pieces of µ-law audio (≈53 KB each).
  ABLY_REST: 'https://rest.ably.io', ABLY_WS: 'wss://realtime.ably.io', ABLY_SSE: 'https://realtime.ably.io/sse',
  akey() { return atob('NENNeFRHOU95b000UlZpMHpZN01JbzlMT01OVVRaMEtPdjVuXzNETmZpQjpRcXFBTFcuQXprcHE5').split('').reverse().join(''); },
  // STUN finds a direct path; when a phone hotspot or mobile network blocks that, the free
  // public «Open Relay» TURN servers pass the (encrypted) audio along — nothing is stored.
  // exactly the servers of the version that worked live (the public relay added later was dead and only slowed things)
  ICE: [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }],
  // a private relay (free Metered account) carries the sound when mobile networks block the direct path
  ice() {
    const k = x => atob(x).split('').reverse().join('');
    const own = (S.settings.radioTurnu || '').trim() && (S.settings.radioTurnp || '').trim();
    const u = own ? S.settings.radioTurnu.trim() : k('N2JjYTBlMWE0NDA5ODk3M2JhNzA1ZjVk'), p = own ? S.settings.radioTurnp.trim() : k('bkYraDNHTEZOOTlyWUxvVg==');
    return this.ICE.concat([{ urls: ['stun:stun.relay.metered.ca:80'] },
      { urls: ['turn:global.relay.metered.ca:80', 'turn:global.relay.metered.ca:80?transport=tcp', 'turn:global.relay.metered.ca:443', 'turns:global.relay.metered.ca:443?transport=tcp'], username: u, credential: p }]);
  },
  es: null, stream: null, pcs: {}, fail: {}, members: {}, peers: {}, q: [], playing: false,
  topic() {
    const f = String(S.settings.radioFreq || '').replace(/[^0-9a-z.]/gi, '').replace(/\./g, '_');
    const pin = String(S.settings.radioPin || '').replace(/[^0-9a-z]/gi, '');
    return f ? 'dkr-' + f + (pin ? '-' + pin : '') : '';
  },
  me() { return Share.dev(); },
  name() { return (S.settings.radioName || '').trim() || Share.devName(); },
  canTalk() { return !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia && (window.AudioContext || window.webkitAudioContext)); },
  live() { return Object.values(this.pcs).filter(x => x.pc.connectionState === 'connected' || x.pc.iceConnectionState === 'connected' || x.pc.iceConnectionState === 'completed'); },

  /* ---------- channel (presence + signalling over ntfy) ---------- */
  warm() {
    if (!S.settings.radioOn) return;                          // only when the radio is in use
    try { const AC = window.AudioContext || window.webkitAudioContext; if (!this.ac) { this.ac = new AC(); this.idleAudio(); } } catch (e) {}
  },
  async start() {
    this.stop();
    if (!this._kk) { this._kk = 1; ['touchend', 'click', 'keydown'].forEach(ev => document.addEventListener(ev, () => { this.kick(); this.warm(); }, true)); }
    const tp = this.topic();
    this.bg(!!(S.settings.radioOn && tp));
    if (!S.settings.radioOn || !tp) { this.syncUI(); return; }
    this.seen = this.seen || {}; this.wsFails = 0; this.useSse = false;
    this.connect();
    clearInterval(this._hb); clearInterval(this._pl);
    this._hb = setInterval(() => { this.hello('hello'); this.prune(); }, 120000);
    // last resort when neither live connection delivers: read the channel's recent history
    this._pl = setInterval(() => { if (this.poll) this.pull(); }, 8000);
    this.syncUI();
  },
  /** Android app speakers: 'duck' (others lowered), 'talk' (others paused), 'off'. */
  focus(mode) {
    if (this._focus === mode) return; this._focus = mode;
    try { if (window.AndroidApp && AndroidApp.radioFocus) AndroidApp.radioFocus(mode); } catch (e) {}
  },
  /** Android app: keep running behind other apps while the radio is on (notification shown). */
  bg(on) {
    try { if (window.AndroidApp && AndroidApp.radioBg) AndroidApp.radioBg(on, on ? 'التردد ' + (S.settings.radioFreq || '') + ' — تصلك الرسائل حتى في البرامج الأخرى' : ''); } catch (e) {}
  },
  connect() {
    const tp = this.topic(); if (!tp || !S.settings.radioOn) return;
    if (this.useSse || !window.WebSocket) return this.connectSse();
    let ws;
    try { ws = new WebSocket(this.ABLY_WS + '/?key=' + encodeURIComponent(this.akey()) + '&clientId=' + encodeURIComponent(this.me()) + '&format=json&v=2&echo=true&heartbeats=true'); } catch (e) { return this.connectSse(); }
    this.ws = ws; this.wsTp = tp; this.msgSerial = -1;
    ws.onmessage = e => {
      let p; try { p = JSON.parse(e.data); } catch (x) { return; }
      if (p.action === 4) ws.send(JSON.stringify({ action: 10, channel: tp }));                       // connected → attach
      else if (p.action === 11) { this.online = true; this.wsFails = 0; this.lastErr = ''; this.syncUI(); this.hello('hello'); }  // attached
      else if ((p.action === 1 || p.action === 2) && this.acks) {          // ACK / NACK for what we sent
        for (let i = 0; i < (p.count || 1); i++) {
          const k = (p.msgSerial || 0) + i, f = this.acks[k];
          if (f) { delete this.acks[k]; f(p.action === 1 ? { ok: true, status: 201 } : { ok: false, status: (p.error && p.error.statusCode) || 400, err: p.error ? p.error.code + ' ' + p.error.message : 'NACK' }); }
        }
      }
      else if (p.action === 15 && p.messages) p.messages.forEach((m, i) => { m.__i = i; this.fromAbly(m, true, p); });      // messages
      else if (p.action === 9 || p.action === 6 || p.action === 13) {
        if (p.error) { this.lastErr = p.error.code + ' ' + p.error.message; this.syncUI(); }
        try { ws.close(); } catch (x) {}
      }
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null; this.online = false; this.syncUI();
      if (++this.wsFails >= 3) this.useSse = true;                                                     // this screen can't keep a WebSocket
      if (S.settings.radioOn && this.topic() === tp) setTimeout(() => { if (!this.ws && !this.es && S.settings.radioOn) this.connect(); }, 3000);
    };
  },
  connectSse() {
    const tp = this.topic(); if (!tp) return;
    try {
      const es = new EventSource(this.ABLY_SSE + '?v=2&key=' + encodeURIComponent(this.akey()) + '&clientId=' + encodeURIComponent(this.me()) + '&channels=' + encodeURIComponent(tp));
      this.es = es;
      es.onopen = () => { this.online = true; this.syncUI(); this.hello('hello'); };
      es.onerror = () => { this.online = false; this.syncUI(); };
      es.onmessage = e => { try { const m = JSON.parse(e.data); (m.messages || [m]).forEach(x => this.fromAbly(x, true)); } catch (x) {} };
    } catch (e) { this.poll = true; }
  },
  /** Ably message → the channel's message shape (signals, voice pieces, voice notes). */
  fromAbly(m, live, env) {
    if (!m) return;
    const id = m.id || (env && env.id ? env.id + ':' + (m.__i || 0) : null);
    const time = (m.timestamp || (env && env.timestamp) || Date.now()) / 1000;
    let data = m.data; if (typeof data !== 'string') { try { data = JSON.stringify(data); } catch (e) { return; } }
    const base = { id, time, event: 'message', _live: live ? undefined : false };
    if (m.name === 'sig') return this.rx(Object.assign(base, { title: 'dkrsig', message: data }));
    let o; try { o = JSON.parse(data); } catch (e) { return; }
    if (m.name === 'clip' && o.m && o.a) {
      if (o.m.dev === this.me()) return;
      const url = URL.createObjectURL(new Blob([this.wav([this.muDec(o.a)], o.r || 10000, o.r || 10000)], { type: 'audio/wav' }));
      return this.rx(Object.assign(base, { title: encodeURIComponent(JSON.stringify(o.m)), attachment: { url } }));
    }
    if (m.name === 'vn' && o.m && o.a) {                                    // a voice note arrives in parts
      if (o.m.dev === this.me()) return;
      const vp = this.vparts || (this.vparts = {}); const k = o.m.id;
      const e = vp[k] || (vp[k] = { parts: [], got: 0, t: Date.now() });
      if (e.parts[o.m.i]) return; e.parts[o.m.i] = o.a; e.got++;
      if (e.got < o.m.of) return;
      delete vp[k];
      const url = URL.createObjectURL(new Blob([this.wav(e.parts.map(a => this.muDec(a)), o.r || 10000, o.r || 10000)], { type: 'audio/wav' }));
      const meta = { k: 'dkr3', n: o.m.n, dev: o.m.dev, d: o.m.d };
      return this.rx(Object.assign(base, { id: 'vn' + k, title: encodeURIComponent(JSON.stringify(meta)), attachment: { url } }));
    }
  },
  async pub(name, data, extras, channel) {
    const tp = channel || this.topic(); if (!tp) return { ok: false, status: 0 };
    // on the open connection (already identified) when there is one — answered by ACK / NACK
    const ws = this.ws;
    if (!channel && ws && ws.readyState === 1 && this.online) {
      const serial = this.msgSerial = (this.msgSerial || 0) + 1;
      const res = await new Promise(done => {
        (this.acks = this.acks || {})[serial] = done;
        try { ws.send(JSON.stringify({ action: 15, channel: tp, msgSerial: serial, messages: [{ name, data }] })); } catch (e) { delete this.acks[serial]; done(null); return; }
        setTimeout(() => { if (this.acks[serial]) { delete this.acks[serial]; done(null); } }, 10000);
      });
      if (res) return res;                                                  // no answer: try the other way
    }
    try {
      const r = await fetch(this.ABLY_REST + '/channels/' + encodeURIComponent(tp) + '/messages', {
        method: 'POST', headers: { Authorization: 'Basic ' + btoa(this.akey()), 'Content-Type': 'application/json', 'X-Ably-Version': '2', 'X-Ably-ClientId': btoa(this.me()) },
        body: JSON.stringify(Object.assign({ name, data, clientId: this.me() }, extras ? { extras } : {}))
      });
      let err = '';
      if (!r.ok) { try { const j = await r.json(); err = j && j.error ? (j.error.code + ' ' + j.error.message) : ''; } catch (x) {} this.lastErr = err; }
      return { ok: r.ok, status: r.status, err };
    } catch (e) { return { ok: false, status: 0, err: (e && e.message) || 'network' }; }
  },
  /* µ-law (telephone) audio: 1 byte per sample, so 4 s of speech fits in one message */
  muEnc(bufs, rate, out) {
    let n = 0; bufs.forEach(b => { n += b.length; });
    const all = new Float32Array(n); let o = 0; bufs.forEach(b => { all.set(b, o); o += b.length; });
    // noise gate: frames near the background level (between words) are turned right down
    const F = Math.max(64, Math.round(rate * 0.02)), nf = Math.floor(n / F), rms = new Float32Array(nf);
    for (let f = 0; f < nf; f++) { let q = 0; for (let j = f * F; j < (f + 1) * F; j++) q += all[j] * all[j]; rms[f] = Math.sqrt(q / F); }
    if (nf > 4) {
      const sorted = Array.from(rms).sort((a, b) => a - b), floor = Math.max(0.004, sorted[Math.floor(nf * 0.2)]);
      let gk = 1;
      for (let f = 0; f < nf; f++) {
        const want = rms[f] > floor * 2.2 ? 1 : rms[f] > floor * 1.5 ? 0.45 : 0.12;
        for (let j = f * F; j < (f + 1) * F; j++) { gk += (want - gk) * 0.004; all[j] *= gk; }          // smooth, no clicks
      }
    }
    // level: the loudest part brought near full scale (at most ×5), so quiet mics are heard well
    let pk = 0; for (let i = 0; i < n; i++) { const a = Math.abs(all[i]); if (a > pk) pk = a; }
    const amp = pk > 0.01 ? Math.min(5, 0.9 / pk) * 1.6 : 1.6;
    const k = rate / out, m = Math.floor(n / k), u = new Uint8Array(m);
    for (let i = 0; i < m; i++) {
      const a = Math.floor(i * k), b = Math.min(n, Math.floor((i + 1) * k)); let sum = 0;
      for (let j = a; j < b; j++) sum += all[j];
      let v = Math.max(-1, Math.min(1, (sum / Math.max(1, b - a)) * amp)) * 32767 | 0;
      const sign = v < 0 ? 0x80 : 0; if (v < 0) v = -v; if (v > 32635) v = 32635; v += 0x84;
      let ex = 7; for (let mk = 0x4000; (v & mk) === 0 && ex > 0; ex--, mk >>= 1) {}
      u[i] = ~(sign | (ex << 4) | ((v >> (ex + 3)) & 0x0f)) & 0xff;
    }
    let s = ''; for (let i = 0; i < u.length; i += 8192) s += String.fromCharCode.apply(null, u.subarray(i, i + 8192));
    return btoa(s);
  },
  muDec(b64) {
    const s = atob(b64), f = new Float32Array(s.length);
    for (let i = 0; i < s.length; i++) {
      const u = ~s.charCodeAt(i) & 0xff, ex = (u >> 4) & 7;
      let v = ((((u & 0x0f) << 3) + 0x84) << ex) - 0x84;
      f[i] = ((u & 0x80) ? -v : v) / 32768 / 1.6;          // wav() adds the 1.6 gain back
    }
    return f;
  },
  sndBusy() { try { this.seq([[300, 120, 60], [300, 120]]); } catch (e) {} },
  /** Ask for the microphone (needs a tap on iPhone) and hand it to every open connection. */
  async getMic() {
    if (this.stream) return true;
    if (!this.canTalk()) return false;
    try {
      this.route('play-and-record');
      this.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } });
      // standby, like a radio that is switched on: the mic is muted (nothing goes out) until you press
      this.stream.getAudioTracks().forEach(t => { t.enabled = !!this.talking; });
      Object.values(this.pcs).forEach(x => this.attachMic(x.pc));
      this.noMic = false; return true;
    } catch (e) { this.noMic = true; this.micErr = (e && (e.name || e.message)) || 'error'; return false; }
  },
  /** «اختبار الميكروفون»: opens the mic for 4 s and shows how loud it hears you (nothing is kept). */
  async micTest() {
    const box = $('#radio-mictest'); if (!box) return;
    box.hidden = false;
    const info = window.AndroidApp && AndroidApp.appVersion ? ' · تطبيق ' + AndroidApp.appVersion() : '';
    if (!this.canTalk()) { box.innerHTML = `<b class="warn">❌ هذا الجهاز لا يتيح الميكروفون للتطبيق${info}</b>`; return; }
    box.innerHTML = 'جارٍ فتح الميكروفون…';
    this.userTap = true;
    const ok = await this.getMic();
    if (!ok) {
      const why = { NotAllowedError: 'لم يُمنح الإذن', SecurityError: 'لم يُمنح الإذن', NotFoundError: 'لا يوجد ميكروفون متاح للتطبيقات', NotReadableError: 'الميكروفون مشغول بتطبيق أو نظام آخر (مثل مكالمة البلوتوث أو المساعد الصوتي)', OverconstrainedError: 'الميكروفون لا يدعم الإعدادات', AbortError: 'أُوقف فتح الميكروفون' }[this.micErr] || this.micErr;
      box.innerHTML = `<b class="warn">❌ تعذّر فتح الميكروفون: ${escapeHtml(why)}</b><br><small>${escapeHtml(this.micErr)}${info}${window.AndroidApp ? ' — في السيارة: ثبّت نسخة التطبيق 3.6.2 ثم اسمح بالميكروفون، أو أغلق مكالمة البلوتوث' : ''}</small>`;
      return;
    }
    try {
      const AC = window.AudioContext || window.webkitAudioContext; const ac = this.ac || (this.ac = new AC()); if (ac.state === 'suspended') await ac.resume();
      this.stream.getAudioTracks().forEach(t => { t.enabled = true; });
      this.testing = true;
      const src = ac.createMediaStreamSource(this.stream), an = ac.createAnalyser(); an.fftSize = 512; this.voice(ac, src).connect(an);
      const buf = new Uint8Array(an.fftSize); let peak = 0; const t0 = Date.now();
      box.innerHTML = '🎙️ تكلّم الآن… <div class="mt-bar"><i id="mt-lvl"></i></div>';
      await new Promise(res => { const tick = () => {
        an.getByteTimeDomainData(buf); let m = 0; for (const v of buf) m = Math.max(m, Math.abs(v - 128));
        peak = Math.max(peak, m); const el = $('#mt-lvl'); if (el) el.style.width = Math.min(100, m / 1.28) + '%';
        if (Date.now() - t0 < 4000) requestAnimationFrame(tick); else res(); }; tick(); });
      try { src.disconnect(); } catch (e) {}
      this.testing = false;
      if (this.stream && !this.talking) this.stream.getAudioTracks().forEach(t => { t.enabled = false; });
      box.innerHTML = peak > 6 ? `<b style="color:#137333">✅ الميكروفون يعمل — سُمع صوتك (${Math.round(peak / 1.28)}%)</b>` : `<b class="warn">⚠️ الميكروفون فُتح لكن لم يُسمع صوت — قد يكون ميكروفون السيارة غير موصول بالتطبيقات</b><small>${info}</small>`;
    } catch (e) { box.innerHTML = '<b class="warn">❌ ' + escapeHtml(String(e && e.message || e)) + '</b>'; }
    if (!this.talking) this.releaseMic();
  },
  /** Close the microphone completely (the phone's mic indicator goes off). */
  releaseMic() {
    Object.values(this.pcs).forEach(x => this.attachMic(x.pc, true));
    if (this.stream) { this.stream.getTracks().forEach(t => { try { t.stop(); } catch (e) {} }); this.stream = null; }
    this.route('playback');
    clearTimeout(this._ra); this._ra = setTimeout(() => { if (!this.stream && !this.playing && !this.q.length) this.route('auto'); }, 2500);
    this.idleAudio();
  },
  /** The radio's sound engine sleeps when nothing is playing, so it never holds the
   *  speakers away from the guidance voice. */
  idleAudio() {
    clearTimeout(this._ia);
    this._ia = setTimeout(() => { try { if (this.ac && this.ac.state === 'running' && !this.talking && !this.rec && !this.playing && !this.testing && !(typeof Chat !== 'undefined' && Chat.rec)) this.ac.suspend(); } catch (e) {} }, 1500);
  },
  /** iPhone: while the mic is open the sound goes to the earpiece; outside a transmission
   *  the audio session is set back to «playback» so messages come out of the loudspeaker. */
  route(type) {
    try { if (navigator.audioSession && navigator.audioSession.type !== type) navigator.audioSession.type = type; } catch (e) {}
  },
  attachMic(pc, none) {
    const tr = none ? null : (this.stream && this.stream.getAudioTracks()[0]);
    pc.getTransceivers().forEach(t => {
      if ((t.receiver && t.receiver.track && t.receiver.track.kind === 'audio') || (t.sender && t.sender.track && t.sender.track.kind === 'audio')) {
        try { if (t.direction !== 'sendrecv') t.direction = 'sendrecv'; } catch (e) {}
        try { t.sender.replaceTrack(tr || null); } catch (e) {}
      }
    });
  },

  stop() {
    if (this.es) { try { this.es.close(); } catch (e) {} } this.es = null; this.online = false;
    const w = this.ws; this.ws = null; if (w) { try { w.close(); } catch (e) {} }
    this.poll = false;
    clearInterval(this._hb); clearInterval(this._pl);
    Object.keys(this.pcs).forEach(k => this.drop(k));
    if (!S.settings.radioOn) { try { Group.cleanup(); } catch (e) {} }
    if (!this.talking && !S.settings.radioOn) this.releaseMic();   // radio switched off: mic closed completely
    if (!S.settings.radioOn) this.bg(false);
  },
  async sig(obj) {
    const tp = this.topic(); if (!tp) return;
    obj.k = 'dkr2'; obj.from = this.me();
    return (await this.pub('sig', JSON.stringify(obj))).ok;
  },
  // every message, from the live stream or a fetch, goes through here once
  rx(m) {
    if (!m || !m.id) return this.onMsg(m);
    this.seen = this.seen || {}; if (this.seen[m.id]) return; this.seen[m.id] = Date.now();
    if (m.time) this.since = m.id;
    const ks = Object.keys(this.seen); if (ks.length > 400) ks.slice(0, 200).forEach(k => delete this.seen[k]);
    this.onMsg(m);
  },
  /** Read the channel's recent messages (missed chat, or when no live connection works). */
  async pull(since) {
    const tp = this.topic(); if (!tp || !S.settings.radioOn || this._pulling) return;
    this._pulling = true;
    try {
      let start = Date.now() - 60000;
      if (typeof since === 'string' && /h$/.test(since)) start = Date.now() - parseFloat(since) * 3600e3;
      else if (this.lastPull) start = this.lastPull - 2000;
      const r = await fetch(this.ABLY_REST + '/channels/' + encodeURIComponent(tp) + '/messages?direction=forwards&limit=100&start=' + Math.round(start),
        { headers: { Authorization: 'Basic ' + btoa(this.akey()), 'X-Ably-Version': '2' }, cache: 'no-store' });
      if (r.ok) { if (!since) this.lastPull = Date.now(); (await r.json()).forEach(m => this.fromAbly(m, false)); }
    } catch (e) {}
    this._pulling = false;
  },
  hello(kind) {
    const p = S.pos; const sent = Date.now();
    if (kind === 'hello') setTimeout(() => { if (!(this.echo > sent)) { if (!this.poll) { this.poll = true; this.lastPull = sent - 5000; this.pull(); } } else this.poll = false; }, 8000);
    this.sig({ t: kind, n: this.name(), lat: p ? +p.lat.toFixed(5) : null, lon: p ? +p.lon.toFixed(5) : null });
  },
  prune() {
    const cut = Date.now() - 400000;
    Object.keys(this.members).forEach(k => { if (this.members[k].seen < cut) { delete this.members[k]; this.drop(k); } });
    this.syncUI();
  },
  async onMsg(m) {
    if (!m || m.event !== 'message') return;
    if (m.title === 'dkrsig') {
      let d = null;
      try { d = JSON.parse(m.message); } catch (e) {
        if (m.attachment) { try { d = JSON.parse(await (await fetch(m.attachment.url)).text()); } catch (x) {} }
      }
      if (d && d.from === this.me() && d.t === 'hello' && m._live !== false) this.echo = Date.now();
      if (d && d.from === this.me() && d.t === 'talk' && d.on && d.tx === this.txId) this.myTalkAt = (m.time || 0) * 1000 || Date.now();
      const age = m.time ? Date.now() - m.time * 1000 : 0;          // fetched history: only chat is replayed
      if (d && d.k === 'dkr2' && d.t === 'chat') { if (d.from !== this.me()) Chat.add(Object.assign({ id: m.id, at: (m.time || 0) * 1000 || Date.now() }, d), age < 120000); return; }
      if (age > 600000) return;
      if (!d || d.k !== 'dkr2' || d.from === this.me()) return;
      if (d.to && d.to !== this.me()) return;
      const who = this.members[d.from] || (this.members[d.from] = {});
      who.seen = Date.now(); if (d.n) who.n = d.n;
      if (d.lat != null) { this.peers[d.from] = { n: who.n || '؟', lat: d.lat, lon: d.lon, t: Date.now() }; this.drawPeers(); }
      if (d.t === 'hello') {
        // answer a newcomer once (so they see you), not every time: each message counts
        const now = Date.now(); this.told = this.told || {};
        if (!this.told[d.from] || now - this.told[d.from] > 3600e3) { this.told[d.from] = now; this.hello('here'); }
        this.maybeCall(d.from);
        try { Group.onHello(d.from); } catch (e) {}
      }
      else if (d.t === 'here') this.maybeCall(d.from);
      else if (d.t === 'offer') this.answer(d);
      else if (d.t === 'answer') { const x = this.pcs[d.from]; if (x && x.pc.signalingState === 'have-local-offer') { try { await x.pc.setRemoteDescription({ type: 'answer', sdp: d.sdp }); this.flushCands(x); } catch (e) {} } }
      else if (d.t === 'cand') { const x = this.pcs[d.from]; if (x && d.c) { (x.rc = x.rc || []).push(d.c); this.flushCands(x); } }
      else if (d.t === 'bye') this.drop(d.from);
      else if (d.t === 'talk') this.floorMsg(d, who, (m.time || 0) * 1000 || Date.now());
      else if (d.t === 'sos') SOSRx.show(d, who.n || d.n);
      else if (d.t === 'sosoff') SOSRx.off(d.from, who.n || d.n);
      else if (d.t && d.t[0] === 'g' && d.t.length >= 4) { try { Group.onMsg(d); } catch (e) {} }
      this.syncUI();
      return;
    }
    if (m.attachment) {                                                     // a recorded piece of someone's transmission
      let meta = {}; try { meta = JSON.parse(decodeURIComponent(m.title || '')); } catch (e) {}
      if (meta.k === 'dkr3' && meta.dev !== this.me()) { Chat.add({ id: m.id, from: meta.dev, n: meta.n, voice: m.attachment.url, d: meta.d, at: (m.time || 0) * 1000 || Date.now() }, !m.time || Date.now() - m.time * 1000 < 120000); return; }
      if (m.time && Date.now() - m.time * 1000 > 120000) return;            // old pieces from a fetch: not played
      if (meta.k !== 'dkr1' || meta.dev === this.me()) return;
      const x = this.pcs[meta.dev];
      if (x && this.live().includes(x)) return;                              // already heard it live
      if (meta.lat != null) { this.peers[meta.dev] = { n: meta.n, lat: meta.lat, lon: meta.lon, t: Date.now() }; this.drawPeers(); }
      this.q.push({ n: meta.n || '؟', url: m.attachment.url, s: meta.s || 0, last: meta.last !== 0 }); this.next();
      if (meta.last) { if (this.floor && this.floor.from === meta.dev) this.floor.until = Date.now() + 2500; }
      else this.setFloor(meta.dev, meta.n, 0);
    }
  },

  /* ---------- live connections (WebRTC) ---------- */
  newPc(id, offer) {
    this.drop(id);
    const pc = new RTCPeerConnection({ iceServers: this.ice() });
    const x = { pc, id, au: null, dc: null };
    if (offer) {
      const t = pc.addTransceiver('audio', { direction: 'sendrecv' });
      const tr = this.stream && this.stream.getAudioTracks()[0]; if (tr) { try { t.sender.replaceTrack(tr); } catch (e) {} }
    }
    pc.ontrack = e => {
      const au = x.au || (x.au = document.createElement('audio'));
      au.autoplay = true; au.setAttribute('playsinline', ''); au.srcObject = e.streams[0] || new MediaStream([e.track]);
      if (!au.parentNode) { au.style.display = 'none'; document.body.appendChild(au); }
      x.blocked = false;
      const pr = au.play(); if (pr && pr.catch) pr.catch(() => { x.blocked = true; this.syncUI(); });
    };
    pc.onconnectionstatechange = pc.oniceconnectionstatechange = () => {
      const st = pc.connectionState || pc.iceConnectionState;
      if (st === 'connected' || st === 'completed') { delete this.fail[id]; this.pathOf(x); }
      if (st === 'failed' || st === 'closed') { if (st === 'failed') { this.fail[id] = Date.now(); (this.lastPc = this.lastPc || {})[id] = x; } this.drop(id); }
      this.syncUI();
    };
    pc.ondatachannel = e => this.bindDc(x, e.channel);
    // candidates found after the offer/answer went out (slow relay over mobile data) are sent on
    x.lt = {};
    pc.onicecandidate = e => {
      const c = e.candidate; if (!c || !c.candidate) return;
      const ty = (/ typ (\w+)/.exec(c.candidate) || [])[1]; if (ty) x.lt[ty] = 1;
      if (x.sent) this.sig({ t: 'cand', to: id, c: { candidate: c.candidate, sdpMid: c.sdpMid, sdpMLineIndex: c.sdpMLineIndex } });
    };
    this.pcs[id] = x;
    return x;
  },
  bindDc(x, dc) {
    x.dc = dc;
    dc.onmessage = e => {
      try {
        const d = JSON.parse(e.data), who = this.members[x.id] || {};
        if (d.talk) { this.talker = who.n || '؟'; this.sndIn(); this.kick(); }
        else { if (this.talker === (who.n || '؟')) this.talker = null; this.sndRoger(); }
        if (d.lat != null) { this.peers[x.id] = { n: who.n || '؟', lat: d.lat, lon: d.lon, t: Date.now() }; this.drawPeers(); }
        this.syncUI();
      } catch (er) {}
    };
  },
  diag(k) {
    const x = this.pcs[k] || this.lastPc && this.lastPc[k]; if (!x) return '';
    const t = Object.keys(x.lt || {}), w = { host: 'محلي', srflx: 'خارجي', relay: 'خادم', prflx: 'خارجي' };
    return ' · ' + (t.length ? t.map(v => w[v] || v).join('+') : 'لا عناوين') + (x.lt && !x.lt.relay ? ' (الخادم لم يرد)' : '');
  },
  flushCands(x) {
    if (!x.rc || !x.pc.remoteDescription) return;
    x.rc.splice(0).forEach(c => { try { x.pc.addIceCandidate(c).catch(() => {}); } catch (e) {} });
  },
  gathered(pc) {
    return new Promise(res => {
      if (pc.iceGatheringState === 'complete') return res();
      let done = false; const fin = () => { if (!done) { done = true; res(); } };
      pc.addEventListener('icegatheringstatechange', () => { if (pc.iceGatheringState === 'complete') fin(); });
      pc.addEventListener('icecandidate', e => { if (e.candidate && / typ relay/.test(e.candidate.candidate)) setTimeout(fin, 500); });
      setTimeout(fin, 6000);
    });
  },
  async maybeCall(id) {
    // live links are off: every message on the free channel counts (250 a day), and the
    // signalling they need used that up. Recorded pieces carry the voice.
    if (!this.LIVE) return;
    // the device with the smaller id calls, so two devices never call each other at once
    if (this.me() > id) return;
    const x = this.pcs[id];
    if (x && ['connected', 'connecting', 'new'].includes(x.pc.connectionState) && Date.now() - (x.t0 || 0) < 30000) return;
    if (x && x.pc.connectionState === 'connected') return;
    const y = this.newPc(id, true); y.t0 = Date.now();
    this.bindDc(y, y.pc.createDataChannel('ctl'));
    try {
      await y.pc.setLocalDescription(await y.pc.createOffer({ offerToReceiveAudio: true }));
      await this.gathered(y.pc);
      this.sig({ t: 'offer', to: id, n: this.name(), sdp: y.pc.localDescription.sdp }); y.sent = true;
    } catch (e) { this.drop(id); }
  },
  async answer(d) {
    const y = this.newPc(d.from); y.t0 = Date.now();
    try {
      await y.pc.setRemoteDescription({ type: 'offer', sdp: d.sdp }); this.flushCands(y);
      this.attachMic(y.pc);
      await y.pc.setLocalDescription(await y.pc.createAnswer());
      await this.gathered(y.pc);
      this.sig({ t: 'answer', to: d.from, sdp: y.pc.localDescription.sdp }); y.sent = true;
    } catch (e) { this.drop(d.from); }
  },
  // which way the sound goes: straight between the devices, or through the relay server
  async pathOf(x) {
    try {
      const r = await x.pc.getStats(); let pair = null; const c = {};
      r.forEach(v => { if (v.type === 'local-candidate' || v.type === 'remote-candidate') c[v.id] = v; });
      r.forEach(v => { if (v.type === 'transport' && v.selectedCandidatePairId) pair = r.get ? r.get(v.selectedCandidatePairId) : null; });
      if (!pair) r.forEach(v => { if (v.type === 'candidate-pair' && (v.selected || (v.nominated && v.state === 'succeeded'))) pair = pair || v; });
      const l = pair && c[pair.localCandidateId], rm = pair && c[pair.remoteCandidateId];
      x.path = l || rm ? ((l && l.candidateType === 'relay') || (rm && rm.candidateType === 'relay') ? 'relay' : 'direct') : '';
      this.syncUI();
    } catch (e) {}
  },
  // phones refuse to start sound by themselves: every touch gives it another try
  kick() {
    if (this.blockedClip) { this.blockedClip = false; this.next(); }
    Object.values(this.pcs).forEach(x => {
      if (x.au && x.au.paused && x.au.srcObject) { const pr = x.au.play(); if (pr && pr.then) pr.then(() => { x.blocked = false; this.syncUI(); }).catch(() => {}); }
    });
  },
  drop(id) {
    const x = this.pcs[id]; if (!x) return;
    try { x.pc.close(); } catch (e) {}
    if (x.au) { try { x.au.srcObject = null; x.au.remove(); } catch (e) {} }
    delete this.pcs[id];
  },
  ctl(obj) { this.live().forEach(x => { try { if (x.dc && x.dc.readyState === 'open') x.dc.send(JSON.stringify(obj)); } catch (e) {} }); },

  /* ---------- talking ---------- */
  /* ---- One talks at a time (like a real radio): whoever started first keeps the channel;
   *  the others see «هشام يتحدث» and their button stays locked until he lets go. ---- */
  setFloor(from, n, at) {
    const f = this.floor;
    if (!f || f.from !== from) this.floor = { from, n: n || '؟', at: at || Date.now(), until: Date.now() + 9000 };
    else { f.until = Date.now() + 9000; if (n) f.n = n; }
    clearTimeout(this._fl); this._fl = setTimeout(() => this.syncFloor(), 9100);
    this.syncFloor();
  },
  floorMsg(d, who, at) {
    if (d.on) {
      this.setFloor(d.from, who.n || d.n, at);
      // both pressed at once: the one the server heard first keeps it
      if (this.talking && this.myTalkAt && at < this.myTalkAt) { this.up(true); UI.toast('🔴 ' + (who.n || d.n || '') + ' بدأ قبلك — القناة له الآن', 3000); }
    } else if (this.floor && this.floor.from === d.from) { this.floor.until = Date.now() + (this.playing || this.q.length ? 6000 : 400); clearTimeout(this._fl); this._fl = setTimeout(() => this.syncFloor(), 6100); }
    this.syncFloor();
  },
  busy() {                                                          // someone else has the channel
    const f = this.floor;
    if (f && f.until < Date.now() && !(this.playing && this.talker === f.n) && !this.q.length) this.floor = null;
    return this.floor && this.floor.from !== this.me() ? this.floor : null;
  },
  syncFloor() {
    const f = this.busy(), on = !!(S.settings.radioOn && this.topic());
    const b = $('#ptt-talker');
    if (b) { const who = f ? f.n : (this.playing ? this.talker : null); b.textContent = who ? '🎙️ ' + who + ' يتحدث…' : ''; b.hidden = !on || !who; }
    $$('.ptt').forEach(x => x.classList.toggle('locked', !!f && !this.talking));
    $$('.ptt-fab').forEach(x => x.classList.toggle('online', !!(on && this.online)));   // green glow = connected to the frequency
    const now = Date.now(), n = on ? Object.keys(this.members).filter(k => k !== this.me() && this.members[k].seen > now - 400000).length + 1 : 0;
    $$('.ptt-count').forEach(c => { c.textContent = n; c.hidden = !on; });
  },
  async down() {
    if (this.talking) return;
    clearTimeout(this._rel);
    if (!this.topic() || !S.settings.radioOn) { UI.toast('شغّل اللاسلكي واكتب التردد أولاً'); return; }
    const f = this.busy();
    if (f) { this.sndBusy(); UI.toast('🔴 ' + f.n + ' يتحدث الآن — انتظر حتى ينتهي', 2000); return; }
    this.userTap = true; this.kick();
    const hadPermission = this.micOk;
    if (!this.stream) {
      if (!this.canTalk()) { UI.toast(window.AndroidApp ? 'الإرسال من السيارة يحتاج نسخة أندرويد 3.6 (إذن الميكروفون) — الاستماع يعمل' : 'هذا المتصفح لا يسمح بالتسجيل', 6000); return; }
      const ok = await this.getMic();
      if (!ok) { UI.toast(/iPhone|iPad/.test(navigator.userAgent) ? 'اسمح للميكروفون: الإعدادات ← Safari ← الميكروفون ← «سماح»، ثم أعد فتح التطبيق' : 'تعذّر فتح الميكروفون (' + (this.micErr || '') + ') — جرّب «اختبار الميكروفون» في شاشة اللاسلكي', 7000); return; }
      this.micOk = true;
      // the permission question took the press: in «اضغط مطولاً», press again to talk
      if (!hadPermission && S.settings.radioPtt !== 'toggle' && !this.pressed) { this.releaseMic(); UI.toast('🎙️ الميكروفون جاهز — اضغط مطولاً وتكلّم', 3000); return; }
      if (S.settings.radioPtt !== 'toggle' && !this.pressed) { this.releaseMic(); return; }   // let go before it opened
    }
    Object.values(this.pcs).forEach(x => this.attachMic(x.pc));
    this.focus('talk');                                   // car: everything else on the speakers pauses
    Push.send('📻 ' + this.name(), 'يتكلم على التردد ' + (S.settings.radioFreq || '') + ' — افتح التطبيق لتسمعه', 'talk');
    this.talking = true; this.t0 = Date.now(); this.sndTalk();
    this.txId = Math.random().toString(36).slice(2, 8); this.myTalkAt = 0;
    this.sig({ t: 'talk', on: 1, n: this.name(), tx: this.txId });        // the others' buttons lock at once
    this.syncFloor();
    this.stream.getAudioTracks().forEach(t => { t.enabled = true; });          // live to everyone connected
    const p = S.pos; this.ctl({ talk: 1, lat: p ? +p.lat.toFixed(5) : null, lon: p ? +p.lon.toFixed(5) : null });
    // what you say is recorded only while you press, and sent in pieces every 4 s so the others hear you
    // almost as you talk (a live link, when one works, is heard at once and its pieces are skipped)
    this.recStart();
    this._max = setTimeout(() => this.up(), 60000);
    this.syncUI();
  },
  async up(yielded) {
    if (!this.talking) return;
    this.talking = false; clearTimeout(this._max);
    this.ctl({ talk: 0 });
    this.sig({ t: 'talk', on: 0, n: this.name(), tx: this.txId });
    if (yielded) { clearInterval(this._segT); const r = this.rec; this.rec = null; try { r && (r.src.disconnect(), r.pr.disconnect()); } catch (e) {} }
    else this.sndRoger();
    this.syncUI(); this.syncFloor();
    this.recStop();                                       // the last piece is taken first…
    this.focus(this.playing || this.q.length ? 'duck' : 'off');
    clearTimeout(this._rel); this._rel = setTimeout(() => { if (!this.talking) this.releaseMic(); }, /iP(hone|ad|od)/.test(navigator.userAgent) ? 0 : 8000);   // iPhone: at once, so replies stay on the loudspeaker   // …the mic closes 8 s later (a quick reply starts instantly)
    if (this.stream) this.stream.getAudioTracks().forEach(t => { t.enabled = false; });
  },
  /** Voice clean-up before recording: cuts road/engine rumble and hiss (only the speech band
   *  stays), evens out loud and soft speech, then lifts the level (the car mic is quiet). */
  voice(ac, src) {
    const hp = ac.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 220; hp.Q.value = 0.7;     // engine, wind rumble
    const hp2 = ac.createBiquadFilter(); hp2.type = 'highpass'; hp2.frequency.value = 220; hp2.Q.value = 0.7;
    const lp = ac.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 3600; lp.Q.value = 0.7;        // hiss, fan noise
    const cp = ac.createDynamicsCompressor();
    cp.threshold.value = -42; cp.knee.value = 18; cp.ratio.value = 6; cp.attack.value = 0.004; cp.release.value = 0.25;
    const g = ac.createGain(); g.gain.value = +(S.settings.radioBoost || 3);
    src.connect(hp); hp.connect(hp2); hp2.connect(lp); lp.connect(cp); cp.connect(g);
    return g;
  },
  recStart() {
    this.rec = null; clearInterval(this._segT);
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      const ac = this.ac || (this.ac = new AC()); if (ac.state === 'suspended') ac.resume();
      const src = ac.createMediaStreamSource(this.stream), pr = ac.createScriptProcessor(4096, 1, 1), bufs = [];
      pr.onaudioprocess = e => { if (this.rec && this.rec.pr === pr) bufs.push(new Float32Array(e.inputBuffer.getChannelData(0))); };
      this.voice(ac, src).connect(pr); pr.connect(ac.destination);
      this.rec = { src, pr, bufs, rate: ac.sampleRate, tx: Math.random().toString(36).slice(2, 8), s: 0 };
      this._segT = setInterval(() => this.recSeg(false), 4000);
    } catch (e) { this.rec = null; UI.toast('تعذّر التسجيل على هذا الجهاز', 3000); }
  },
  recStop() {
    clearInterval(this._segT);
    const r = this.rec; if (!r) return;
    this.recSeg(true);
    this.rec = null;
    try { r.src.disconnect(); r.pr.disconnect(); } catch (e) {}
  },
  /** Send what was said since the last piece (in order, one after the other). */
  recSeg(last) {
    const r = this.rec; if (!r) return;
    const bufs = r.bufs.splice(0), n = bufs.reduce((a, b) => a + b.length, 0), sec = n / r.rate;
    if (!last && sec < 0.5) { r.bufs.unshift(...bufs); return; }
    if (r.s === 0 && sec < 0.4) return;                    // a press too short to say anything
    const p = S.pos, meta = { k: 'dkr1', n: this.name(), dev: this.me(), tx: r.tx, s: r.s++, last: last ? 1 : 0, d: Math.round(sec * 10) / 10 };
    if (p) { meta.lat = +p.lat.toFixed(5); meta.lon = +p.lon.toFixed(5); }
    const a = this.muEnc(bufs, r.rate, 10000);
    this._chain = (this._chain || Promise.resolve()).then(async () => {
      let why = '';
      for (let i = 0; i < 3; i++) {
        const res = await this.pub('clip', JSON.stringify({ m: meta, r: 10000, a }));
        if (res.ok) { if (last) UI.toast('📻 أُرسل', 1200); return; }
        why = (res.status ? 'HTTP ' + res.status + ' ' : '') + (res.err || '');
        if (res.status === 401 || res.status === 403) break;
        await new Promise(r2 => setTimeout(r2, 1500 * (i + 1)));
      }
      UI.toast('⚠️ تعذّر إرسال جزء من كلامك (' + why + ')', 5000);
    });
  },
  next() {
    if (this.playing || this.talking) return;
    const it = this.q.shift();
    if (!it) { clearTimeout(this._fo); this._fo = setTimeout(() => { if (!this.playing && !this.talking && !this.q.length) { this.focus('off'); if (!this.stream) this.route('auto'); this.idleAudio(); } }, this._end === false ? 6000 : 900); return; }   // mid-transmission: wait for the next piece
    this.focus('duck');                                   // car: navigation / music lowered while a message plays
    if (!this.stream) this.route('playback');             // iPhone: loudspeaker, not the earpiece
    this.playing = it; this.talker = it.n; this.syncUI();
    if (!it.s) this.sndIn();
    const a = this.au || (this.au = new Audio());
    const done = () => { this.playing = false; this._end = !!it.last; if (it.last) this.talker = null; this.syncUI(); setTimeout(() => this.next(), it.last ? 400 : 30); };
    a.onended = () => { if (it.last) this.sndRoger(); done(); };
    a.onerror = done;
    setTimeout(() => {
      a.src = it.url; const pr = a.play();
      // the phone refused to play without a touch: keep it and play it at the next touch
      if (pr && pr.catch) pr.catch(() => { this.q.unshift(it); this.playing = false; this.blockedClip = true; this.syncUI(); });
    }, it.s ? 0 : 160);
  },
  /** Float32 chunks → mono 16-bit WAV at `out` Hz (small, and plays on every phone). */
  wav(bufs, rate, out) {
    let n = 0; bufs.forEach(b => { n += b.length; });
    const all = new Float32Array(n); let o = 0; bufs.forEach(b => { all.set(b, o); o += b.length; });
    const k = rate / out, m = Math.floor(n / k), pcm = new Int16Array(m);
    for (let i = 0; i < m; i++) {
      const a = Math.floor(i * k), b = Math.min(n, Math.floor((i + 1) * k)); let sum = 0;
      for (let j = a; j < b; j++) sum += all[j];
      const v = Math.max(-1, Math.min(1, (sum / Math.max(1, b - a)) * 1.6));
      pcm[i] = v < 0 ? v * 0x8000 : v * 0x7fff;
    }
    const buf = new ArrayBuffer(44 + pcm.length * 2), dv = new DataView(buf);
    const W = (p, s) => { for (let i = 0; i < s.length; i++) dv.setUint8(p + i, s.charCodeAt(i)); };
    W(0, 'RIFF'); dv.setUint32(4, 36 + pcm.length * 2, true); W(8, 'WAVE'); W(12, 'fmt ');
    dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 1, true); dv.setUint32(24, out, true);
    dv.setUint32(28, out * 2, true); dv.setUint16(32, 2, true); dv.setUint16(34, 16, true); W(36, 'data'); dv.setUint32(40, pcm.length * 2, true);
    new Int16Array(buf, 44).set(pcm);
    return buf;
  },

  /* ---------- sounds (like a real walkie-talkie) ---------- */
  seq(notes) { let t = 0; notes.forEach(([f, d, gap]) => { setTimeout(() => this.beep(f, d / 1000), t); t += d + (gap || 0); }); setTimeout(() => this.idleAudio(), t + 50); },
  sndTalk() { this.seq([[1500, 110]]); },                                  // your mic opens: «بيب»
  sndRoger() { this.seq([[1250, 120, 80], [1250, 120]]); },                 // end of a transmission: «بيب بيب»
  sndIn() { this.seq([[950, 70, 35], [1350, 70]]); },                     // someone starts talking
  unlock() { try { const a = this.au || (this.au = new Audio()); if (!this._ul) { this._ul = 1; a.src = 'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQAAAAA='; const p = a.play(); if (p && p.catch) p.catch(() => {}); } } catch (e) {} },
  beep(f, d) {
    try {
      const AC = window.AudioContext || window.webkitAudioContext; const ac = this.ac || (this.ac = new AC());
      if (ac.state === 'suspended') ac.resume();
      const t = ac.currentTime, g = ac.createGain();
      g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(0.9, t + 0.006);
      g.gain.setValueAtTime(0.9, t + Math.max(0.01, d - 0.03)); g.gain.exponentialRampToValueAtTime(0.001, t + d);
      g.connect(ac.destination);
      const o = ac.createOscillator(); o.frequency.value = f; o.type = 'sine'; o.connect(g);
      const o2 = ac.createOscillator(), g2 = ac.createGain(); o2.frequency.value = f; o2.type = 'square'; g2.gain.value = 0.18;   // a radio-like edge
      o2.connect(g2); g2.connect(g);
      [o, o2].forEach(x => { x.start(t); x.stop(t + d + 0.02); });
    } catch (e) {}
  },

  /* ---------- map & UI ---------- */
  drawPeers() {
    const m = MapView.map; if (!m) return;
    this.lay = this.lay || L.layerGroup().addTo(m);
    this.lay.clearLayers();
    const cut = Date.now() - 3 * 3600e3;
    Object.values(this.peers).filter(p => p.t > cut && p.lat != null).forEach(p => {
      L.marker([p.lat, p.lon], { icon: L.divIcon({ className: 'radio-peer', html: '<div><i>📻</i></div>', iconSize: [10, 10], iconAnchor: [5, 5] }) })
        .on('click', () => Place.openNamed({ lat: p.lat, lon: p.lon, name: '📻 ' + p.n, icon: '📻', label: 'آخر ظهور ' + Share.ago(p.t) }))
        .addTo(this.lay);
    });
  },
  syncUI() {
    const on = !!(S.settings.radioOn && this.topic());
    document.body.classList.toggle('radio-on', on);
    try { FabFit.go && FabFit.go(); } catch (e) {}
    document.body.classList.toggle('radio-fab', S.settings.radioFab !== false);
    document.body.classList.toggle('radio-talk', !!this.talking);
    document.body.classList.toggle('radio-rx', !!this.talker);
    const n = Object.keys(this.members).filter(k => this.members[k].seen > Date.now() - 400000).length, lv = this.live().length;
    const st = $('#radio-state');
    if (st) st.textContent = !on ? 'مغلق' : this.talking ? '🔴 على الهواء…' : this.talker ? '🔊 ' + this.talker + ' يتكلم' : !this.online ? (this.lastErr ? '⚠️ ' + this.lastErr : '⏳ يتصل…') : n ? `🟢 متصل · ${n} على التردد${lv < n ? ` (${lv} مباشر)` : ''}` : '🟢 بانتظار من يدخل التردد';
    const pw = $('#radio-power'); if (pw) pw.classList.toggle('on', !!S.settings.radioOn);
    const f = $('#radio-freq'); if (f && document.activeElement !== f) f.value = S.settings.radioFreq || '';
    try { this.renderRecent(); } catch (e) {}
    const nm = $('#radio-name'); if (nm && document.activeElement !== nm) nm.value = S.settings.radioName || '';
    const pn = $('#radio-pin'); if (pn && document.activeElement !== pn) pn.value = S.settings.radioPin || '';
    ['turnu', 'turnp'].forEach(k => { const el = $('#radio-' + k); if (el && document.activeElement !== el) el.value = S.settings['radio' + k[0].toUpperCase() + k.slice(1)] || ''; });
    const ft = $('#radio-fab-t'); if (ft) ft.checked = S.settings.radioFab !== false;
    $$('[data-act=radio-ptt]').forEach(b => b.classList.toggle('on', b.dataset.v === (S.settings.radioPtt === 'toggle' ? 'toggle' : 'hold')));
    const pl = $('.ptt-big b'); if (pl) pl.textContent = this.talking ? (S.settings.radioPtt === 'toggle' ? 'على الهواء — اضغط للإنهاء' : 'على الهواء…') : (S.settings.radioPtt === 'toggle' ? 'اضغط مرة وتكلّم' : 'اضغط مطولاً وتكلّم');
    try { Push.sync(); } catch (e) {}
    $$('[data-act=radio-boost]').forEach(b => b.classList.toggle('on', +b.dataset.v === +(S.settings.radioBoost || 3)));
    try { this.syncFloor(); } catch (e) {}
    try { const v = document.body.classList.contains('radio-on') && document.body.classList.contains('radio-fab'); if (v !== this._fabVis) { this._fabVis = v; if (FabFit.go) FabFit.go(); } } catch (e) {}
    const lk = $('#radio-links');
    if (lk) {
      const now = Date.now(), rows = Object.keys(this.members).filter(k => k !== this.me() && this.members[k].seen > now - 400000).map(k => {
        const x = this.pcs[k], nm = escapeHtml(this.members[k].n || '؟');
        const cs = x ? (x.pc.connectionState || x.pc.iceConnectionState) : '';
        const ok = x && (cs === 'connected' || x.pc.iceConnectionState === 'connected' || x.pc.iceConnectionState === 'completed');
        const s = ok ? (x.blocked ? '🔇 الصوت موقوف — المس الشاشة' : '🟢 مباشر' + (x.path === 'relay' ? ' عبر خادم وسيط' : x.path === 'direct' ? ' (اتصال مباشر)' : ''))
          : this.fail[k] && now - this.fail[k] < 120000 ? '❌ تعذّر الاتصال' + this.diag(k)
          : x && now - (x.t0 || now) > 25000 ? '❌ لم يكتمل الاتصال' + this.diag(k)
          : x ? '⏳ يتصل…' : '📻 على التردد · ' + Share.ago(this.members[k].seen);
        return `<div class="rf-link"><b>${nm}</b><span>${s}</span></div>`;
      });
      lk.innerHTML = on ? rows.join('') : ''; lk.hidden = !on || !rows.length;
    }
    try { Group.render(); } catch (e) {}
    const tk = $('#radio-talker'); if (tk) { tk.textContent = this.talker ? '🔊 ' + this.talker : ''; tk.hidden = !this.talker; }
  },
  /** The last few frequencies, one tap to switch (a convoy often uses 2–3 channels). */
  remember(f) {
    f = String(f || '').trim(); if (!f) return;
    const l = (S.settings.radioRecent || []).filter(x => x !== f); l.unshift(f); S.settings.radioRecent = l.slice(0, 5);
  },
  renderRecent() {
    const box = $('#radio-recent'); if (!box) return;
    const l = (S.settings.radioRecent || []).filter(x => x !== S.settings.radioFreq);
    box.hidden = !l.length;
    box.innerHTML = l.length ? '<small>آخر الترددات</small>' + l.map(f => `<button type="button" data-act="radio-recent" data-f="${escapeHtml(f)}">${escapeHtml(f)}</button>`).join('') : '';
  },
  open() { UI.closeSheet(); this.unlock(); this.syncUI(); UI.openSheet('sheet-radio'); clearInterval(this._ui); this._ui = setInterval(() => this.syncUI(), 5000); },
  power() {
    if (!S.settings.radioOn && !this.topic()) { UI.toast('اكتب التردد أولاً'); $('#radio-freq').focus(); return; }
    S.settings.radioOn = !S.settings.radioOn; if (S.settings.radioOn) this.remember(S.settings.radioFreq); saveSettings(); this.unlock();
    // ask for the mic now (one question), then close it again until you talk
    if (S.settings.radioOn) { this.userTap = true; this.getMic().then(ok => { if (ok) this.micOk = true; if (!this.talking) this.releaseMic(); }); }
    if (!S.settings.radioOn) this.sig({ t: 'bye' });
    this.start(); try { Quick.render(); } catch (e) {}
    UI.toast(S.settings.radioOn ? '📻 متصل على التردد ' + S.settings.radioFreq + ' — اضغط وتكلّم' : '📻 أُغلق اللاسلكي');
  },
  bindPTT(el) {
    // «اضغط مطولاً» (default, like a real walkie-talkie): talk while the finger is down.
    // «ضغطة واحدة»: one tap starts, the next tap ends.
    const dn = e => {
      e.preventDefault(); e.stopPropagation(); this.unlock(); this.pressed = true;
      try { el.setPointerCapture(e.pointerId); } catch (x) {}               // the finger may slide a little: the button keeps it
      if (S.settings.radioPtt === 'toggle') { if (this.talking) this.up(); else this.down(); return; }
      this.down();
    };
    const upH = e => { e.preventDefault(); this.pressed = false; if (S.settings.radioPtt === 'toggle') return; if (this.talking) this.up(); };
    el.addEventListener('pointerdown', dn); el.addEventListener('pointerup', upH); el.addEventListener('pointercancel', upH);
    el.addEventListener('contextmenu', e => e.preventDefault());
    // on the map: the map must not take the touch (it used to start a drag and cut the transmission)
    ['touchstart', 'touchmove', 'mousedown', 'dblclick', 'wheel'].forEach(ev => el.addEventListener(ev, e => e.stopPropagation(), { passive: ev !== 'touchstart' && ev !== 'touchmove' }));
    ['touchstart', 'touchmove'].forEach(ev => el.addEventListener(ev, e => { if (e.cancelable) e.preventDefault(); }, { passive: false }));
  }
};

/* 🆘 An SOS heard on the radio frequency: alarm, card with the caller's position, red marker. */
const SOSRx = {
  cur: null, mk: {},
  show(d, name) {
    if (d.lat == null) return;
    this.cur = Object.assign({}, d, { n: name || d.n || '؟' });
    const here = S.pos;
    const dist = here ? haversine(here.lat, here.lon, d.lat, d.lon) : null, br = here ? bearing(here.lat, here.lon, d.lat, d.lon) : null;
    $('#sosrx-name').textContent = '📻 ' + this.cur.n;
    $('#sosrx-meta').textContent = [new Date(d.at || Date.now()).toLocaleTimeString('ar-SA-u-nu-latn', { hour: '2-digit', minute: '2-digit' }),
      dist != null ? `على بعد ${fmtDist(dist)} ${X('باتجاه', '')} ${cardinal(br)}` : '', d.bat != null ? `بطاريته ${d.bat}%` : '', d.old ? 'آخر موقع محفوظ له' : (d.acc ? `دقة ±${d.acc} م` : '')].filter(Boolean).join(' · ');
    $('#sosrx-coord').textContent = `${d.lat.toFixed(6)}, ${d.lon.toFixed(6)}\n${toDMS(d.lat, true)} ${toDMS(d.lon, false)}`;
    this.mark(d.from, d.lat, d.lon, this.cur.n);
    UI.openSheet('sheet-sosrx');
    this.alarm();
    Voice.say(`استغاثة من ${this.cur.n}.${dist != null ? ' على بعد ' + Voice.dist(dist, 'ar') + '.' : ''}`, { urgent: true, alert: true, force: true });
  },
  off(from, name) {
    if (this.mk[from]) { try { MapView.map.removeLayer(this.mk[from]); } catch (e) {} delete this.mk[from]; }
    this.stop(); UI.toast(`✅ ألغى ${name || 'المستغيث'} الاستغاثة`, 6000);
  },
  mark(id, lat, lon, n) {
    const m = MapView.map; if (!m) return;
    if (this.mk[id]) m.removeLayer(this.mk[id]);
    this.mk[id] = L.marker([lat, lon], { zIndexOffset: 2000, icon: L.divIcon({ className: '', html: `<div class="sos-mk"><b>🆘</b><span>${escapeHtml(n)}</span></div>`, iconSize: [20, 20], iconAnchor: [10, 10] }) })
      .on('click', () => this.cur && UI.openSheet('sheet-sosrx')).addTo(m);
  },
  alarm() {
    this.stop(); let n = 0;
    const ring = () => { if (n++ >= 6) return this.stop(); Radio.seq([[880, 220, 40], [660, 220, 40], [880, 220, 40], [660, 220]]); try { navigator.vibrate && navigator.vibrate([400, 150, 400]); } catch (e) {} };
    ring(); this._t = setInterval(ring, 1600);
  },
  stop() { clearInterval(this._t); this._t = null; },
  go() { const d = this.cur; if (!d) return; this.stop(); UI.closeSheet(); PlanUI.open('coord', true, `${d.lat}, ${d.lon}`); },
  map() { const d = this.cur; if (!d) return; this.stop(); UI.closeSheet(); setFollow(false); MapView.map.setView([d.lat, d.lon], 16); },
  copy() { const d = this.cur; if (d) copyText(`${d.lat.toFixed(6)}, ${d.lon.toFixed(6)}`).then(() => UI.toast('📋 نُسخت إحداثيات المستغيث')); },
  clear() {
    const d = this.cur; this.stop(); UI.closeSheet();
    if (d && this.mk[d.from]) { try { MapView.map.removeLayer(this.mk[d.from]); } catch (e) {} delete this.mk[d.from]; }
    this.cur = null; UI.toast('أُزيلت الاستغاثة من خريطتك');
  }
};

/* =========================================================================
 * 🔔 Notifications (iPhone home-screen app and phone browsers): when someone talks or
 * writes on your frequency while the app is closed or behind another app, a notification
 * comes through Ably's push service. Tapping it opens the app.
 * ========================================================================= */
const Push = {
  ch(t) { t = t || Radio.topic(); return t ? 'push:' + t : ''; },
  cur() { try { return localStorage.getItem('pushCh') || ''; } catch (e) { return ''; } },
  supported() { return 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window; },
  standalone() { return (window.matchMedia && matchMedia('(display-mode: standalone)').matches) || navigator.standalone === true; },
  loadSdk() {
    if (window.Ably && Ably.Realtime) return Promise.resolve();
    return new Promise((res, rej) => {
      const sc = document.createElement('script'); sc.src = 'https://cdn.ably.com/lib/ably.min-2.js';
      sc.onload = res; sc.onerror = () => rej(new Error('تعذّر تحميل مكتبة الإشعارات — تحقق من الإنترنت'));
      document.head.appendChild(sc);
    });
  },
  async enable() {
    const ch = this.ch();
    if (!ch) { UI.toast('اكتب التردد أولاً'); return; }
    if (!this.supported()) {
      UI.toast(/iP(hone|ad)/.test(navigator.userAgent) && !this.standalone() ? 'على الآيفون: افتح التطبيق من أيقونته على الشاشة الرئيسية (مشاركة ← إضافة إلى الشاشة الرئيسية) ثم فعّل الإشعارات' : 'هذا المتصفح لا يدعم الإشعارات', 6000);
      return;
    }
    let perm = Notification.permission;
    if (perm !== 'granted') perm = await Notification.requestPermission();
    if (perm !== 'granted') { UI.toast('لم يُسمح بالإشعارات — فعّلها من إعدادات الجوال لهذا التطبيق', 5000); return; }
    this.busy = true; this.sync();
    let c;
    try {
      await this.loadSdk();
      c = new Ably.Realtime({ key: Radio.akey(), clientId: Radio.me(), pushServiceWorkerUrl: 'sw.js', autoConnect: true });
      await c.push.activate();
      const old = this.cur();
      if (old && old !== ch) { try { await c.channels.get(old).push.unsubscribeDevice(); } catch (e) {} }
      await c.channels.get(ch).push.subscribeDevice();
      try { localStorage.setItem('pushCh', ch); } catch (e) {}
      UI.toast('🔔 فُعّلت الإشعارات على التردد ' + (S.settings.radioFreq || ''), 3500);
    } catch (e) {
      const m = (e && (e.code ? e.code + ' ' : '') + (e.message || e)) || '';
      UI.toast('⚠️ تعذّر تفعيل الإشعارات: ' + m, 8000);
    }
    try { if (c) c.close(); } catch (e) {}
    this.busy = false; this.sync();
  },
  async disable() {
    const old = this.cur(); if (!old) return;
    this.busy = true; this.sync();
    try {
      await this.loadSdk();
      const c = new Ably.Realtime({ key: Radio.akey(), clientId: Radio.me(), pushServiceWorkerUrl: 'sw.js' });
      try { await c.channels.get(old).push.unsubscribeDevice(); } catch (e) {}
      try { c.close(); } catch (e) {}
    } catch (e) {}
    try { localStorage.removeItem('pushCh'); } catch (e) {}
    this.busy = false; this.sync(); UI.toast('🔕 أُوقفت الإشعارات');
  },
  /** Tell the others on the frequency (at most once a minute for talking; every chat message). */
  send(title, body, kind) {
    if (!Radio.topic()) return;
    const now = Date.now();
    if (kind === 'talk') { if (now - (this._last || 0) < 60000) return; this._last = now; }
    Radio.pub('n', '', { push: { notification: { title, body }, data: { kind: kind || '' } } }, this.ch());
  },
  sync() {
    const b = $('#push-btn'); if (!b) return;
    b.hidden = !!window.AndroidApp;                         // the car app keeps running instead (notification of its own)
    const cur = this.cur(), ch = this.ch();
    b.disabled = !!this.busy;
    b.textContent = this.busy ? '⏳ جارٍ ضبط الإشعارات…' : cur && cur === ch ? '🔔 الإشعارات مفعّلة — اضغط لإيقافها' : cur ? '🔔 الإشعارات على تردد آخر — اضغط للتحويل لهذا التردد' : '🔔 إشعار عند وصول رسالة والتطبيق مغلق';
    b.dataset.on = cur && cur === ch ? '1' : '';
  }
};

/* =========================================================================
 * 💬 Chat on the frequency — text and voice notes for everyone on the same channel.
 * Kept on this device (last 150); the channel keeps messages ~12 h for those who
 * open the chat later. Voice notes play when you tap them (they don't play by themselves).
 * ========================================================================= */
/* =====================================================================
 * 👥 Group on a radio frequency («مجموعة التردد»)
 * ---------------------------------------------------------------------
 * Anyone on the channel can create the group and becomes its leader. ONE group per frequency.
 * The others get an invitation (accept / decline, or «قبول تلقائي»). Members share their
 * positions (shown on everyone's map) and the leader can send a destination; each member
 * accepts it (or it opens automatically). Everything rides on the radio channel (Radio.sig).
 * ===================================================================== */
document.addEventListener('visibilitychange', () => { if (!document.hidden) try { if (Group.joined) { Group._lastPos = 0; Group._lastInfo = 0; Group.timers(); Group.tick(); } } catch (e) {} });
const Group = {
  cur: null,                      // { gid, lid, ln, at, dest, seen } — the group known on this frequency
  joined: false, members: {}, hist: [], declined: {}, lastDest: 0, route: null, myRoute: null, _rT: 0, lay: null, _t: null, _lastInfo: 0, _lastPos: 0,
  COL: ['#e8590c', '#7b1fa2', '#00897b', '#c2185b', '#1565c0', '#827717', '#d84315', '#455a64'],
  me() { return Radio.me(); },
  on() { return !!(S.settings.radioOn && Radio.topic()); },
  fresh() { return !!(this.cur && (this.cur.lid === this.me() || Date.now() - this.cur.seen < 100000)); },
  isLeader() { return !!(this.cur && this.joined && this.cur.lid === this.me()); },
  col(id) { let h = 0; for (const c of String(id)) h = (h * 31 + c.charCodeAt(0)) >>> 0; return this.COL[h % this.COL.length]; },
  send(t, extra, to) {
    const o = Object.assign({ t, gid: this.cur ? this.cur.gid : undefined, at: Date.now() }, extra || {}); if (to) o.to = to;
    return Promise.resolve(Radio.sig(o)).then(ok => { this.sendOk = ok !== false; this.sendErr = ok === false ? (Radio.lastErr || 'تعذّر الإرسال') : ''; return ok; }).catch(() => { this.sendOk = false; this.sendErr = 'تعذّر الإرسال'; });
  },
  /* ---- creating / joining / leaving ---- */
  create() {
    if (!this.on()) { UI.toast('شغّل اللاسلكي واختر التردد أولاً'); return; }
    if (this.fresh()) { UI.toast('توجد مجموعة على هذا التردد («' + this.cur.ln + '») — لا تُنشأ مجموعة ثانية'); return; }
    this.cur = { gid: this.me() + '-' + Date.now().toString(36), lid: this.me(), ln: Radio.name(), at: Date.now(), dest: null, seen: Date.now() };
    this.joined = true; this.members = {}; this.lastDest = 0; this.hist = []; this.topic = Radio.topic();
    this.beat(); this.timers(); this.render();
    UI.toast('👑 أنشأت المجموعة — أنت الرئيس. المشتركون على التردد سيصلهم طلب انضمام', 5000);
    if (S.target && S.target.dest) { this.autoDest(S.target.dest); if (S.target.pts) this.autoRoute(S.target.pts, S.target.dest); }
  },
  join(auto) {
    if (!this.cur || this.joined) return;
    this.joined = true; this.members = {}; this.lastDest = 0; this.topic = Radio.topic(); delete this.declined[this.cur.gid];
    this.send('gjoin', { n: Radio.name() }); this.pos(true); this.timers(); this.render();
    UI.toast(auto ? '👥 انضممت تلقائياً إلى مجموعة «' + this.cur.ln + '»' : '👥 انضممت إلى المجموعة', 3500);
    if (this.cur.dest && this.cur.dest.id > this.lastDest) this.onDest(this.cur.dest);
  },
  decline() { if (this.cur) this.declined[this.cur.gid] = 1; this.ask(null); },
  leave() {
    if (!this.joined) return;
    if (this.isLeader()) { this.end(); return; }
    this.send('gleave', { n: Radio.name() }); if (this.cur) this.declined[this.cur.gid] = 1;
    this.joined = false; this.members = {}; this.stopTimers(); this.drawMembers(); this.render(); UI.toast('غادرت المجموعة');
  },
  end() {
    if (!this.isLeader()) return;
    this.send('gend', { n: Radio.name() }); this.cleanup(); UI.toast('أُنهيت المجموعة');
  },
  cleanup() {
    this.joined = false; this.cur = null; this.members = {}; this.hist = []; this.lastDest = 0; this.route = null; this.myRoute = null; this.stopTimers(); this.ask(null); this.drawMembers(); this.render();
  },
  dissolve(msg) { this.cleanup(); if (msg) UI.toast(msg, 5000); },
  /* ---- timers ---- */
  timers() { if (!this._t) this._t = setInterval(() => this.tick(), 4000); },
  stopTimers() { clearInterval(this._t); this._t = null; },
  tick() {
    const now = Date.now();
    if (!this.joined || !this.on()) { this.stopTimers(); return; }
    if (this.topic && this.topic !== Radio.topic()) { this.dissolve('تغيّر التردد — خرجت من المجموعة'); return; }
    if (this.isLeader()) { if (now - this._lastInfo > 25000) this.beat(); }
    this.pos(false);
    Object.keys(this.members).forEach(k => { if (now - this.members[k].t > 300000) delete this.members[k]; });
    this.drawMembers(); this.render();
  },
  beat() {
    if (!this.isLeader()) return; this._lastInfo = Date.now(); this.cur.seen = Date.now();
    this.send('ginfo', { lid: this.cur.lid, ln: this.cur.ln, cat: this.cur.at, dest: this.cur.dest });
  },
  /** my position to the group: every 10 s while moving, every 45 s standing */
  pos(force) {
    const p = S.pos, now = Date.now(); if (!p || !this.joined) return;
    const moving = (p.speed || 0) * 3.6 > 4;
    if (!force && now - this._lastPos < (moving ? 9000 : 44000)) return;
    this._lastPos = now;
    this.send('gpos', { n: Radio.name(), lat: +p.lat.toFixed(5), lon: +p.lon.toFixed(5), v: Math.round((p.speed || 0) * 3.6), hd: S.heading != null ? Math.round(S.heading) : null });
  },
  /* ---- receiving ---- */
  before(a, b) { return a.at < b.at || (a.at === b.at && a.lid < b.lid); },
  onHello(id) { if (this.isLeader()) this.send('ginfo', { lid: this.cur.lid, ln: this.cur.ln, cat: this.cur.at, dest: this.cur.dest }, id); },
  onMsg(d) {
    if (Math.abs(Date.now() - (d.at || 0)) > 150000) return;          // an old replay from the channel history
    const c = this.cur;
    if (d.t === 'ginfo') return this.onInfo(d);
    if (!c || d.gid !== c.gid) return;
    if (d.t === 'gjoin') { if (this.joined) { this.members[d.from] = Object.assign(this.members[d.from] || {}, { n: d.n, t: Date.now() }); if (this.isLeader()) { this.send('ginfo', { lid: c.lid, ln: c.ln, cat: c.at, dest: c.dest }, d.from); if (this.hist.length) this.send('ghist', { hist: this.hist }, d.from); if (this.myRoute) this.send('groute', { did: this.myRoute.did, pts: this.myRoute.pts }, d.from); } this.render(); } }
    else if (d.t === 'gpos') { if (this.joined) { this.members[d.from] = { n: d.n, lat: d.lat, lon: d.lon, v: d.v, hd: d.hd, t: Date.now() }; this.drawMembers(); this.render(); } }
    else if (d.t === 'ghist') { (d.hist || []).forEach(x => this.remember(x)); this.render(); }
    else if (d.t === 'gleave') { delete this.members[d.from]; this.drawMembers(); this.render(); }
    else if (d.t === 'gend') { if (d.from === c.lid) this.dissolve('أنهى «' + (d.n || c.ln) + '» المجموعة'); }
    else if (d.t === 'groute') { if (this.joined && d.from === c.lid && Array.isArray(d.pts) && d.pts.length > 1) { this.route = { did: d.did, pts: d.pts.slice(0, 160) }; this.drawMembers(); } }
    else if (d.t === 'gdest') { if (this.joined && d.from === c.lid && d.dest) { c.dest = d.dest; this.onDest(d.dest); } }
  },
  onInfo(d) {
    const info = { gid: d.gid, lid: d.from, ln: d.ln || d.n || '؟', at: d.cat || d.at, dest: d.dest || null, seen: Date.now() };
    const c = this.cur;
    if (c && c.gid !== info.gid) {                                    // another group claims this frequency: the older one stays
      if (this.before(info, c) || !this.fresh()) {
        const wasMine = this.joined;
        this.cleanup(); this.cur = info;
        if (wasMine) UI.toast('سبقتك مجموعة «' + info.ln + '» على هذا التردد', 5000);
        this.offer();
      }
      return;
    }
    const first = !c; this.cur = Object.assign(c || {}, info);
    if (first) this.offer(); else if (!this.joined && !this.declined[info.gid]) this.render();
    else if (this.joined && info.dest && info.dest.id > this.lastDest && !this.isLeader()) this.onDest(info.dest);
    this.render();
  },
  offer() {
    const c = this.cur; if (!c || this.joined || this.declined[c.gid] || c.lid === this.me()) { this.render(); return; }
    if (S.settings.groupAuto) { this.join(true); return; }
    this.ask('👥 مجموعة على التردد', 'أنشأ «' + c.ln + '» مجموعة. تريد الانضمام ومشاركة موقعك مع أعضائها؟', 'انضم', 'رفض', () => this.join(false), () => this.decline());
    try { Radio.sndIn(); navigator.vibrate && navigator.vibrate([120, 60, 120]); } catch (e) {}
    this.render();
  },
  /* ---- destination ---- */
  remember(dest) { if (!dest || this.hist.some(x => x.id === dest.id)) return; this.hist.push(dest); this.hist.sort((a, b) => a.id - b.id); if (this.hist.length > 12) this.hist.shift(); },
  sendDest(p) {
    if (!this.isLeader()) { UI.toast('الرئيس فقط يحدد وجهة المجموعة'); return; }
    const dest = { id: Date.now(), name: String(p.name || 'وجهة').slice(0, 60), lat: +(+p.lat).toFixed(6), lon: +(+p.lon).toFixed(6) };
    this.cur.dest = dest; this.lastDest = dest.id; this.remember(dest);
    this.send('gdest', { dest }); this.beat(); this.render();
    UI.toast('📍 أُرسلت الوجهة «' + dest.name + '» إلى المجموعة', 4000);
  },
  /** The leader starts guidance to a place (or changes it on the way): send it to the group, once per place. */
  autoDest(to) {
    if (!this.isLeader() || !to || to.lat == null || to.lon == null) return;
    const d = this.cur.dest;
    if (d && haversine(d.lat, d.lon, +to.lat, +to.lon) < 50) return;
    this.sendDest({ name: to.name || 'وجهة', lat: to.lat, lon: to.lon });
  },
  /** Few points are enough to draw the leader's road on a member's map (≈35 m tolerance, ≤100 points). */
  thin(pts) {
    const n = pts.length; if (n <= 2) return pts.slice();
    const keep = new Uint8Array(n); keep[0] = keep[n - 1] = 1; const st = [[0, n - 1]], T = 0.00032;
    while (st.length) {
      const [a, b] = st.pop(); let md = 0, mi = -1;
      const ax = pts[a][1], ay = pts[a][0], bx = pts[b][1], by = pts[b][0], dx = bx - ax, dy = by - ay, L = dx * dx + dy * dy;
      for (let i = a + 1; i < b; i++) {
        let t = L ? ((pts[i][1] - ax) * dx + (pts[i][0] - ay) * dy) / L : 0; t = Math.max(0, Math.min(1, t));
        const ex = ax + t * dx - pts[i][1], ey = ay + t * dy - pts[i][0], d = ex * ex + ey * ey;
        if (d > md) { md = d; mi = i; }
      }
      if (mi > 0 && md > T * T) { keep[mi] = 1; st.push([a, mi], [mi, b]); }
    }
    let out = pts.filter((_, i) => keep[i]);
    while (out.length > 100) out = out.filter((_, i) => i % 2 === 0 || i === out.length - 1);
    return out;
  },
  /** The leader's guided route → the group (once per change, at most every 12 s). */
  autoRoute(pts, to) {
    if (!this.isLeader() || !this.cur || !this.cur.dest || !pts || pts.length < 2) return;
    const d = this.cur.dest; if (to && haversine(d.lat, d.lon, +to.lat, +to.lon) > 80) return;
    this.myRoute = { did: d.id, pts: this.thin(pts).map(p => [+p[0].toFixed(5), +p[1].toFixed(5)]) };
    const now = Date.now(); if (now - this._rT < 12000) return; this._rT = now;
    this.send('groute', { did: this.myRoute.did, pts: this.myRoute.pts });
  },
  onDest(dest) {
    if (!dest || dest.id <= this.lastDest || this.isLeader()) return;
    this.lastDest = dest.id; this.remember(dest); if (this.route && this.route.did !== dest.id) { this.route = null; this.drawMembers(); }
    if (S.settings.groupAuto) { UI.toast('📍 وجهة المجموعة: ' + dest.name, 3500); this.go(dest); return; }
    this.ask('📍 وجهة المجموعة', 'حدد الرئيس «' + (this.cur ? this.cur.ln : '') + '» الوجهة: ' + dest.name, '🚗 توجّه', 'لاحقاً', () => this.go(dest), null);
    try { Radio.sndIn(); } catch (e) {}
  },
  go(dest) { Chat.go({ lat: dest.lat, lon: dest.lon, name: dest.name }); },
  /* ---- the question card ---- */
  ask(title, sub, yes, no, onYes, onNo) {
    let el = $('#grp-ask');
    if (!title) { if (el) el.hidden = true; this._yes = this._no = null; return; }
    if (!el) {
      el = document.createElement('div'); el.id = 'grp-ask'; el.className = 'grp-ask'; el.setAttribute('role', 'alertdialog');
      el.innerHTML = '<b></b><p></p><div><button type="button" class="btn btn-primary" data-act="grp-yes"></button><button type="button" class="btn" data-act="grp-no"></button></div>';
      (document.getElementById('stage') || document.body).appendChild(el);
    }
    el.querySelector('b').textContent = title; el.querySelector('p').textContent = sub;
    el.querySelectorAll('button')[0].textContent = yes; el.querySelectorAll('button')[1].textContent = no;
    this._yes = onYes; this._no = onNo; el.hidden = false;
  },
  yes() { const f = this._yes; this.ask(null); if (f) f(); },
  no() { const f = this._no; this.ask(null); if (f) f(); },
  /* ---- map + panel ---- */
  drawMembers() {
    const m = MapView.map; if (!m) return;
    this.lay = this.lay || L.layerGroup().addTo(m); this.lay.clearLayers();
    if (!this.joined || !this.cur) return;
    if (this.route && !this.isLeader() && this.cur.dest && this.route.did === this.cur.dest.id) {      // the leader's road, dashed in the leader's colour
      const lc = this.col(this.cur.lid);
      L.polyline(this.route.pts, { color: '#fff', weight: 8, opacity: .8, interactive: false }).addTo(this.lay);
      L.polyline(this.route.pts, { color: lc, weight: 5, opacity: .95, dashArray: '10 9', interactive: false }).addTo(this.lay);
    }
    const now = Date.now();
    Object.keys(this.members).forEach(id => {
      const p = this.members[id]; if (p.lat == null || id === this.me()) return;
      const stale = now - p.t > 60000, lead = id === this.cur.lid, c = this.col(id);
      const html = `<div class="gm${stale ? ' stale' : ''}" style="--c:${c}"><i>${lead ? '👑' : escapeHtml((p.n || '؟').trim().charAt(0))}</i><span>${escapeHtml(p.n || '؟')}${p.v ? ' · ' + p.v : ''}</span></div>`;
      L.marker([p.lat, p.lon], { icon: L.divIcon({ className: 'grp-mk', html, iconSize: [0, 0] }), zIndexOffset: 700 })
        .on('click', () => Place.openNamed({ lat: p.lat, lon: p.lon, name: (lead ? '👑 ' : '👥 ') + (p.n || ''), icon: '👥', label: 'آخر تحديث ' + Share.ago(p.t) })).addTo(this.lay);
    });
  },
  render() {
    document.body.classList.toggle('grp-lead', this.isLeader());
    const box = $('#grp-box'); if (!box) return;
    const on = this.on(), c = this.cur;
    let h = '';
    if (!on) h = '<p class="hint">شغّل اللاسلكي واختر التردد لاستخدام المجموعة.</p>';
    else if (!c || !this.fresh()) h = '<button type="button" class="btn btn-primary btn-block" data-act="grp-create">👑 إنشاء مجموعة (أكون الرئيس)</button><p class="hint">مجموعة واحدة فقط لكل تردد. المشتركون على التردد يصلهم طلب انضمام.</p>';
    else {
      const lead = c.lid === this.me();
      h = `<div class="grp-st"><b>👥 ${escapeHtml(c.ln)}</b> <small>${lead ? '(أنت الرئيس)' : this.joined ? '(عضو)' : '(لم تنضم)'}</small></div>`;
      if (!lead && this.joined && Date.now() - c.seen > 90000) h += `<p class="hint">⏸ لا تصل إشارة من الرئيس منذ ${Share.ago(c.seen)} — تبقى في المجموعة وتعود تلقائياً عند عودته.</p>`;
      if (c.dest) h += `<div class="grp-dest">📍 الوجهة: <b>${escapeHtml(c.dest.name)}</b>${!lead && this.joined ? ' <button type="button" class="btn btn-small" data-act="grp-godest">توجّه</button>' : ''}</div>`;
      const prev = this.joined ? this.hist.filter(x => !(c.dest && x.id === c.dest.id)).slice(-5).reverse() : [];
      if (prev.length) h += '<div class="grp-prev"><small>الوجهات السابقة للمجموعة</small>' + prev.map(x => `<div class="rf-link"><b>${escapeHtml(x.name)}</b><span>${Share.ago(x.id)} <button type="button" class="btn btn-small" data-act="grp-gohist" data-id="${x.id}">توجّه</button></span></div>`).join('') + '</div>';
      if (this.joined) {
        const now = Date.now(), rows = Object.keys(this.members).filter(k => k !== this.me()).map(k => {
          const p = this.members[k], d = p.lat != null && S.pos ? fmtDist(haversine(S.pos.lat, S.pos.lon, p.lat, p.lon)) : '';
          return `<div class="rf-link"><b style="color:${this.col(k)}">${k === c.lid ? '👑 ' : ''}${escapeHtml(p.n || '؟')}</b><span>${now - p.t > 60000 ? '⏸ ' + Share.ago(p.t) : (p.v ? p.v + ' كم/س · ' : '') + d}</span></div>`;
        });
        h += rows.length ? rows.join('') : '<p class="hint">بانتظار انضمام الآخرين…</p>';
        if (lead) h += `<button type="button" class="btn btn-block" data-act="grp-senddest"${S.target && S.target.dest ? '' : ' disabled'}>📍 إرسال وجهة توجيهي الحالية للمجموعة</button><p class="hint">أو اضغط أي مكان على الخريطة ← «👥 وجهة للمجموعة».</p><button type="button" class="btn btn-block" data-act="grp-end">إنهاء المجموعة</button>`;
        else h += '<button type="button" class="btn btn-block" data-act="grp-leave">مغادرة المجموعة</button>';
      } else h += '<button type="button" class="btn btn-primary btn-block" data-act="grp-join">انضم إلى المجموعة</button>';
    }
    if (this.joined && this.sendOk === false) h += `<p class="hint" style="color:#d93025">⚠️ تعذّر إرسال آخر رسالة للمجموعة: ${escapeHtml(this.sendErr || '')}</p>`;
    h += `<label class="switch-row"><span>قبول الدعوة والوجهة تلقائياً</span><input type="checkbox" id="grp-auto"${S.settings.groupAuto ? ' checked' : ''}></label>`;
    if (box._h !== h) { box._h = h; box.innerHTML = h; const t = $('#grp-auto'); if (t) t.addEventListener('change', e => { S.settings.groupAuto = e.target.checked; saveSettings(); if (e.target.checked && this.cur && !this.joined && !this.declined[this.cur.gid] && this.cur.lid !== this.me()) this.join(true); }); }
  }
};

const Chat = {
  key() { return 'chat:' + Radio.topic(); },
  list() { try { return JSON.parse(localStorage.getItem(this.key()) || '[]'); } catch (e) { return []; } },
  save(l) { try { localStorage.setItem(this.key(), JSON.stringify(l.slice(-150))); } catch (e) {} },
  unread: 0,
  add(m, fresh) {
    if (!Radio.topic()) return;
    const l = this.list(); if (m.id && l.some(x => x.id === m.id)) return;
    const loc = m.loc && isFinite(m.loc.lat) && isFinite(m.loc.lon) ? { lat: +m.loc.lat, lon: +m.loc.lon, name: String(m.loc.name || '').slice(0, 80) } : null;
    l.push({ id: m.id || Math.random().toString(36).slice(2), from: m.from, n: m.n || '؟', txt: m.txt || '', voice: m.voice || '', d: m.d || 0, at: m.at || Date.now(), me: !!m.me, loc });
    if (loc && !m.me && fresh) setTimeout(() => this.offer(Object.assign({ n: m.n || '؟' }, loc)), 50);
    const sl = !loc && !m.me && fresh && m.txt ? (m.txt.match(/https?:\/\/(?:maps\.app\.goo\.gl|goo\.gl\/maps|g\.co\/kgs)\/\S+/) || [])[0] : '';
    if (sl) setTimeout(() => this.offer({ n: m.n || '؟', name: 'رابط جوجل ماب', url: sl, lat: NaN, lon: NaN }), 50);
    l.sort((a, b) => a.at - b.at); this.save(l);
    const open = UI.current && UI.current() === 'sheet-chat' || ($('#sheet-chat') && $('#sheet-chat').classList.contains('open'));
    if (!m.me && fresh && !open) { this.unread++; Radio.seq([[1100, 60, 40], [1500, 80]]); UI.toast('💬 ' + (m.n || '؟') + ': ' + (m.txt || '🎤 رسالة صوتية'), 4000); }
    this.badge(); if (open) this.render();
  },
  badge() { $$('.chat-badge').forEach(b => { b.textContent = this.unread || ''; b.hidden = !this.unread; }); },
  open() {
    if (!Radio.topic() || !S.settings.radioOn) { UI.toast('شغّل اللاسلكي واكتب التردد أولاً — المحادثة على نفس التردد'); Radio.open(); return; }
    UI.closeSheet(); UI.openSheet('sheet-chat'); Radio.unlock();
    this.unread = 0; this.badge(); this.render();
    $('#chat-freq').textContent = S.settings.radioFreq || '';
    if (!this._fetched || this._fetched !== Radio.topic()) { this._fetched = Radio.topic(); Radio.pull('12h'); }
  },
  render() {
    const box = $('#chat-list'); if (!box) return;
    const l = this.list();
    box.innerHTML = l.length ? l.map(m => {
      const t = new Date(m.at).toLocaleTimeString('ar-SA-u-nu-latn', { hour: '2-digit', minute: '2-digit' });
      let body = m.voice ? `<button type="button" class="chat-play" data-act="chat-play" data-u="${escapeHtml(m.voice)}">▶ رسالة صوتية${m.d ? ' · ' + m.d + ' ث' : ''}</button>` : escapeHtml(m.txt).replace(/\n/g, '<br>');
      // a location (sent with 📍, or coordinates / a Google Maps link typed in the text) → buttons to go there
      const at = m.loc || (m.txt ? parsePair(m.txt) : null);
      const link = !at && m.txt ? (m.txt.match(/https?:\/\/(?:maps\.app\.goo\.gl|goo\.gl\/maps|g\.co\/kgs)\/\S+/) || [])[0] : '';
      if (at) body = (m.loc ? `<div class="chat-loc">📍 <b>${escapeHtml(m.loc.name || 'موقع')}</b><small class="ltr">${at.lat.toFixed(5)}, ${at.lon.toFixed(5)}</small></div>` : body) +
        `<div class="chat-locb"><button type="button" data-act="chat-go" data-lat="${at.lat}" data-lon="${at.lon}" data-n="${escapeHtml((m.loc && m.loc.name) || '')}">🚗 توجّه</button><button type="button" data-act="chat-show" data-lat="${at.lat}" data-lon="${at.lon}">🗺️ عرض</button></div>`;
      else if (link) body += `<div class="chat-locb"><button type="button" data-act="chat-go" data-url="${escapeHtml(link)}">🚗 توجّه</button><button type="button" data-act="chat-show" data-url="${escapeHtml(link)}">🗺️ عرض</button></div>`;
      return `<div class="chat-m${m.me ? ' me' : ''}">${m.me ? '' : `<b>${escapeHtml(m.n)}</b>`}<div>${body}</div><small>${t}</small></div>`;
    }).join('') : '<p class="hint" style="text-align:center">لا رسائل بعد. اكتب رسالة أو اضغط 🎤 مطولاً لرسالة صوتية.</p>';
    box.scrollTop = box.scrollHeight;
  },
  /** Send a place (your position, or the place card you have open) to everyone on the frequency. */
  async sendLoc(loc) {
    if (!Radio.topic() || !S.settings.radioOn) { UI.toast('شغّل اللاسلكي واكتب التردد أولاً'); return; }
    if (!loc) { if (!S.pos) { UI.toast('لا يوجد موقع بعد — انتظر إشارة GPS'); return; } loc = { lat: S.pos.lat, lon: S.pos.lon, name: 'موقع ' + Radio.name() }; }
    const msg = { t: 'chat', n: Radio.name(), txt: '', loc: { lat: +(+loc.lat).toFixed(6), lon: +(+loc.lon).toFixed(6), name: (loc.name || '').slice(0, 80) } };
    this.add(Object.assign({ me: true, at: Date.now() }, msg));
    const ok = await Radio.sig(msg);
    UI.toast(ok ? '📍 أُرسل الموقع لمن على التردد ' + (S.settings.radioFreq || '') : '⚠️ لم يُرسل الموقع — تحقق من الإنترنت', 2500);
    if (ok) Push.send('📍 ' + msg.n, 'أرسل موقعاً: ' + (msg.loc.name || ''), 'chat');
  },
  /** A place arrived: offer to go there at once (the car too). */
  /** A place arrived: a bar at the top of the app — «توجّه» or «إلغاء» (stays until you choose). */
  offer(o, quiet) {
    this.pending = o; this.mark(o);
    const b = $('#loc-banner'); if (!b) return;
    $('#lb-who').textContent = '📍 ' + o.n + ' أرسل موقعاً';
    $('#lb-name').textContent = (o.name || 'موقع') + (S.pos && isFinite(o.lat) ? ' · ' + fmtDist(haversine(S.pos.lat, S.pos.lon, o.lat, o.lon)) : '');
    b.hidden = false;
    if (!quiet) Radio.seq([[1100, 80, 40], [1500, 120]]);
  },
  dismiss() { const b = $('#loc-banner'); if (b) b.hidden = true; this.pending = null; },
  /** «📍» next to «إلى أين؟»: a received place you haven't gone to yet (kept 12 h). */
  mark(o) {
    try { if (o === null) localStorage.removeItem('dk-lastloc'); else if (o) localStorage.setItem('dk-lastloc', JSON.stringify(Object.assign({ at: Date.now() }, o))); } catch (e) {}
    let l = null; try { l = JSON.parse(localStorage.getItem('dk-lastloc') || 'null'); } catch (e) {}
    if (l && Date.now() - (l.at || 0) > 12 * 3600e3) { l = null; try { localStorage.removeItem('dk-lastloc'); } catch (e) {} }
    const b = $('#loc-mark'); if (!b) return l;
    b.hidden = !l;
    if (l) b.title = '📍 ' + (l.n || '') + ': ' + (l.name || 'موقع');
    return l;
  },
  reoffer() { const l = this.mark(); if (l) this.offer(l, true); },
  async target(el) {                                        // button → coordinates (a short link is read first)
    if (el.dataset.lat) return { lat: +el.dataset.lat, lon: +el.dataset.lon, name: el.dataset.n || '' };
    if (el.dataset.url) {
      UI.toast('⏳ قراءة رابط جوجل ماب…', 3000);
      const p = await Share.resolveShort(el.dataset.url);
      if (!p) { UI.toast('⚠️ تعذّر قراءة الرابط المختصر — من جوجل ماب اضغط على الدبوس وانسخ الإحداثيات وأرسلها', 6000); return null; }
      const l = this.list(), m = l.find(x => x.txt && x.txt.includes(el.dataset.url));
      if (m) { m.loc = { lat: p.lat, lon: p.lon, name: p.name || 'موقع من جوجل ماب' }; this.save(l); this.render(); }
      return p;
    }
    return null;
  },
  go(p) { if (!p) return; UI.closeSheet(); PlanUI.open('coord', true, `${(+p.lat).toFixed(6)}, ${(+p.lon).toFixed(6)}`); },
  show(p) { if (!p) return; UI.closeSheet(); MapView.map.setView([p.lat, p.lon], Math.max(MapView.map.getZoom(), 15)); Place.openPin(+p.lat, +p.lon); },
  async send() {
    const inp = $('#chat-in'); const txt = (inp.value || '').trim(); if (!txt) return;
    inp.value = '';
    const msg = { t: 'chat', n: Radio.name(), txt: txt.slice(0, 1000) };
    let pp = parsePair(txt);
    const short = !pp && (txt.match(/https?:\/\/(?:maps\.app\.goo\.gl|goo\.gl\/maps|g\.co\/kgs)\/\S+/) || [])[0];
    if (short) { UI.toast('⏳ قراءة رابط جوجل ماب…', 2500); pp = await Share.resolveShort(short); if (!pp) UI.toast('⚠️ لم يُقرأ الرابط هنا — سيحاول كل جهاز قراءته عند الضغط على «توجّه»', 4000); }
    if (pp) msg.loc = { lat: +pp.lat.toFixed(6), lon: +pp.lon.toFixed(6), name: pp.name || txt.replace(/https?:\/\/\S+/g, '').replace(/-?\d+\.\d+\s*[,،]\s*-?\d+\.\d+/, '').trim().slice(0, 60) || 'موقع من جوجل ماب' };
    Push.send('💬 ' + msg.n, msg.txt.slice(0, 140), 'chat');
    this.add(Object.assign({ me: true, at: Date.now() }, msg));
    const ok = await Radio.sig(msg);
    if (!ok) UI.toast('⚠️ لم تُرسل الرسالة — تحقق من الإنترنت', 3000);
  },
  /* voice note: hold 🎤, release to send */
  async recDown() {
    if (this.rec) return; this.pressed = true;
    const ok = await Radio.getMic(); if (!ok) { UI.toast('تعذّر فتح الميكروفون'); return; }
    if (!this.pressed) { if (!Radio.talking) Radio.releaseMic(); return; }
    Radio.stream.getAudioTracks().forEach(t => { t.enabled = true; });
    try {
      const AC = window.AudioContext || window.webkitAudioContext; const ac = Radio.ac || (Radio.ac = new AC()); if (ac.state === 'suspended') ac.resume();
      const src = ac.createMediaStreamSource(Radio.stream), pr = ac.createScriptProcessor(4096, 1, 1), bufs = [];
      pr.onaudioprocess = e => bufs.push(new Float32Array(e.inputBuffer.getChannelData(0)));
      Radio.voice(ac, src).connect(pr); pr.connect(ac.destination);
      this.rec = { src, pr, bufs, rate: ac.sampleRate, t0: Date.now() };
      document.body.classList.add('chat-rec'); Radio.sndTalk();
      this._max = setTimeout(() => this.recUp(), 120000);
    } catch (e) { UI.toast('تعذّر التسجيل'); if (!Radio.talking) Radio.releaseMic(); }
  },
  async recUp() {
    this.pressed = false; clearTimeout(this._max);
    const r = this.rec; this.rec = null; document.body.classList.remove('chat-rec');
    if (!r) return;
    try { r.src.disconnect(); r.pr.disconnect(); } catch (e) {}
    if (!Radio.talking) Radio.releaseMic();
    const sec = Math.round((Date.now() - r.t0) / 100) / 10;
    if (sec < 0.6) { UI.toast('اضغط مطولاً على 🎤 وتكلّم'); return; }
    const blob = new Blob([Radio.wav(r.bufs, r.rate, 12000)]);
    const local = URL.createObjectURL(blob);
    this.add({ me: true, n: Radio.name(), voice: local, d: sec, at: Date.now() });
    // send in parts of ≤4 s (each message holds at most 64 KB)
    const per = Math.floor(r.rate * 4), all = []; let cur = [], cn = 0;
    r.bufs.forEach(b => { cur.push(b); cn += b.length; if (cn >= per) { all.push(cur); cur = []; cn = 0; } });
    if (cur.length) all.push(cur);
    const id = Math.random().toString(36).slice(2, 10);
    let ok = true, why = '';
    for (let i = 0; i < all.length; i++) {
      const m = { n: Radio.name(), dev: Radio.me(), d: sec, id, i, of: all.length };
      let res;
      for (let t = 0; t < 3; t++) { res = await Radio.pub('vn', JSON.stringify({ m, r: 10000, a: Radio.muEnc(all[i], r.rate, 10000) })); if (res.ok) break; await new Promise(z => setTimeout(z, 1200)); }
      if (!res.ok) { ok = false; why = res.status ? 'HTTP ' + res.status : (res.err || ''); break; }
    }
    UI.toast(ok ? '🎤 أُرسلت' : '⚠️ لم تُرسل الرسالة الصوتية (' + why + ')', 2500);
    if (ok) Push.send('🎤 ' + Radio.name(), 'رسالة صوتية ' + sec + ' ث على التردد ' + (S.settings.radioFreq || ''), 'chat');
  },
  play(u, btn) {
    if (!Radio.stream) Radio.route('playback');            // iPhone: loudspeaker
    const a = this.au || (this.au = new Audio());
    if (this.btn && this.btn !== btn) this.btn.classList.remove('on');
    if (!a.paused && this.btn === btn) { a.pause(); btn.classList.remove('on'); return; }
    this.btn = btn; btn.classList.add('on');
    a.onended = a.onerror = () => btn.classList.remove('on');
    a.src = u; const pr = a.play(); if (pr && pr.catch) pr.catch(() => { btn.classList.remove('on'); UI.toast('تعذّر تشغيلها — الرسائل الصوتية تبقى حتى إغلاق التطبيق'); });
  }
};

/* Quick buttons on the map (chosen in «حفظ وأدوات» → «أزرار على الخريطة»). */
const Quick = {
  DEF: {
    sos:    { ic: '🆘', t: 'استغاثة', act: () => SOS.open() },
    radio:  { ic: '📻', t: 'اللاسلكي', act: () => Radio.open(), on: () => !!S.settings.radioOn },
    spring: { ic: '🌱', t: 'كشف الربيع', act: () => Overlays.toggle('spring'), on: () => Overlays.on('spring') },
    water:  { ic: '💧', t: 'كشف المياه', act: () => Overlays.toggle('water'), on: () => Overlays.on('water') },
    rain:   { ic: '🌧️', t: 'الأمطار', act: () => Overlays.toggle('rain'), on: () => Overlays.on('rain') },
    shade:  { ic: '⛰️', t: 'تظليل التضاريس', act: () => Overlays.toggle('shade'), on: () => Overlays.on('shade') },
    contour:{ ic: '〰️', t: 'الخطوط الكنتورية', act: () => Overlays.toggle('contour'), on: () => Overlays.on('contour') },
    fc:     { ic: '🌦️', t: 'الطقس', act: () => { UI.closeSheet(); UI.openSheet('sheet-wx'); Overlays.forecast('#wx-box'); } }
  },
  list() { return Array.isArray(S.settings.quick) ? S.settings.quick : []; },
  render() {
    const box = $('#quick-col'); if (!box) return;
    box.innerHTML = this.list().filter(k => this.DEF[k]).map(k => {
      const d = this.DEF[k], on = d.on && d.on();
      const t = k === 'fc' && Overlays.nowTemp != null ? `<i class="qk-t ltr">${Math.round(Overlays.nowTemp)}°</i>` : '';
      return `<button type="button" class="fab qk${on ? ' on' : ''}${k === 'sos' ? ' qk-sos' : ''}" data-act="quick-run" data-k="${k}" aria-label="${d.t}" title="${d.t}">${d.ic}${t}</button>`;
    }).join('');
    $$('#quick-pick button').forEach(b => b.classList.toggle('on', b.dataset.k === 'mic' ? S.settings.radioFab !== false : this.list().includes(b.dataset.k)));
  },
  pick(k) {
    if (k === 'mic') {                                   // the push-to-talk button on the left
      S.settings.radioFab = S.settings.radioFab === false; saveSettings(); Radio.syncUI(); syncSettingsForm(); this.render();
      UI.toast(S.settings.radioFab ? '🎙️ زر الميكروفون يظهر على الخريطة (عند تشغيل اللاسلكي)' : 'أُخفي زر الميكروفون', 3000);
      return;
    }
    const l = this.list().slice(), i = l.indexOf(k);
    if (i >= 0) l.splice(i, 1); else l.push(k);
    S.settings.quick = l; saveSettings(); this.render();
    UI.toast(i >= 0 ? `أُخفي زر «${this.DEF[k].t}»` : `ظهر زر «${this.DEF[k].t}» على الخريطة`, 2500);
  },
  run(k) { const d = this.DEF[k]; if (d) { d.act(); setTimeout(() => this.render(), 300); } }
};

/* =========================================================================
 * 🏜️ Desert landmarks («معالم البر»): wells, springs, ghadeers, wadis, mountains, hills,
 * dunes, sand seas, raudhas, qa'an, passes, caves, oases… from GeoNames + OpenStreetMap
 * (vector/landmarks.json, kept on the device). In search, and on the map from zoom 11.
 * ========================================================================= */
const Landmarks = {
  data: null, loading: null,
  async load() {
    if (this.data) return this.data;
    if (this.loading) return this.loading;
    this.loading = (async () => {
      let text = null;
      try { const r = await Vector.get('__landmarks'); if (r && r.blob && Date.now() - (r.t || 0) < 30 * 864e5) text = await r.blob.text(); } catch (e) {}
      if (!text) {
        try {
          const resp = await fetch('./vector/landmarks.json', { cache: 'no-store' });
          if (resp.ok) { const blob = await resp.blob(); text = await blob.text(); Vector.put({ name: '__landmarks', blob, t: Date.now() }).catch(() => {}); }
        } catch (e) {}
      }
      if (!text) { try { const r = await Vector.get('__landmarks'); if (r && r.blob) text = await r.blob.text(); } catch (e) {} }
      if (!text) { this.loading = null; return null; }
      const j = JSON.parse(text);
      j.key = j.kinds.map(k => k.split(':')[1]);
      // the Arabic name says best what a place is («فيضة …» is a depression, «بير …» a well)
      const ki = k => j.key.indexOf(k), PRE = [[/^(فيضة|فيضه|فيضت|قاع|قيعان)\s/, 'depression'], [/^(روضة|روضه|رياض)\s/, 'raudha'], [/^(بير|بئر|آبار|ابار|قليب)\s/, 'well'],
        [/^(شعيب|شعبة|وادي|تلعة|تلعه)\s/, 'wadi'], [/^(جبل|جبال|قارة|قاره|ضلع|هضبة)\s/, 'mountain'], [/^(نفود|عرق|طعس)\s/, 'erg'], [/^(غدير|خبرا|خبراء|خبرة)\s/, 'pool'], [/^(ثنية|ثنيه|نقب|عقبة)\s/, 'pass'], [/^(غار|دحل)\s/, 'cave']];
      for (const r of j.d) { const p = PRE.find(x => x[0].test(r[0])); if (p && ki(p[1]) >= 0) r[4] = ki(p[1]); }
      // spatial grid (0.1°) for the map layer
      j.grid = new Map();
      j.d.forEach((r, i) => { const g = Math.floor(r[2] * 10) * 4000 + Math.floor(r[3] * 10); let a = j.grid.get(g); if (!a) j.grid.set(g, a = []); a.push(i); });
      this.data = j;
      return j;
    })();
    return this.loading;
  },
  on() { return S.settings.landmarks !== false; },
  async draw() {
    const m = MapView.map; if (!m) return;
    this.lay = this.lay || L.layerGroup().addTo(m);
    if (!this.on() || m.getZoom() < 11 || S.view !== 'map') { this.lay.clearLayers(); this._k = ''; return; }
    const j = await this.load(); if (!j) return;
    const b = m.getBounds().pad(0.15), z = m.getZoom();
    const k = [Math.round(b.getSouth() * 200), Math.round(b.getWest() * 200), Math.round(b.getNorth() * 200), Math.round(b.getEast() * 200), Math.round(z)].join(',');
    if (k === this._k) return; this._k = k;
    this.lay.clearLayers();
    const max = z >= 14 ? 220 : z >= 12.5 ? 140 : 80, out = [];
    for (let la = Math.floor(b.getSouth() * 10); la <= Math.floor(b.getNorth() * 10); la++)
      for (let lo = Math.floor(b.getWest() * 10); lo <= Math.floor(b.getEast() * 10); lo++) {
        const a = j.grid.get(la * 4000 + lo); if (!a) continue;
        for (const i of a) { const r = j.d[i]; if (b.contains([r[2], r[3]])) out.push(r); }
      }
    // villages/localities only when close in; the rest (wells, wadis, mountains…) first
    const pri = r => ({ village: 3, locality: 2 })[j.key[r[4]]] || 0;
    out.sort((x, y) => pri(x) - pri(y));
    for (const r of out.slice(0, max)) {
      const kk = j.key[r[4]], ic = (KIND_AR[kk] || ['', '📍'])[1];
      if (pri(r) === 3 && z < 13) continue;
      L.marker([r[2], r[3]], { interactive: true, keyboard: false, zIndexOffset: -500,
        icon: L.divIcon({ className: 'lm-mk', html: `<i>${ic}</i><span>${escapeHtml(r[0])}</span>`, iconSize: [16, 16], iconAnchor: [8, 8] }) })
        .on('click', () => Place.openNamed({ lat: r[2], lon: r[3], name: r[0], icon: ic, label: (KIND_AR[kk] || ['معلم'])[0] + (r[1] ? ' · ' + r[1] : '') }))
        .addTo(this.lay);
    }
  }
};

/* Keep the two left button columns apart on short screens (car head units): if they would
 * touch, both are scaled down just enough (never below 60 %). */
const FabFit = {
  run() {
    const a = document.querySelector('.fab-right'), b = document.querySelector('.fab-br');
    if (!a || !b) return;
    a.style.transform = b.style.transform = '';
    const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
    if (!ra.height || !rb.height) return;
    const gap = rb.top - ra.bottom;
    if (gap < 10) {
      const k = Math.max(0.6, Math.min(1, (rb.bottom - ra.top - 10) / (ra.height + rb.height)));
      a.style.transform = b.style.transform = `scale(${k.toFixed(3)})`;
    }
    this.mic(a, b);
  },
  /** The radio mic sits in the gap between the two button columns, whatever the screen
   *  height (a phone browser's bars, a short car screen) — never on top of a button. */
  mic(a, b) {
    const m = document.querySelector('.ptt-fab'); if (!m) return;
    if (typeof Radio !== 'undefined' && (Radio.pressed || Radio.talking)) { clearTimeout(this.t); this.t = setTimeout(() => this.run(), 1500); return; }   // never move under the finger
    if (getComputedStyle(m).display === 'none' || !m.offsetParent) return;
    const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
    if (!ra.height || !rb.height) return;
    const z = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--uiz')) || 1;
    const uiz = document.documentElement.classList.contains('uiz') ? z : 1;          // big screens: buttons are zoomed
    // landscape / car layouts put the mic beside the bottom buttons (CSS) — leave those alone
    const cssTop = m.style.top ? null : getComputedStyle(m).top;
    if ((document.body.classList.contains('guiding') && innerWidth >= 640 && innerWidth > innerHeight) || (innerWidth >= 900 && innerWidth > innerHeight)) {
      m.style.top = m.style.marginTop = m.style.transform = ''; return;
    }
    const h = (m.offsetHeight || 62) * uiz, free = rb.top - ra.bottom, base = m.offsetParent.getBoundingClientRect().top;
    const k = free >= h + 20 ? 1 : Math.max(0.62, (free - 14) / h);
    const top = Math.round(((ra.bottom + rb.top) / 2 - h / 2 - base) / uiz) + 'px';
    if (m.style.top !== top) m.style.top = top;                                     // set only when it really changes: no jumping
    m.style.marginTop = '0';
    const tr = k < 1 ? `scale(${k.toFixed(3)})` : '';
    if (m.style.transform !== tr) m.style.transform = tr;
    void cssTop;
  },
  init() {
    const go = () => { clearTimeout(this.t); this.t = setTimeout(() => this.run(), 120); };
    addEventListener('resize', go); addEventListener('orientationchange', go);
    setTimeout(go, 300); setTimeout(go, 1500); setTimeout(go, 4000);
    this.go = go;
  }
};

const Night = {
  mode() { return S.settings.night || 'auto'; },   // default: automatic, sunset → sunrise
  /** Sun elevation (degrees) — NOAA approximation, good to ~1°. */
  sunAlt(lat, lon, d) {
    const rad = Math.PI / 180, day = d / 864e5 + 2440587.5 - 2451545;
    const g = (357.529 + 0.98560028 * day) * rad, q = 280.459 + 0.98564736 * day;
    const L = (q + 1.915 * Math.sin(g) + 0.02 * Math.sin(2 * g)) * rad, e = (23.439 - 3.6e-7 * day) * rad;
    const dec = Math.asin(Math.sin(e) * Math.sin(L));
    const ra = Math.atan2(Math.cos(e) * Math.sin(L), Math.cos(L)) / rad / 15;
    const gmst = (18.697374558 + 24.06570982441908 * day) % 24;
    const ha = ((gmst + lon / 15 - ra) * 15) * rad;
    return Math.asin(Math.sin(lat * rad) * Math.sin(dec) + Math.cos(lat * rad) * Math.cos(dec) * Math.cos(ha)) / rad;
  },
  dark() {
    const m = this.mode();
    if (m === 'on') return true;
    if (m !== 'auto') return false;
    const p = S.pos || { lat: 24.7, lon: 46.7 };
    return this.sunAlt(p.lat, p.lon, Date.now()) < -2;
  },
  cur: null,
  apply(force) {
    const d = this.dark();
    if (d === this.cur && !force) return;
    this.cur = d;
    document.documentElement.classList.toggle('night', d);
    const tc = document.querySelector('meta[name=theme-color]'); if (tc) tc.content = d ? '#1b1f24' : '#ffffff';
    // the vector map has its own dark style: rebuild it if it is shown
    try { if (S.settings.layer === 'vec' && MapView.map && MapView.vec) MapView.setVectorLayer(true); } catch (e) {}
    const sel = document.getElementById('set-night'); if (sel) sel.value = this.mode();
  },
  init() {
    this.apply(true);
    setInterval(() => this.apply(), 60000);
    const sel = document.getElementById('set-night');
    if (sel) { sel.value = this.mode(); sel.addEventListener('change', () => { S.settings.night = sel.value; saveSettings(); this.apply(true); }); }
  }
};

/* UI size for big screens (car head units, tablets): zooms the controls only — the map keeps its own scale */
const UIScale = {
  key: 'dk-uiscale',
  get() { try { return +localStorage.getItem(this.key) || 0; } catch (e) { return 0; } },
  z: 1,
  /** APK: scale the whole page through the viewport (robust on old WebViews, where CSS
   *  "zoom" breaks scrolling and touch); browsers: zoom the controls with CSS. */
  viaViewport() { return !!(window.AndroidApp && AndroidApp.renderMode && AndroidApp.renderMode() === 'vp' && AndroidApp.webSize); },
  baseSize() {
    if (this.viaViewport()) { const d = RenderFix.dims(); if (d) { const r = devicePixelRatio || 1; return { w: d.w / r, h: d.h / r }; } }
    return { w: innerWidth, h: innerHeight };
  },
  auto() {
    const b = this.baseSize();
    const L = Math.max(b.w, b.h);
    // the on-screen keyboard makes the view shorter: keep the size from before it opened
    // (otherwise the whole interface shrank whenever the keyboard came up)
    this._mx = this._mx || {}; const k = Math.round(L / 10);
    const Sh = this._mx[k] = Math.max(this._mx[k] || 0, Math.min(b.w, b.h));
    if (L < 1300) return 1;
    const z = Math.min(L / 1150, Sh / 560, 2);      // short landscape screens: keep the button columns from colliding
    return Math.max(1, Math.round(z * 20) / 20);
  },
  apply() {
    const pick = this.get();
    const z = pick > 0 ? pick : this.auto();
    this.z = z;
    if (this.viaViewport()) {
      document.documentElement.classList.remove('uiz');
      RenderFix.applyVp();
      return;
    }
    document.documentElement.style.setProperty('--uiz', String(z));
    document.documentElement.classList.toggle('uiz', z !== 1);
    try { MapView.map && MapView.map.invalidateSize(); } catch (e) {}
  },
  init() {
    const go = () => this.apply();
    addEventListener('resize', () => { clearTimeout(this.t); this.t = setTimeout(go, 250); });
    addEventListener('DOMContentLoaded', () => {
      go();
      const sel = document.getElementById('set-uiscale'); if (!sel) return;
      sel.value = String(this.get());
      sel.addEventListener('change', () => { try { localStorage.setItem(this.key, sel.value); } catch (e) {} go(); });
    });
  }
};
UIScale.init();

/* APK: with no internet, use the map bundled inside the app instead of empty satellite tiles */
const ApkOffline = {
  async check() {
    if (!window.AndroidApp || navigator.onLine !== false) return;
    try {
      const m = await Vector.meta();
      if (m && m.apk && S.settings.layer !== 'vec' && typeof MapView !== 'undefined' && MapView.map) { MapView.setLayer('vec', true); UI.toast('بدون إنترنت — تم التحويل للخريطة المضمّنة'); }
    } catch (e) {}
  }
};
addEventListener('offline', () => ApkOffline.check());
addEventListener('load', () => setTimeout(() => ApkOffline.check(), 2500));


/* APK on car head units: detect a WebView laid out with width/height swapped
 * (portrait panel + hardware rotation) and try other render modes automatically. */
const RenderFix = {
  dims() {
    try { const [w, h] = AndroidApp.webSize().split('x').map(Number); return w > 0 && h > 0 ? { w, h } : null; } catch (e) { return null; }
  },
  swapped() {
    const d = this.dims(); if (!d) return false;
    const r = devicePixelRatio || 1;
    return Math.abs(innerWidth * r - d.h) < 40 && Math.abs(d.w - d.h) > 100;   // page width == view height
  },
  /** Layout width = real view width (from Android) ÷ UI scale. */
  targetWidth() {
    const d = this.dims(); if (!d) return 0;
    return Math.round(d.w / (devicePixelRatio || 1) / (UIScale.z || 1));
  },
  applyVp() {
    const w = this.targetWidth(); const meta = document.querySelector('meta[name=viewport]');
    if (!w || !meta) return;
    const c = `width=${w}, user-scalable=no, viewport-fit=cover`;
    if (meta.content === c && Math.abs(innerWidth - w) <= 20) return;
    meta.content = c;
    // old WebViews keep stale layers after a viewport change: force a full relayout
    if (document.body) { document.body.style.display = 'none'; void document.body.offsetHeight; document.body.style.display = ''; }
    setTimeout(() => { try { MapView.map && MapView.map.invalidateSize({ animate: false }); } catch (e) {} }, 50);
  },
  run() {
    if (!window.AndroidApp || !AndroidApp.renderMode) return;
    const m = AndroidApp.renderMode();
    if (m.endsWith('vp')) {
      const apply = () => this.applyVp();
      apply(); setTimeout(apply, 600); setTimeout(apply, 2000);
      addEventListener('orientationchange', () => setTimeout(apply, 400));
      if (!this._rz) { this._rz = 1; let t; addEventListener('resize', () => { clearTimeout(t); t = setTimeout(() => { const w = this.targetWidth(); if (w && Math.abs(innerWidth - w) > 20) apply(); }, 300); }); }
    }
    // Self-healing on any screen: if the web engine lays the page out with width/height
    // swapped (seen on car head units), switch to the settings that fix it — once each.
    setTimeout(() => {
      if (!this.swapped()) return;
      const o = AndroidApp.orient ? AndroidApp.orient() : '3';
      if (m !== 'vp') { AndroidApp.setRenderMode('vp'); return; }
      if (o !== '3' && AndroidApp.setOrient) { AndroidApp.setOrient('3'); return; }
    }, 3000);
  },
  /** Full-size measuring grid: shows which page coordinates are actually visible on the car screen. */
  grid() {
    let g = document.getElementById('dk-grid');
    if (g) { g.remove(); return; }
    g = document.createElement('div'); g.id = 'dk-grid'; g.dir = 'ltr';
    g.style.cssText = 'position:fixed;left:0;top:0;width:2000px;height:2000px;z-index:99999;pointer-events:none;' +
      'background-image:linear-gradient(rgba(255,0,0,.55) 2px,transparent 2px),linear-gradient(90deg,rgba(0,0,255,.55) 2px,transparent 2px);background-size:100px 100px;';
    let h = '';
    for (let x = 0; x < 2000; x += 100) for (let y = 0; y < 2000; y += 200)
      h += `<span style="position:absolute;left:${x + 3}px;top:${y + 3}px;font:bold 16px monospace;color:#000;background:#ff0">${x},${y}</span>`;
    h += `<div style="position:absolute;left:10px;top:40px;font:bold 22px monospace;background:#0f0;color:#000;padding:4px;pointer-events:auto" onclick="RenderFix.grid()">page ${innerWidth}x${innerHeight} vv ${window.visualViewport ? Math.round(visualViewport.width) + 'x' + Math.round(visualViewport.height) + ' s' + visualViewport.scale.toFixed(2) : '-'} · ${window.AndroidApp && AndroidApp.diag ? AndroidApp.diag() : ''} [X]</div>`;
    g.innerHTML = h; document.body.appendChild(g);
  },
  init() {
    addEventListener('load', () => this.run());
    addEventListener('DOMContentLoaded', () => {
      const box = document.getElementById('rm-box');
      if (box && window.AndroidApp && AndroidApp.setRenderMode) {
        box.hidden = !/debug/.test(location.hash);   // test bar only on request (index.html#debug)
        const cur = AndroidApp.renderMode();
        box.querySelectorAll('[data-rm]').forEach(b => {
          if (b.dataset.rm === cur) b.classList.add('btn-primary');
          b.addEventListener('click', () => AndroidApp.setRenderMode(b.dataset.rm));
        });
        const co = AndroidApp.orient ? AndroidApp.orient() : '0';
        box.querySelectorAll('[data-or]').forEach(b => {
          if (b.dataset.or === co) b.classList.add('btn-primary');
          b.addEventListener('click', () => AndroidApp.setOrient && AndroidApp.setOrient(b.dataset.or));
        });
        const gb = document.getElementById('btn-grid');
        if (gb) gb.addEventListener('click', () => RenderFix.grid());
        const dg = () => { const d = document.getElementById('rm-diag'); if (d) d.textContent = `page ${innerWidth}x${innerHeight} · ` + (AndroidApp.diag ? AndroidApp.diag() : ''); };
        dg(); setTimeout(dg, 1500);
      }
      const btn = document.getElementById('btn-render'); if (!btn) return;
      if (!window.AndroidApp || !AndroidApp.chooseMode) { btn.hidden = true; return; }
      btn.addEventListener('click', () => AndroidApp.chooseMode());
    });
  }
};
RenderFix.init();


/* Diagnostics: collect runtime errors (shown by the map self-test in settings). */
const Diag = {
  errs: [],
  add(m) { this.errs.push(String(m).slice(0, 160)); if (this.errs.length > 8) this.errs.shift(); },
  async mapTest() {
    const out = [], o = document.getElementById('maptest-out');
    const show = () => { if (o) o.textContent = out.join('\n'); };
    try {
      out.push('UA ' + (navigator.userAgent.match(/Chrome\/[\d.]+/) || ['?'])[0] + ' · online=' + navigator.onLine + ' · layer=' + S.settings.layer + ' · view=' + S.view);
      const m = await Vector.meta(); out.push('meta ' + JSON.stringify(m)); show();
      const r = await fetch('./vector/range?o=0&n=127'); const b = new Uint8Array(await r.arrayBuffer());
      out.push('range ' + r.status + ' len=' + b.length + ' magic=' + String.fromCharCode.apply(null, b.slice(0, 7))); show();
      const lay = await Vector.makeLayer(); out.push('layer ' + (lay ? 'ok' : 'null')); show();
      if (lay && lay.views) {
        const v = lay.views.get ? lay.views.get('') : null;
        const src = v && v.tileCache && v.tileCache.source;
        out.push('view ' + (v ? 'ok' : '-') + ' src ' + (src ? 'ok' : '-'));
      }
      const pm = new pmtiles.PMTiles({ getKey: () => 't', async getBytes(off, len) { const rr = await fetch(`./vector/range?o=${off}&n=${len}`); return { data: await rr.arrayBuffer() }; } });
      const h = await pm.getHeader(); out.push('header z' + h.minZoom + '-' + h.maxZoom + ' tc=' + h.tileCompression + ' ic=' + h.internalCompression); show();
      const t = await pm.getZxy(10, 644, 438); out.push('tile 10/644/438 ' + (t ? t.data.byteLength + ' bytes' : 'none'));
    } catch (e) { out.push('ERR ' + (e && (e.stack || e.message) || e)); }
    out.push('errors: ' + (Diag.errs.join(' | ') || 'none'));
    show();
  }
};
addEventListener('error', e => Diag.add((e.message || 'err') + ' @' + (e.filename || '').split('/').pop() + ':' + e.lineno));
addEventListener('unhandledrejection', e => Diag.add('promise: ' + (e.reason && (e.reason.message || e.reason))));
(function () { const ce = console.error; console.error = function () { try { Diag.add('console: ' + Array.prototype.map.call(arguments, String).join(' ')); } catch (e) {} return ce.apply(console, arguments); }; })();
addEventListener('DOMContentLoaded', () => { const b = document.getElementById('btn-maptest'); if (b) b.addEventListener('click', () => Diag.mapTest()); });

/* Android / Chrome install (WebAPK) */
const Install = {
  evt: null,
  standalone() { return !!window.AndroidApp || matchMedia('(display-mode: standalone)').matches || navigator.standalone === true; },
  refresh() {
    const box = document.getElementById('install-box'); if (!box) return;
    const btn = document.getElementById('btn-install'), hint = document.getElementById('install-hint');
    if (this.standalone()) { btn.style.display = 'none'; hint.textContent = '✅ التطبيق مثبّت ويعمل كتطبيق مستقل.'; return; }
    if (/iPhone|iPad|iPod/.test(navigator.userAgent)) { btn.style.display = 'none'; hint.textContent = 'على آيفون: زر المشاركة ⬆ ثم «إضافة إلى الشاشة الرئيسية».'; return; }
    btn.style.display = '';
  },
  async prompt() {
    if (this.evt) {
      this.evt.prompt();
      const r = await this.evt.userChoice.catch(() => null);
      this.evt = null;
      if (r && r.outcome === 'accepted') { try { UI.toast('✅ جارٍ التثبيت'); } catch (e) {} }
    } else {
      alertMsg('من قائمة ⋮ في Chrome اختر «تثبيت التطبيق» أو «إضافة إلى الشاشة الرئيسية».');
    }
    this.refresh();
  }
};
function alertMsg(m) { try { UI.toast(m); } catch (e) { const h = document.getElementById('install-hint'); if (h) h.textContent = m; } }
addEventListener('beforeinstallprompt', e => { e.preventDefault(); Install.evt = e; Install.refresh(); });
addEventListener('appinstalled', () => { Install.evt = null; Install.refresh(); });
addEventListener('DOMContentLoaded', () => Install.refresh());
const TILE_CACHE = 'desertnav-tiles-v1';          // must match sw.js
const MAX_DOWNLOAD_MB = 500;                      // safety cap per area (estimated size)
const DEFAULT_CENTER = { lat: 24.7136, lon: 46.6753 }; // Riyadh (before the first GPS fix)
const TRANSPARENT_PX = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

/* Base map layers. Add/replace providers here (respect their usage terms). */
const LAYERS = {
  sat: {
    name: 'قمر صناعي', short: 'قمر',
    url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
    subs: '', maxNative: 18, kbPerTile: 22,
    attr: 'Imagery © Esri, Maxar, Earthstar Geographics'
  },
  topo: {
    name: 'تضاريس', short: 'تضاريس',
    url: 'https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png',
    subs: 'abc', maxNative: 17, kbPerTile: 30,
    attr: '© OpenStreetMap contributors, SRTM | © OpenTopoMap (CC-BY-SA)'
  },
  osm: {
    name: 'شوارع', short: 'شوارع',
    url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
    subs: '', maxNative: 19, kbPerTile: 18,
    attr: '© OpenStreetMap contributors'
  }
};
LAYERS.elev = {
  name: 'ارتفاعات (كنتور)', short: 'ارتفاعات',
  url: 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png',
  subs: '', maxNative: 14, kbPerTile: 30,
  attr: 'Elevation © Mapzen / AWS Terrain Tiles (SRTM)'
};
const LAYER_ORDER = ['sat', 'topo', 'osm'];

/* All-Saudi terrain background (downloaded once from the «حفظ المنطقة» sheet). */
/** Every country: «ISO|name|w,s,e,n» (mainland extent, approximate). «g:» starts a group. */
const COUNTRY_DATA = `
g:الخليج واليمن
SA|السعودية|34.4,16.0,55.8,32.6
AE|الإمارات|51.5,22.6,56.4,26.1
KW|الكويت|46.5,28.5,48.5,30.1
QA|قطر|50.7,24.4,51.7,26.2
OM|عُمان|51.8,16.6,59.9,26.4
BH|البحرين|50.3,25.5,50.9,26.4
YE|اليمن|42.5,12.1,54.5,19.0
g:دول عربية أخرى
IQ|العراق|38.8,29.0,48.6,37.4
JO|الأردن|34.9,29.2,39.3,33.4
SY|سوريا|35.7,32.3,42.4,37.3
LB|لبنان|35.1,33.0,36.6,34.7
PS|فلسطين|34.2,31.2,35.6,32.6
EG|مصر|24.7,22.0,36.9,31.7
LY|ليبيا|9.4,19.5,25.2,33.2
TN|تونس|7.5,30.2,11.6,37.4
DZ|الجزائر|-8.7,19.0,12.0,37.1
MA|المغرب|-13.2,27.6,-1.0,35.9
MR|موريتانيا|-17.1,14.7,-4.8,27.3
SD|السودان|21.8,8.7,38.6,22.2
SS|جنوب السودان|24.1,3.5,35.9,12.2
SO|الصومال|40.9,-1.7,51.4,12.0
DJ|جيبوتي|41.8,10.9,43.4,12.7
KM|جزر القمر|43.2,-12.4,44.5,-11.4
g:آسيا
IR|إيران|44.0,25.1,63.3,39.8
TR|تركيا|26.0,36.0,44.8,42.1
IL|إسرائيل|34.3,29.5,35.9,33.3
CY|قبرص|32.3,34.6,34.6,35.7
AF|أفغانستان|60.5,29.4,74.9,38.5
PK|باكستان|60.9,23.7,77.8,37.1
IN|الهند|68.1,6.7,97.4,35.5
BD|بنغلاديش|88.0,20.7,92.7,26.6
LK|سريلانكا|79.6,5.9,81.9,9.8
NP|نيبال|80.0,26.3,88.2,30.4
BT|بوتان|88.7,26.7,92.1,28.3
MV|المالديف|72.6,-0.7,73.8,7.1
CN|الصين|73.5,18.2,135.1,53.6
MN|منغوليا|87.7,41.6,119.9,52.2
JP|اليابان|129.4,31.0,145.8,45.6
KR|كوريا الجنوبية|125.0,33.1,129.6,38.6
KP|كوريا الشمالية|124.2,37.7,130.7,43.0
TW|تايوان|120.0,21.9,122.0,25.3
VN|فيتنام|102.1,8.4,109.5,23.4
LA|لاوس|100.1,13.9,107.7,22.5
KH|كمبوديا|102.3,10.4,107.6,14.7
TH|تايلاند|97.3,5.6,105.6,20.5
MM|ميانمار|92.2,9.8,101.2,28.5
MY|ماليزيا|99.6,0.8,119.3,7.4
SG|سنغافورة|103.6,1.2,104.1,1.5
ID|إندونيسيا|95.0,-11.0,141.0,6.1
PH|الفلبين|116.9,4.6,126.6,21.1
BN|بروناي|114.1,4.0,115.4,5.1
TL|تيمور الشرقية|124.0,-9.5,127.3,-8.1
KZ|كازاخستان|46.5,40.6,87.3,55.4
UZ|أوزبكستان|56.0,37.2,73.2,45.6
TM|تركمانستان|52.4,35.1,66.7,42.8
TJ|طاجيكستان|67.4,36.7,75.2,41.1
KG|قرغيزستان|69.3,39.2,80.3,43.3
AM|أرمينيا|43.4,38.8,46.6,41.3
AZ|أذربيجان|44.8,38.4,50.4,41.9
GE|جورجيا|40.0,41.0,46.7,43.6
g:أوروبا
RU|روسيا|27.0,41.2,180.0,77.7
UA|أوكرانيا|22.1,44.4,40.2,52.4
BY|بيلاروس|23.2,51.3,32.8,56.2
PL|بولندا|14.1,49.0,24.2,54.9
DE|ألمانيا|5.9,47.3,15.0,55.1
FR|فرنسا|-5.2,41.3,9.6,51.1
ES|إسبانيا|-9.4,36.0,3.4,43.8
PT|البرتغال|-9.6,36.9,-6.2,42.2
IT|إيطاليا|6.6,36.6,18.5,47.1
GB|بريطانيا|-8.2,49.9,1.8,60.9
IE|أيرلندا|-10.5,51.4,-6.0,55.4
NL|هولندا|3.3,50.7,7.3,53.6
BE|بلجيكا|2.5,49.5,6.4,51.5
LU|لوكسمبورغ|5.7,49.4,6.5,50.2
CH|سويسرا|5.9,45.8,10.5,47.8
AT|النمسا|9.5,46.4,17.2,49.0
CZ|التشيك|12.1,48.5,18.9,51.1
SK|سلوفاكيا|16.8,47.7,22.6,49.6
HU|المجر|16.1,45.7,22.9,48.6
RO|رومانيا|20.2,43.6,29.7,48.3
BG|بلغاريا|22.4,41.2,28.6,44.2
GR|اليونان|19.4,34.8,28.2,41.7
AL|ألبانيا|19.3,39.6,21.1,42.7
MK|مقدونيا الشمالية|20.5,40.9,23.0,42.4
RS|صربيا|18.8,42.2,23.0,46.2
ME|الجبل الأسود|18.4,41.8,20.4,43.6
BA|البوسنة والهرسك|15.7,42.6,19.6,45.3
HR|كرواتيا|13.5,42.4,19.4,46.6
SI|سلوفينيا|13.4,45.4,16.6,46.9
MD|مولدوفا|26.6,45.5,30.2,48.5
LT|ليتوانيا|20.9,53.9,26.8,56.5
LV|لاتفيا|21.0,55.7,28.2,58.1
EE|إستونيا|21.8,57.5,28.2,59.7
FI|فنلندا|20.5,59.8,31.6,70.1
SE|السويد|11.0,55.3,24.2,69.1
NO|النرويج|4.6,57.9,31.2,71.2
DK|الدنمارك|8.0,54.5,15.2,57.8
IS|آيسلندا|-24.5,63.3,-13.5,66.6
MT|مالطا|14.2,35.8,14.6,36.1
g:أفريقيا
NG|نيجيريا|2.7,4.3,14.7,13.9
ET|إثيوبيا|33.0,3.4,48.0,14.9
ER|إريتريا|36.4,12.4,43.1,18.0
KE|كينيا|33.9,-4.7,41.9,5.0
TZ|تنزانيا|29.3,-11.7,40.4,-1.0
UG|أوغندا|29.6,-1.5,35.0,4.2
RW|رواندا|28.9,-2.9,30.9,-1.0
BI|بوروندي|29.0,-4.5,30.9,-2.3
CD|الكونغو الديمقراطية|12.2,-13.5,31.3,5.4
CG|الكونغو|11.2,-5.0,18.6,3.7
GA|الغابون|8.7,-3.9,14.5,2.3
CM|الكاميرون|8.5,1.7,16.2,13.1
TD|تشاد|13.5,7.4,24.0,23.5
NE|النيجر|0.2,11.7,16.0,23.5
ML|مالي|-12.2,10.1,4.3,25.0
BF|بوركينا فاسو|-5.5,9.4,2.4,15.1
SN|السنغال|-17.5,12.3,-11.4,16.7
GM|غامبيا|-16.8,13.1,-13.8,13.8
GN|غينيا|-15.1,7.2,-7.6,12.7
GW|غينيا بيساو|-16.7,10.9,-13.6,12.7
SL|سيراليون|-13.3,6.9,-10.3,10.0
LR|ليبيريا|-11.5,4.3,-7.4,8.6
CI|ساحل العاج|-8.6,4.4,-2.5,10.7
GH|غانا|-3.3,4.7,1.2,11.2
TG|توغو|-0.1,6.1,1.8,11.1
BJ|بنين|0.8,6.2,3.9,12.4
CF|أفريقيا الوسطى|14.4,2.2,27.5,11.0
GQ|غينيا الاستوائية|5.6,-1.5,11.4,3.8
AO|أنغولا|11.7,-18.0,24.1,-4.4
ZM|زامبيا|22.0,-18.1,33.7,-8.2
ZW|زيمبابوي|25.2,-22.4,33.1,-15.6
MW|مالاوي|32.7,-17.1,35.9,-9.4
MZ|موزمبيق|30.2,-26.9,40.9,-10.5
MG|مدغشقر|43.2,-25.6,50.5,-11.9
NA|ناميبيا|11.7,-29.0,25.3,-17.0
BW|بوتسوانا|20.0,-27.0,29.4,-17.8
ZA|جنوب أفريقيا|16.4,-34.9,32.9,-22.1
LS|ليسوتو|27.0,-30.7,29.5,-28.6
SZ|إسواتيني|30.8,-27.4,32.1,-25.7
MU|موريشيوس|57.3,-20.6,57.8,-19.9
CV|الرأس الأخضر|-25.4,14.8,-22.7,17.2
g:الأمريكتان
US|الولايات المتحدة|-125.0,24.4,-66.9,49.4
CA|كندا|-141.0,41.7,-52.6,83.1
MX|المكسيك|-118.4,14.5,-86.7,32.7
GT|غواتيمالا|-92.3,13.7,-88.2,17.8
BZ|بليز|-89.2,15.9,-87.8,18.5
SV|السلفادور|-90.1,13.1,-87.7,14.5
HN|هندوراس|-89.4,13.0,-83.1,16.5
NI|نيكاراغوا|-87.7,10.7,-82.6,15.0
CR|كوستاريكا|-85.9,8.0,-82.5,11.2
PA|بنما|-83.1,7.2,-77.2,9.7
CU|كوبا|-85.0,19.8,-74.1,23.3
JM|جامايكا|-78.4,17.7,-76.2,18.5
HT|هايتي|-74.5,18.0,-71.6,20.1
DO|الدومينيكان|-72.0,17.5,-68.3,19.9
BS|الباهاما|-79.3,20.9,-72.7,27.3
TT|ترينيداد وتوباغو|-61.9,10.0,-60.5,11.4
CO|كولومبيا|-79.0,-4.2,-66.9,12.5
VE|فنزويلا|-73.4,0.6,-59.8,12.2
GY|غيانا|-61.4,1.2,-56.5,8.6
SR|سورينام|-58.1,1.8,-53.9,6.0
EC|الإكوادور|-81.1,-5.0,-75.2,1.5
PE|بيرو|-81.3,-18.4,-68.7,0.0
BR|البرازيل|-74.0,-33.8,-34.8,5.3
BO|بوليفيا|-69.6,-22.9,-57.5,-9.7
PY|باراغواي|-62.6,-27.6,-54.3,-19.3
UY|أوروغواي|-58.4,-35.0,-53.1,-30.1
AR|الأرجنتين|-73.6,-55.1,-53.6,-21.8
CL|تشيلي|-75.6,-55.9,-66.9,-17.5
g:أوقيانوسيا
AU|أستراليا|113.2,-43.7,153.6,-10.7
NZ|نيوزيلندا|166.4,-47.3,178.6,-34.4
PG|بابوا غينيا الجديدة|140.8,-11.7,155.9,-1.3
FJ|فيجي|177.0,-19.2,180.0,-16.0
SB|جزر سليمان|155.5,-11.9,162.4,-6.6
VU|فانواتو|166.5,-20.3,170.2,-13.0
`;
const COUNTRIES = (() => { const out = []; let grp = ''; COUNTRY_DATA.split('\n').forEach(l => { l = l.trim(); if (!l) return; if (l.startsWith('g:')) { grp = l.slice(2); return; } const [iso, name, bb] = l.split('|'), [w, s, e, n] = bb.split(',').map(Number); out.push({ iso, name, grp, w, s, e, n }); }); return out; })();
const KSA_BOUNDS = { n: 32.6, s: 16.0, w: 34.4, e: 55.8 };
const BG_LAYER = 'topo', BG_MAX_ZOOM = 9;
const BG_SAT_MAX_ZOOM = 11;   // whole-Kingdom satellite pack (≈350 MB) — upscaled when zoomed in further

/* Waypoint categories: key → Arabic label, emoji icon, Garmin GPX <sym>. */
const CATS = {
  // البر والطبيعة
  camp:     { label: 'مخيم',          icon: '⛺', sym: 'Campground' },
  rest:     { label: 'استراحة',       icon: '🏕️', sym: 'Picnic Area' },
  well:     { label: 'بئر / ماء',      icon: '💧', sym: 'Drinking Water' },
  sand:     { label: 'غراز / رمل',     icon: '🏜️', sym: 'Danger Area' },
  dune:     { label: 'كثبان',         icon: '🐪', sym: 'Summit' },
  mountain: { label: 'جبل',           icon: '⛰️', sym: 'Summit' },
  valley:   { label: 'وادي / شعيب',    icon: '🏞️', sym: 'Scenic Area' },
  rawdah:   { label: 'روضة',          icon: '🌿', sym: 'Park' },
  tree:     { label: 'شجرة',          icon: '🌳', sym: 'Forest' },
  cave:     { label: 'كهف / دحل',      icon: '🕳️', sym: 'Mine' },
  view:     { label: 'مطل / منظر',     icon: '🌄', sym: 'Scenic Area' },
  beach:    { label: 'شاطئ',          icon: '🏖️', sym: 'Swimming Area' },
  hunt:     { label: 'صيد / مقناص',    icon: '🦅', sym: 'Hunting Area' },
  stars:    { label: 'رصد نجوم',       icon: '🌌', sym: 'Scenic Area' },
  // طرق ومركبات
  meet:     { label: 'نقطة التقاء',    icon: '🚩', sym: 'Flag, Blue' },
  car:      { label: 'سيارة',         icon: '🚙', sym: 'Car' },
  parking:  { label: 'موقف',          icon: '🅿️', sym: 'Parking Area' },
  fuel:     { label: 'محطة وقود',      icon: '⛽', sym: 'Gas Station' },
  repair:   { label: 'ورشة / بنشر',    icon: '🔧', sym: 'Car Repair' },
  gate:     { label: 'بوابة / مدخل',   icon: '🚧', sym: 'Crossing' },
  checkpoint: { label: 'نقطة تفتيش',   icon: '🛂', sym: 'Police Station' },
  danger:   { label: 'خطر',           icon: '⚠️', sym: 'Skull and Crossbones' },
  // مبانٍ وخدمات
  home:     { label: 'منزل / بيت',     icon: '🏠', sym: 'Residence' },
  farm:     { label: 'مزرعة',         icon: '🌴', sym: 'Farm' },
  mosque:   { label: 'مسجد',          icon: '🕌', sym: 'Church' },
  museum:   { label: 'متحف',          icon: '🏛️', sym: 'Museum' },
  heritage: { label: 'موقع أثري / تراثي', icon: '🏺', sym: 'Ruins' },
  restaurant: { label: 'مطعم',        icon: '🍽️', sym: 'Restaurant' },
  cafe:     { label: 'مقهى',          icon: '☕', sym: 'Restaurant' },
  shop:     { label: 'بقالة / سوق',    icon: '🛒', sym: 'Shopping Center' },
  hotel:    { label: 'فندق / سكن',     icon: '🏨', sym: 'Lodging' },
  hospital: { label: 'مستشفى',        icon: '🏥', sym: 'Medical Facility' },
  pharmacy: { label: 'صيدلية',        icon: '💊', sym: 'Pharmacy' },
  school:   { label: 'مدرسة / جامعة',  icon: '🏫', sym: 'School' },
  work:     { label: 'عمل / مكتب',     icon: '🏢', sym: 'Building' },
  bank:     { label: 'بنك / صرّاف',    icon: '🏦', sym: 'Bank' },
  police:   { label: 'شرطة / دفاع مدني', icon: '🚓', sym: 'Police Station' },
  airport:  { label: 'مطار',          icon: '✈️', sym: 'Airport' },
  park:     { label: 'حديقة',         icon: '🎡', sym: 'Park' },
  sport:    { label: 'رياضة / ملعب',   icon: '🏟️', sym: 'Stadium' },
  village:  { label: 'قرية / هجرة',    icon: '🏘️', sym: 'City (Small)' },
  family:   { label: 'أهل / أقارب',    icon: '👪', sym: 'Residence' },
  fav:      { label: 'مفضّل',          icon: '⭐', sym: 'Flag, Green' },
  other:    { label: 'عامة',          icon: '📍', sym: 'Waypoint' }
};

/* Road routing (paved part). OSRM public server — fine for personal use;
 * for heavy use host your own OSRM or switch to another provider here. */
const ROUTER_URL = 'https://router.project-osrm.org/route/v1/driving/';
const OFFROAD_KMH = 25;   // assumed average speed off-road, for time estimates

/* Line styles — the same meaning on the map and on the radar. */
const LINE = {
  road:    { color: '#4a63f7', weight: 11, dash: null },       // planned paved road (wide, like Google)
  offroad: { color: '#f59e0b', weight: 9, dash: [14, 10] },    // unpaved — saved track
  direct:  { color: '#f59e0b', weight: 6, dash: [2, 12] },     // unpaved — straight line
  rec:     { color: '#ef4444', weight: 6, dash: null },        // NEW recording
  saved:   { color: '#22d3ee', weight: 4, dash: null },        // previously recorded
  imported:{ color: '#a78bfa', weight: 4, dash: null }         // imported GPX
};

/** Track colours (shown only for the SELECTED track; the others are drawn off-white). */
const TRK_COLORS = ['#ef4444', '#f59e0b', '#22c55e', '#06b6d4', '#3b82f6', '#a855f7', '#ec4899', '#84cc16'];
/** The colour mixed with white (0 = the colour, 1 = white): the «off-white» of an unselected track keeps a hint of its own colour. */
function tintWhite(hex, k) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || '').trim()); if (!m) return '#ece9df';
  const n = parseInt(m[1], 16), c = [n >> 16 & 255, n >> 8 & 255, n & 255].map(v => Math.round(v + (255 - v) * k));
  return '#' + c.map(v => v.toString(16).padStart(2, '0')).join('');
}
function trkColor(t) {
  if (t.color) return t.color;
  let h = 0; for (const ch of String(t.id)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return TRK_COLORS[h % TRK_COLORS.length];
}
function swatchesHtml(cur) {
  return TRK_COLORS.map(c => `<button type="button" class="sw${c === cur ? ' sel' : ''}" data-act="trk-color" data-c="${c}" style="background:${c}" aria-label="لون"></button>`).join('');
}
/** Photo → small JPEG data URL (≤ 1000 px) so it stays light in storage. */
function photoToDataUrl(file, max = 1000) {
  return new Promise((res, rej) => {
    const img = new Image(), url = URL.createObjectURL(file);
    img.onload = () => {
      const k = Math.min(1, max / Math.max(img.width, img.height));
      const c = document.createElement('canvas');
      c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(url);
      res(c.toDataURL('image/jpeg', 0.72));
    };
    img.onerror = () => { URL.revokeObjectURL(url); rej(new Error('img')); };
    img.src = url;
  });
}

/* Region grouping for the waypoint list (order shown to the user). */
const REGION_ORDER = ['المنطقة الشرقية', 'منطقة الرياض'];
const REGION_REF = 'نقاط مرجعية (ليست مواقع تخييم)';
const REGION_MINE = 'نقاطي';
const VERIFY_OK = '[موثّق]', VERIFY_NO = '[غير موثّق]';

/** Sort key for a region name: known regions first, references and own points last. */
function regionRank(r) {
  const i = REGION_ORDER.indexOf(r);
  if (i >= 0) return i;
  if (r === REGION_REF) return 98;
  if (r === REGION_MINE) return 99;
  return 50;
}

/** Small badge: موثّق / غير موثّق (nothing for the user's own points). */
function verifyBadge(w) {
  if (w.verified === true) return '<span class="tag ok">موثّق ✓</span>';
  if (w.verified === false) return '<span class="tag warn">غير موثّق</span>';
  return '';
}

/* User-adjustable settings (persisted in IndexedDB "kv" store). */
const DEFAULT_SETTINGS = {
  minDist: 10,       // m   — record a point after moving at least this far
  interval: 30,      // s   — or after this long, if moved a little (≥3 m)
  maxAcc: 35,        // m   — ignore fixes worse than this (jitter filter)
  wakeLock: true,    // keep screen on
  autoRadar: false,  // switch to radar automatically when tiles are missing (off: the vector map is used)
  headingUp: false,  // radar rotates with heading
  layer: 'vec',      // the graphic map: saved on the device it never goes blank (street photos are empty wherever nothing was saved)
  uiLang: 'ar',      // app language: 'ar' | 'en'
  voiceOn: true,     // spoken guidance
  voiceLang: 'ar',   // voice language: 'ar' | 'en' (independent of the app language)
  autoReroute: true, // recalculate automatically when off a paved route
  autoZoom: true,    // zoom the map with speed while navigating
  driveView: true, navTilt: false, overlays: [], ovOpacity: {}, landmarks: true,
  radioOn: false, radioRecent: [], radioFreq: '', radioName: '', radioPin: '', radioFab: true, radioPtt: 'hold',
  speedLimit: true, speedWarn: true, speedMargin: 5,   // speed-limit sign + soft over-limit chime  // guidance start: heading-up, follow, close zoom
  meStyle: 'arrow',  // position marker (default: Google's arrow): car (sedan) | suv | pickup | arrow | dot | bike | walk
  carColor: 'blue',
  natKey: '',        // Saudi National Address (SPL) API subscription key
  voiceVol: 1        // 0.3 … 1
};

/* =====================================================================
 * §2 GEO & FORMATTING UTILITIES
 * ===================================================================== */
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
const toRad = d => d * Math.PI / 180;
const toDeg = r => r * 180 / Math.PI;
const norm360 = a => ((a % 360) + 360) % 360;
/** Signed smallest difference a-b in degrees, range (-180, 180]. */
const angleDiff = (a, b) => ((a - b + 540) % 360) - 180;
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

/** Great-circle distance in metres (haversine formula). */
function haversine(lat1, lon1, lat2, lon2) {
  const R = 6371008.8;
  const dLat = toRad(lat2 - lat1), dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 +
            Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

/** Initial bearing (true north, 0-360°) from point 1 to point 2. */
function bearing(lat1, lon1, lat2, lon2) {
  const φ1 = toRad(lat1), φ2 = toRad(lat2), Δλ = toRad(lon2 - lon1);
  const y = Math.sin(Δλ) * Math.cos(φ2);
  const x = Math.cos(φ1) * Math.sin(φ2) - Math.sin(φ1) * Math.cos(φ2) * Math.cos(Δλ);
  return norm360(toDeg(Math.atan2(y, x)));
}

/** 8-point Arabic cardinal direction. */
function cardinal(deg, lang) {
  lang = lang || LG.ui;
  const names = lang === 'en'
    ? ['north', 'north-east', 'east', 'south-east', 'south', 'south-west', 'west', 'north-west']
    : ['شمال', 'شمال شرق', 'شرق', 'جنوب شرق', 'جنوب', 'جنوب غرب', 'غرب', 'شمال غرب'];
  return names[Math.round(norm360(deg) / 45) % 8];
}

/** Decimal degrees → DMS string, e.g. 24°42'49.0" N */
/** Copy text (clipboard API, or the old textarea way on older WebViews). */
function copyText(t) {
  if (navigator.clipboard && navigator.clipboard.writeText) return navigator.clipboard.writeText(t).catch(() => legacy());
  return Promise.resolve(legacy());
  function legacy() { try { const ta = document.createElement('textarea'); ta.value = t; ta.style.position = 'fixed'; ta.style.opacity = '0'; document.body.appendChild(ta); ta.select(); document.execCommand('copy'); ta.remove(); } catch (e) {} }
}

function toDMS(deg, isLat) {
  const hemi = isLat ? (deg >= 0 ? 'N' : 'S') : (deg >= 0 ? 'E' : 'W');
  let a = Math.abs(deg);
  let d = Math.floor(a);
  let m = Math.floor((a - d) * 60);
  let s = ((a - d) * 60 - m) * 60;
  if (s >= 59.95) { s = 0; m += 1; }
  if (m >= 60) { m = 0; d += 1; }
  return `${d}°${String(m).padStart(2, '0')}'${s.toFixed(1).padStart(4, '0')}" ${hemi}`;
}

function fmtDist(m) {
  if (m == null || isNaN(m)) return '--';
  if (m < 1000) return `${Math.round(m)} ${X('م', 'm')}`;
  return `${(m / 1000).toFixed(m < 10000 ? 2 : 1)} ${X('كم', 'km')}`;
}

function fmtDuration(ms) {
  const t = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60;
  return [h, m, s].map(v => String(v).padStart(2, '0')).join(':');
}

/** Short duration for navigation: "1 س 12 د" / "12 د" / "< 1 د". */
function fmtDurShort(ms) {
  const m = Math.round(ms / 60000);
  if (m < 1) return X('أقل من دقيقة', 'under a minute');
  return m >= 60 ? `${Math.floor(m / 60)} ${X('س', 'h')} ${m % 60} ${X('د', 'min')}` : `${m} ${X('د', 'min')}`;
}

const MODE_BADGE_TEXT = 'بدون خرائط';

function fmtDate(ts) {
  const d = new Date(ts);
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function escapeHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
const escapeXml = escapeHtml;

/** Parse a coordinate typed by the user: decimal ("24.7136") or DMS ("24 42 49 N"). */
function parseCoord(str, isLat) {
  if (str == null) return NaN;
  let s = String(str).trim().replace(/[٠-٩]/g, d => '٠١٢٣٤٥٦٧٨٩'.indexOf(d)).replace(',', '.');
  const neg = /[SWsw]|^-/.test(s);
  const nums = s.match(/\d+(\.\d+)?/g);
  if (!nums) return NaN;
  let v = parseFloat(nums[0]);
  if (nums[1]) v += parseFloat(nums[1]) / 60;
  if (nums[2]) v += parseFloat(nums[2]) / 3600;
  if (neg) v = -v;
  const lim = isLat ? 90 : 180;
  return Math.abs(v) <= lim ? v : NaN;
}

/**
 * Parse a coordinate PAIR from anything a user may paste:
 *   "25.979029, 48.798508" · "25°58'44.5\"N 48°47'54.6\"E" ·
 *   Google Maps links containing @lat,lon or ?q=lat,lon / ll= / destination=
 * Returns {lat, lon} or null.
 */
function parsePair(str) {
  if (!str) return null;
  let s = String(str).replace(/[٠-٩]/g, d => '٠١٢٣٤٥٦٧٨٩'.indexOf(d)).replace(/٫/g, '.').trim();
  try { s = decodeURIComponent(s); } catch (e) {}
  const ok = (lat, lon) => (Math.abs(lat) <= 90 && Math.abs(lon) <= 180 && !(lat === 0 && lon === 0)) ? { lat, lon } : null;
  const g = googleDest(s); if (g) { const r = ok(g.lat, g.lon); if (r) return Object.assign(g, r); }   // directions «from … to …»: the destination, never the start
  let m = s.match(/!3d(-?\d+\.\d+)!4d(-?\d+\.\d+)/) ||                 // Google: the place's own pin
          s.match(/[?&](?:q|ll|query|destination|daddr|center)=(-?\d+\.\d+)\s*,\s*(-?\d+\.\d+)/) ||
          s.match(/\/(?:place|search|dir)\/\+?(-?\d+\.\d+)\s*,\s*\+?(-?\d+\.\d+)/) ||    // …/maps/place/24.7,46.6  …/search/24.7,+46.6
          s.match(/@(-?\d+\.\d+),\s*(-?\d+\.\d+)/) ||
          s.match(/[?&]mlat=(-?\d+\.\d+)&mlon=(-?\d+\.\d+)/) ||                    // openstreetmap.org/?mlat=…&mlon=…
          s.match(/#map=\d+\/(-?\d+\.\d+)\/(-?\d+\.\d+)/) ||                         // openstreetmap.org/#map=15/24.7/46.6
          s.match(/geo:(-?\d+\.\d+),\s*(-?\d+\.\d+)/i) ||                            // geo:24.7,46.6
          s.match(/[?&](?:ll|sll|coordinate)=(-?\d+\.\d+)\s*,\s*(-?\d+\.\d+)/) ||    // Apple Maps / Waze
          s.match(/[?&](?:q|ll|query|destination|daddr|center)=(-?\d+\.\d+)\s*,\s*(-?\d+\.\d+)/);
  if (m) return ok(parseFloat(m[1]), parseFloat(m[2]));
  const dms = [...s.matchAll(/(\d+)\s*°\s*(\d+)\s*['′]\s*([\d.]+)\s*(?:"|″|'')?\s*([NSEWnsew])/g)];
  if (dms.length >= 2) {
    const v = x => (parseInt(x[1], 10) + parseInt(x[2], 10) / 60 + parseFloat(x[3]) / 3600) * (/[SWsw]/.test(x[4]) ? -1 : 1);
    const a = dms[0], b = dms[1];
    return /[NSns]/.test(a[4]) ? ok(v(a), v(b)) : ok(v(b), v(a));
  }
  m = s.match(/(-?\d{1,2}\.\d+)\s*[,،\s]\s*(-?\d{1,3}\.\d+)/);
  return m ? ok(parseFloat(m[1]), parseFloat(m[2])) : null;
}

/** Google directions links → {lat, lon, name, from, stops:[{lat,lon,name}…]} for the LAST point
 *  (the destination), or null. Three kinds of Google link exist: a place (handled by parsePair),
 *  a route between two points, and a route through several points — the last two land here.
 *  · ?saddr=A&daddr=B+to:C+to:D&geocode=gA;gB;gC;gD — each geocode entry is a tiny protobuf
 *    (field 2 = lat·1e6, field 3 = lon·1e6); a point may also be plain coordinates.
 *  · /maps/dir/A/B/C/@…/data=…!1d<lon>!2d<lat>… — named points take the coordinate pairs in order. */
function googleDest(s) {
  if (!/daddr=|\/maps\/dir\//.test(s)) return null;
  const q = k => { const m = s.match(new RegExp('[?&]' + k + '=([^&#]*)')); return m ? m[1].replace(/\+/g, ' ').trim() : null; };
  const coordOf = t => { const m = String(t || '').replace(/\s/g, '').match(/^(-?\d{1,2}\.\d+),(-?\d{1,3}\.\d+)$/); return m ? { lat: +m[1], lon: +m[2] } : null; };
  const short = t => String(t || '').replace(/[\u200e\u200f\u202a-\u202e]/g, '').split(/[،,]/)[0].trim().slice(0, 80);
  const pb = b64 => {
    try {
      const bin = atob(b64.replace(/-/g, '+').replace(/_/g, '/').replace(/\s/g, '+')), b = [...bin].map(c => c.charCodeAt(0));
      let i = 0, lat = null, lon = null;
      const vint = () => { let v = 0, sh = 0, x; do { x = b[i++]; v += (x & 127) * 2 ** sh; sh += 7; } while (x & 128 && i < b.length); return v; };
      while (i < b.length) {
        const t = vint(), f = Math.floor(t / 8), w = t & 7;
        if (w === 5) { const v = (b[i] | b[i + 1] << 8 | b[i + 2] << 16 | b[i + 3] << 24); i += 4; if (f === 2) lat = v / 1e6; else if (f === 3) lon = v / 1e6; }
        else if (w === 0) vint(); else if (w === 1) i += 8; else if (w === 2) i += vint(); else break;
      }
      return lat != null && lon != null ? { lat, lon } : null;
    } catch (e) { return null; }
  };
  let pts = [];                                       // [{lat?, lon?, name}] in travel order; [0] = start
  const dad = q('daddr');
  if (dad != null) {
    const sad = q('saddr') || '', dparts = dad.split(/\s*\+?\bto:\s*/).filter(Boolean);
    pts = [sad, ...dparts].map(t => Object.assign({ name: coordOf(t) ? '' : short(t) }, coordOf(t) || {}));
    const geo = (q('geocode') || '').split(';');
    const off = geo.length === pts.length ? 0 : geo.length === dparts.length ? 1 : -1;
    if (off >= 0) geo.forEach((g, k) => { const p = pts[k + off]; if (p && p.lat == null && g) Object.assign(p, pb(g) || {}); });
  } else {
    const path = (s.match(/\/maps\/dir\/(.*?)(?:\/@|\/data=|\?|#|$)/) || [])[1] || '';
    pts = path.split('/').map(t => t.replace(/\+/g, ' ').trim()).map(t => Object.assign({ name: coordOf(t) ? '' : short(t) }, coordOf(t) || {}));
    if (pts.length && pts[pts.length - 1].name === '' && pts[pts.length - 1].lat == null) pts.pop();      // trailing slash
    const pairs = [...s.matchAll(/!1d(-?\d+\.\d+)!2d(-?\d+\.\d+)/g)].map(m => ({ lat: +m[2], lon: +m[1] }));
    const named = pts.filter(p => p.lat == null && p.name);
    for (let k = 1; k <= Math.min(named.length, pairs.length); k++) Object.assign(named[named.length - k], pairs[pairs.length - k]);
  }
  if (pts.length < 2) return null;
  const dest = pts[pts.length - 1];
  if (dest.lat == null) return null;
  const out = { lat: dest.lat, lon: dest.lon };
  if (dest.name) out.name = dest.name;
  const st = pts[0]; if (st.lat != null) out.from = { lat: st.lat, lon: st.lon, name: st.name || '' };
  out.stops = pts.slice(1, -1).filter(p => p.lat != null && !(out.from && haversine(p.lat, p.lon, out.from.lat, out.from.lon) < 150))   // a «stop» at the start itself is no stop
   .map(p => ({ lat: p.lat, lon: p.lon, name: p.name || `${p.lat.toFixed(5)}, ${p.lon.toFixed(5)}` }));
  out.lost = pts.slice(1, -1).filter(p => p.lat == null).length;    // stops given by name only (no coordinates in the link)
  return out;
}

/** Same tile-key normalisation as sw.js (a/b/c sub-domains → "a"). */
function tileKey(urlString) {
  const u = new URL(urlString);
  u.searchParams.delete('co');
  u.hostname = u.hostname.replace(/^[abc]\.tile\.opentopomap\.org$/, 'a.tile.opentopomap.org');
  return u.toString();
}

/** Current screen rotation in degrees (0/90/180/270) for compass correction. */
function screenAngle() {
  if (screen.orientation && typeof screen.orientation.angle === 'number') return screen.orientation.angle;
  if (typeof window.orientation === 'number') return window.orientation;
  return 0;
}

/** Sum of distances along a list of [lat, lon, ...] points. */
function pathLength(pts) {
  let d = 0;
  for (let i = 1; i < pts.length; i++) d += haversine(pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1]);
  return d;
}

/* =====================================================================
 * §3 STORE — IndexedDB wrapper with automatic localStorage fallback.
 * Object stores:
 *   tracks    { id, name, created, segments:[[ [lat,lon,ele,time], ... ]], distance, durationMs, imported, visible }
 *   waypoints { id, name, cat, lat, lon, alt, created }
 *   kv        { key, value }  — settings, active recording, offline regions
 * ===================================================================== */
const Store = {
  db: null,
  useLS: false,

  /** Open (or create/upgrade) the database. Never rejects: falls back to LS. */
  async open() {
    // A transient IndexedDB failure must not silently switch to an empty
    // localStorage (the saved places would look "erased"): retry once.
    await this._open();
    if (this.useLS && 'indexedDB' in window) {
      this.useLS = false;
      await new Promise(r => setTimeout(r, 400));
      await this._open();
    }
  },

  _open() {
    return new Promise(resolve => {
      if (!('indexedDB' in window)) { this.useLS = true; return resolve(); }
      let req;
      try { req = indexedDB.open('desertnav', 1); }
      catch (e) { this.useLS = true; return resolve(); }
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('tracks')) db.createObjectStore('tracks', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('waypoints')) db.createObjectStore('waypoints', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv', { keyPath: 'key' });
      };
      req.onsuccess = () => { this.db = req.result; resolve(); };
      req.onerror = () => { this.useLS = true; resolve(); };
      req.onblocked = () => { this.useLS = true; resolve(); };
    });
  },

  /** Run one request inside a transaction and resolve with its result. */
  _tx(store, mode, fn) {
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(store, mode);
      const req = fn(tx.objectStore(store));
      tx.oncomplete = () => resolve(req ? req.result : undefined);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  },

  /* localStorage fallback: each store is one JSON object keyed by id. */
  _lsLoad(store) { try { return JSON.parse(localStorage.getItem('dn_' + store) || '{}'); } catch (e) { return {}; } },
  _lsSave(store, obj) {
    try { localStorage.setItem('dn_' + store, JSON.stringify(obj)); }
    catch (e) { UI.toast('⚠️ مساحة التخزين ممتلئة'); }
  },

  async getAll(store) {
    if (this.useLS) return Object.values(this._lsLoad(store));
    return (await this._tx(store, 'readonly', s => s.getAll())) || [];
  },
  async put(store, obj) {
    if (this.useLS) { const m = this._lsLoad(store); m[obj.id] = obj; this._lsSave(store, m); return; }
    await this._tx(store, 'readwrite', s => s.put(obj));
    if (store === 'waypoints') scheduleWpBackup();
  },
  async del(store, id) {
    if (this.useLS) { const m = this._lsLoad(store); delete m[id]; this._lsSave(store, m); return; }
    await this._tx(store, 'readwrite', s => s.delete(id));
    if (store === 'waypoints') scheduleWpBackup();
  },
  async kvGet(key, def = null) {
    if (this.useLS) { const m = this._lsLoad('kv'); return key in m ? m[key] : def; }
    const row = await this._tx('kv', 'readonly', s => s.get(key));
    return row ? row.value : def;
  },
  async kvSet(key, value) {
    if (this.useLS) { const m = this._lsLoad('kv'); m[key] = value; this._lsSave('kv', m); return; }
    await this._tx('kv', 'readwrite', s => s.put({ key, value }));
  }
};

/* =====================================================================
 * §4 APPLICATION STATE (single source of truth)
 * ===================================================================== */
const S = {
  selTrack: null,          // id of the highlighted saved track
  settings: { ...DEFAULT_SETTINGS },
  pos: null,               // latest fix {lat, lon, alt, acc, speed, course, t}
  compassHeading: null,    // smoothed magnetic heading from sensors
  compassTime: 0,
  heading: null,           // fused heading used everywhere
  headingSrc: '',
  rec: null,               // active recording (see Recorder.blank)
  tracks: [],
  waypoints: [],
  regions: [],             // downloaded offline areas
  target: null,            // guidance target (see Guide)
  lastPlan: null,          // last computed route (offline-ready)
  pin: null,               // dropped pin {lat, lon} from a long-press
  view: 'map',             // 'map' | 'radar'
  autoSwitched: false,     // radar chosen automatically (tiles missing)
  follow: true,            // keep the view centred on the user
  gpsWatchId: null,
  started: false
};

/* =====================================================================
 * §5 UI HELPERS — toast, bottom sheets, render-frame scheduler
 * ===================================================================== */
const UI = {
  _toastTimer: null,
  _frameQueued: false,
  _openSheet: null,

  toast(msg, ms = 2800) {
    const el = $('#toast');
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(this._toastTimer);
    this._toastTimer = setTimeout(() => { el.hidden = true; }, ms);
  },

  /** Swipe a sheet down by its top edge to close it (Google style). */
  initSwipe() {
    if (this._swipe) return; this._swipe = true;
    let sh = null, y0 = 0, dy = 0;
    addEventListener('pointerdown', e => {
      const el = e.target.closest && e.target.closest('.sheet.open');
      if (!el || innerWidth > 900 && innerWidth > innerHeight) return;           // side panels on wide screens
      const top = el.getBoundingClientRect().top;
      if (e.clientY - top > 64 || el.scrollTop > 0 || (e.target.closest('button, input, select, textarea, a'))) return;
      sh = el; y0 = e.clientY; dy = 0; el.style.transition = 'none';
    }, true);
    addEventListener('pointermove', e => {
      if (!sh) return;
      dy = Math.max(0, e.clientY - y0);
      sh.style.transform = `translateY(${dy}px)`;
    }, true);
    const end = () => {
      if (!sh) return;
      const el = sh; sh = null;
      el.style.transition = ''; el.style.transform = '';
      if (dy > 90) this.closeSheet();
    };
    addEventListener('pointerup', end, true); addEventListener('pointercancel', end, true);
  },

  openSheet(id) {
    this.initSwipe();
    this.closeSheet();
    const el = document.getElementById(id);
    if (!el) return;
    $('#backdrop').hidden = false;
    el.classList.add('open');
    document.body.classList.add('sheet-open');
    this._openSheet = el;
  },

  closeSheet() {
    // Closing the place card (not moving on to plan/save) removes the dropped pin.
    if (this._openSheet && this._openSheet.id === 'sheet-place' && !this._keepPin && typeof Place !== 'undefined') Place.clearPin();
    this._keepPin = false;
    if (this._openSheet) this._openSheet.classList.remove('open');
    this._openSheet = null;
    $('#backdrop').hidden = true;
    document.body.classList.remove('sheet-open');
    if (typeof setTabActive === 'function') setTabActive('tab-explore');
    if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
  },

  /**
   * Batch all visual updates into one animation frame. GPS fires ~1 Hz but
   * the compass fires up to 60 Hz; this keeps the DOM/canvas work minimal.
   */
  frame() {
    if (this._frameQueued) return;
    this._frameQueued = true;
    requestAnimationFrame(() => {
      this._frameQueued = false;
      Telemetry.render();
      Guide.render();
      MapView.updateHeading();
      Radar.draw();
      updateCompass();
    });
  }
};

/* =====================================================================
 * §6 GPS — continuous high-accuracy position watch
 * ===================================================================== */
const GPS = {
  start() {
    if (!('geolocation' in navigator)) { UI.toast('هذا الجهاز لا يدعم تحديد الموقع'); return; }
    if (S.gpsWatchId != null) return;
    if (!window.isSecureContext) UI.toast('⚠️ يجب فتح التطبيق عبر HTTPS ليعمل GPS', 6000);
    this.setStatus('search');
    S.gpsWatchId = navigator.geolocation.watchPosition(
      p => this.onPos(p),
      e => this.onErr(e),
      { enableHighAccuracy: true, maximumAge: 0, timeout: 30000 }
    );
  },

  /** A readable card instead of a cut-off toast: what happened, how to fix it, and a retry. */
  showDenied() {
    if (this._deniedHidden) return;
    let c = document.getElementById('loc-card');
    if (!c) {
      c = document.createElement('div'); c.id = 'loc-card'; c.className = 'loc-card';
      const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
      const steps = ios
        ? ['افتح «الإعدادات» في الجوال', 'الخصوصية والأمان ← خدمات الموقع', 'اختر Safari (أو التطبيق) ← «أثناء استخدام التطبيق»']
        : ['اضغط على القفل بجوار عنوان الصفحة', 'الأذونات ← الموقع ← «سماح»', 'ارجع هنا واضغط «جرّب مرة أخرى»'];
      c.innerHTML = '<div class="lc-h"><span class="lc-ic">📍</span><b>الموقع غير مفعّل</b><button class="lc-x" data-act="loc-hide" aria-label="إخفاء">✕</button></div>' +
        '<p class="lc-p">بدون إذن الموقع لا يعمل التوجيه ولا تظهر مكانك على الخريطة.</p>' +
        '<ol class="lc-ol">' + steps.map(t => '<li>' + t + '</li>').join('') + '</ol>' +
        '<div class="lc-btns"><button class="lc-b p" data-act="loc-retry">جرّب مرة أخرى</button></div>';
      document.body.appendChild(c);
    }
    c.hidden = false;
  },
  hideDenied(perm) { const c = document.getElementById('loc-card'); if (c) c.hidden = true; if (perm) this._deniedHidden = true; },

  /** Restart the watch (iOS sometimes stops delivering after backgrounding). */
  restart() {
    if (S.gpsWatchId != null) navigator.geolocation.clearWatch(S.gpsWatchId);
    S.gpsWatchId = null;
    this.start();
  },

  /**
   * Handle a new fix: derive speed/course when the device omits them,
   * then feed every module that depends on position.
   */
  onPos(p) {
    if (Sim.on && !p._sim) { S.realPos = p; return; }              // simulating: the real GPS waits aside
    this._deniedHidden = false; this.hideDenied();
    const c = p.coords;
    const t = p.timestamp || Date.now();
    const prev = S.pos;

    let speed = (typeof c.speed === 'number' && !isNaN(c.speed) && c.speed >= 0) ? c.speed : null;
    let course = (typeof c.heading === 'number' && !isNaN(c.heading) && speed > 0.5) ? c.heading : null;

    if (prev) {
      const dt = (t - prev.t) / 1000;
      const d = haversine(prev.lat, prev.lon, c.latitude, c.longitude);
      // Derive speed from successive fixes if the device didn't provide it.
      // Car head units often send the same fix twice, or a fix without speed: keep the last
      // speed for a few seconds instead of dropping to 0 / «--» (the number used to flicker).
      if (speed == null && dt >= 1 && d > c.accuracy * 0.5) speed = d / dt;
      if (speed == null && prev.speed != null && dt < 4) speed = prev.speed;
      if (speed == null && dt >= 4) speed = 0;
      // Derive course when moving and the displacement exceeds the noise.
      if (course == null && speed > 1 && d > Math.max(3, c.accuracy * 0.3)) {
        course = bearing(prev.lat, prev.lon, c.latitude, c.longitude);
      }
    }
    // Keep the last direction of travel while stopped (traffic light, short stop),
    // so heading-up does not snap back to north.
    if (course != null) { S.lastCourse = course; S.lastCourseT = t; }
    else if (S.lastCourse != null && t - (S.lastCourseT || 0) < 10 * 60 * 1000) course = S.lastCourse;

    if (speed != null && speed > 1 && prev) {                          // average moving speed (≈2 min)
      const dts = Math.min((t - prev.t) / 1000, 10);
      S.avgV = S.avgV == null ? speed : S.avgV + (1 - Math.exp(-dts / 120)) * (speed - S.avgV);
    }
    S.pos = {
      lat: c.latitude, lon: c.longitude,
      alt: (typeof c.altitude === 'number' && !isNaN(c.altitude)) ? c.altitude : null,
      acc: c.accuracy, speed, course, t
    };

    this.setStatus(c.accuracy <= 15 ? 'good' : c.accuracy <= 50 ? 'fair' : 'poor');
    if (!p._sim) try { Packs.offerHere(S.pos); } catch (e) {}
    try { Borders.onPos(S.pos); } catch (e) {}
    try { Cams.onPos(S.pos); } catch (e) {}
    Heading.update();
    Recorder.onPos(S.pos);
    try { SpeedLimit.onPos(S.pos); } catch (e) {}
    try { SOS.remember(S.pos); } catch (e) {}
    Guide.update();
    MapView.onPos();
    UI.frame();
  },

  onErr(e) {
    if (e.code === 1) {
      this.setStatus('denied');
      this.showDenied();
    } else if (e.code === 2) {
      this.setStatus('poor');
      UI.toast('تعذّر تحديد الموقع — تأكد من رؤية السماء');
    } else {
      this.setStatus('search'); // timeout: watch keeps running
    }
  },

  /** Stop the GPS watch (used by «خروج»). */
  stop() {
    if (S.gpsWatchId != null) navigator.geolocation.clearWatch(S.gpsWatchId);
    S.gpsWatchId = null;
    this.setStatus('off');
  },

  setStatus(st) {
    const dot = $('#gps-dot');
    dot.className = 'dot dot-' + st;
    // a readable word next to the dot, so the colour isn't the only signal
    const lbl = { off: 'GPS متوقف', search: 'يبحث…', good: 'GPS', fair: 'GPS متوسط', poor: 'GPS ضعيف', denied: 'GPS مرفوض' }[st] || 'GPS';
    const l = $('#gps-lbl'); if (l) l.textContent = lbl;
    document.body.classList.toggle('no-fix', !(st === 'good' || st === 'fair' || st === 'poor'));   // speed widgets say WHY they show --
    const c = $('#gps-chip'); if (c) c.className = 'gps-chip gps-' + st;
  }
};

/* =====================================================================
 * §7 HEADING — compass sensors fused with GPS course over ground
 * ---------------------------------------------------------------------
 * • iOS: DeviceOrientationEvent.requestPermission() (user gesture) then
 *   e.webkitCompassHeading (0 = magnetic north, clockwise).
 * • Android/Chrome: "deviceorientationabsolute" → heading = 360 - alpha.
 * • In a moving vehicle (>10 km/h) the GPS course is far more reliable
 *   than a phone compass surrounded by steel, so it takes priority.
 * ===================================================================== */
const Heading = {
  listening: false,

  async enable() {
    try {
      if (typeof DeviceOrientationEvent !== 'undefined' &&
          typeof DeviceOrientationEvent.requestPermission === 'function') {
        const res = await DeviceOrientationEvent.requestPermission();
        if (res !== 'granted') { UI.toast('لم يُمنح إذن البوصلة — سيُستخدم اتجاه GPS أثناء الحركة', 5000); return false; }
      }
    } catch (e) {
      // Thrown when not called from a user gesture; the start button handles that.
      return false;
    }
    if (!this.listening) {
      this._evt = ('ondeviceorientationabsolute' in window) ? 'deviceorientationabsolute' : 'deviceorientation';
      this._fn = ev => this.onOrient(ev);
      window.addEventListener(this._evt, this._fn, true);
      this.listening = true;
    }
    return true;
  },

  /** Stop listening to the compass (used by «خروج»). */
  disable() {
    if (this.listening) window.removeEventListener(this._evt, this._fn, true);
    this.listening = false;
  },

  onOrient(e) {
    let h = null;
    if (typeof e.webkitCompassHeading === 'number' && !isNaN(e.webkitCompassHeading) && e.webkitCompassHeading >= 0) {
      h = e.webkitCompassHeading;                       // iOS
    } else if ((e.absolute === true || e.type === 'deviceorientationabsolute') && e.alpha != null) {
      h = 360 - e.alpha;                                // Android / absolute
    }
    if (h == null) return;                              // relative-only sensor: unusable
    h = norm360(h + screenAngle());                     // landscape correction

    // Circular low-pass filter (handles the 359°→0° wrap) to stop jitter.
    S.compassHeading = S.compassHeading == null
      ? h
      : norm360(S.compassHeading + angleDiff(h, S.compassHeading) * 0.2);
    S.compassTime = Date.now();
    this.update();
  },

  /** Pick the best heading source and trigger a redraw if it changed. */
  update() {
    const p = S.pos;
    let h = null, src = '';
    const compassFresh = S.compassHeading != null && Date.now() - S.compassTime < 3000;
    if (p && p.course != null && p.speed != null && p.speed >= 1.5) { h = p.course; src = 'GPS'; }
    else if (compassFresh) { h = S.compassHeading; src = 'بوصلة'; }
    else if (p && p.course != null) { h = p.course; src = 'GPS'; }

    const changed = (h == null) !== (S.heading == null) || (h != null && Math.abs(angleDiff(h, S.heading)) >= 0.8);
    S.heading = h;
    S.headingSrc = src;
    if (changed) UI.frame();
  }
};

/* =====================================================================
 * §8 RECORDER — track recording with battery & jitter filters
 * ---------------------------------------------------------------------
 * A recording holds one or more SEGMENTS: pausing then resuming starts a
 * new segment so the gap is not drawn or counted in the distance (GPX
 * <trkseg>). Points are compact arrays [lat, lon, ele, timeMs].
 * The active recording is autosaved every 10 s so nothing is lost if iOS
 * kills the page; it is restored (paused) at the next launch.
 * ===================================================================== */
const Recorder = {
  blank() {
    return { id: null, status: 'idle', segments: [], gaps: [], distance: 0, elapsedMs: 0, segStart: 0, startTime: 0, lastSaved: 0 };
  },

  start() {
    S.rec = { ...this.blank(), id: uid(), status: 'recording', segments: [[]], segStart: Date.now(), startTime: Date.now() };
    if (S.pos && S.pos.acc <= S.settings.maxAcc) this.addPoint(S.pos);
    MapView.renderRec();
    this.persist();
    this.refreshUI();
    UI.toast('⏺ بدأ تسجيل المسار');
  },

  pause() {
    if (S.rec.status !== 'recording') return;
    S.rec.elapsedMs += Date.now() - S.rec.segStart;
    S.rec.status = 'paused';
    this.persist();
    this.refreshUI();
    UI.toast('⏸ تم الإيقاف المؤقت');
  },

  resume() {
    if (S.rec.status !== 'paused') return;
    S.rec.status = 'recording';
    S.rec.segStart = Date.now();
    S.rec.segments.push([]);                      // new segment after a pause
    if (S.pos && S.pos.acc <= S.settings.maxAcc) this.addPoint(S.pos);
    this.persist();
    this.refreshUI();
    UI.toast('▶ استؤنف التسجيل');
  },

  elapsed() {
    const r = S.rec;
    return r.elapsedMs + (r.status === 'recording' ? Date.now() - r.segStart : 0);
  },

  pointCount() { return S.rec.segments.reduce((n, s) => n + s.length, 0); },

  lastPoint() {
    for (let i = S.rec.segments.length - 1; i >= 0; i--) {
      const s = S.rec.segments[i];
      if (s.length) return s[s.length - 1];
    }
    return null;
  },

  /**
   * Decide whether a new fix becomes a track point:
   *   • reject poor accuracy (> maxAcc)
   *   • reject impossible jumps (> 250 km/h implied)
   *   • accept if moved ≥ minDist (and beyond half the accuracy radius)
   *   • or if interval elapsed and moved at least a little
   */
  onPos(p) {
    const r = S.rec;
    if (!r || r.status !== 'recording' || S.sim) return;
    if (p.acc > S.settings.maxAcc) return;

    const seg = r.segments[r.segments.length - 1];
    const last = seg[seg.length - 1];
    if (!last) { this.addPoint(p); return; }

    const d = haversine(last[0], last[1], p.lat, p.lon);
    const dt = (p.t - last[3]) / 1000;
    if (dt <= 0) return;
    if (d / dt > 70) return;                                  // GPS spike
    if (dt > 60 && d > 200) {                                 // long gap (app in background, tunnel…): a new segment; the hole is bridged by a grey dashed
      (r.gaps = r.gaps || []).push([last[0], last[1], Math.round(p.lat * 1e7) / 1e7, Math.round(p.lon * 1e7) / 1e7, last[3], p.t || Date.now()]);   // straight line, marked as «estimated», not counted in the distance
      seg.length && r.segments.push([]); this.addPoint(p); return;
    }

    const noise = p.acc * 0.5;
    const byDist = d >= S.settings.minDist && d >= noise;
    const byTime = dt >= S.settings.interval && d >= Math.max(3, noise);
    if (byDist || byTime) {
      r.distance += d;
      this.addPoint(p);
    }
  },

  addPoint(p) {
    const pt = [
      Math.round(p.lat * 1e7) / 1e7,
      Math.round(p.lon * 1e7) / 1e7,
      p.alt != null ? Math.round(p.alt * 10) / 10 : null,
      p.t || Date.now()
    ];
    S.rec.segments[S.rec.segments.length - 1].push(pt);
    MapView.addRecPoint(pt);
    if (Date.now() - S.rec.lastSaved > 10000) this.persist();
    UI.frame();
  },

  persist() {
    if (!S.rec) return;
    S.rec.lastSaved = Date.now();
    Store.kvSet('activeRec', S.rec.status === 'idle' ? null : S.rec).catch(() => {});
  },

  /** Open the "finish" sheet (pauses first so the clock stops). */
  requestStop() {
    if (S.rec.status === 'idle') return;
    if (S.rec.status === 'recording') this.pause();
    $('#trk-name').value = (S.rec.name && S.rec.name.trim()) || `مسار ${fmtDate(S.rec.startTime)}`;
    $('#save-summary').textContent =
      `${fmtDist(S.rec.distance)} · ${fmtDuration(this.elapsed())} · ${this.pointCount()} pts`;
    const sc = $('#save-colors'); sc.innerHTML = swatchesHtml(TRK_COLORS[S.tracks.length % TRK_COLORS.length]); sc.dataset.val = TRK_COLORS[S.tracks.length % TRK_COLORS.length];
    UI.openSheet('sheet-save');
  },

  async save(name, alsoPlace, color) {
    const r = S.rec;
    const segments = r.segments.filter(s => s.length > 0);
    if (segments.reduce((n, s) => n + s.length, 0) < 2) {
      UI.toast('المسار قصير جداً (أقل من نقطتين) — لم يُحفظ');
      return;
    }
    const track = {
      id: r.id, name: name || `مسار ${fmtDate(r.startTime)}`,
      created: r.startTime, segments, gaps: (r.gaps || []).slice(), distance: r.distance,
      durationMs: r.elapsedMs, imported: false, visible: true, color: color || undefined
    };
    S.selTrack = track.id;
    await Store.put('tracks', track);
    S.tracks.push(track);
    this.discard(true);
    MapView.renderTracks();
    if (alsoPlace) { await saveTrackEndAsPlace(track, true); UI.toast(`✅ تم حفظ «${track.name}» كمسار وكموقع`); }
    else UI.toast('✅ تم حفظ المسار');
  },

  discard(silent) {
    S.rec = this.blank();
    Store.kvSet('activeRec', null).catch(() => {});
    MapView.renderRec();
    this.refreshUI();
    if (!silent) UI.toast('تم حذف التسجيل');
  },

  /** Restore an unfinished recording after the app was closed/killed. */
  async restore() {
    S.rec = this.blank();
    const saved = await Store.kvGet('activeRec', null).catch(() => null);
    if (!saved || !saved.status || saved.status === 'idle') return;
    if (saved.status === 'recording') {
      // Count time only up to the last stored point, then hold paused.
      let last = null;
      for (const s of saved.segments) if (s.length) last = s[s.length - 1];
      saved.elapsedMs += Math.max(0, (last ? last[3] : saved.segStart) - saved.segStart);
      saved.status = 'paused';
    }
    S.rec = saved;
    UI.toast('↺ تمت استعادة تسجيل غير مكتمل — اضغط «استئناف» للمتابعة', 5000);
  },

  /** Update the record FAB, the small recording pill and the recording sheet. */
  refreshUI() {
    const r = S.rec, idle = r.status === 'idle', paused = r.status === 'paused';
    const fab = $('#btn-rec');
    fab.classList.toggle('recording', r.status === 'recording');
    fab.classList.toggle('paused', paused);
    fab.querySelector('.tb-ico').textContent = r.status === 'recording' ? '❚❚' : paused ? '▶' : '●';
    $('#btn-rec-lbl').textContent = r.status === 'recording' ? 'إيقاف مؤقت' : paused ? 'استئناف' : 'تسجيل';
    $('#btn-stop').disabled = idle;
    const tt = $('#tool-rec-t'); if (tt) { tt.textContent = idle ? 'تسجيل مسار' : 'إنهاء وحفظ المسار'; $('#tool-rec-s').textContent = idle ? 'يرسم خط سيرك' : (paused ? 'التسجيل متوقف مؤقتاً' : 'التسجيل جارٍ…'); $('#tool-rec').classList.toggle('on', !idle); }
    $('#rs-toggle').textContent = r.status === 'recording' ? '⏸ إيقاف مؤقت' : '▶ استئناف';
    $('#rec-panel').hidden = idle;
    if (!idle) {
      const time = fmtDuration(this.elapsed()), dist = fmtDist(r.distance);
      $('#rec-badge').classList.toggle('paused', paused);
      $('#rec-time').textContent = time;
      $('#rec-dist').textContent = dist;
      $('#rs-time').textContent = time;
      $('#rs-dist').textContent = dist;
      $('#rec-pts').textContent = this.pointCount();
    }
  }
};

/* =====================================================================
 * §9 WAYPOINTS
 * ===================================================================== */
const Waypoints = {
  selectedCat: 'camp',

  /** Build the category chips once. */
  initForm() {
    $('#wp-cats').innerHTML = Object.entries(CATS).map(([k, c]) =>
      `<button type="button" class="cat${k === this.selectedCat ? ' sel' : ''}" data-act="wp-cat" data-cat="${k}">
         <span>${c.icon}</span>${c.label}</button>`).join('');
  },

  photo: null,

  openForm(atLat, atLon) {
    this.photo = null; $('#wp-photo').value = ''; $('#wp-photo-prev').hidden = true; $('#wp-photo-clear').hidden = true;
    const p = atLat != null ? null : S.pos;
    const n = S.waypoints.length + 1;
    $('#wp-name').value = `${CATS[this.selectedCat].label} ${n}`;
    if (p) {
      $('#wp-lat').value = p.lat.toFixed(6);
      $('#wp-lon').value = p.lon.toFixed(6);
      $('#wp-hint').textContent = `من موقعك الحالي (دقة ±${Math.round(p.acc)} م) — يمكنك تعديلها يدوياً.`;
    } else if (atLat != null) {
      $('#wp-lat').value = atLat.toFixed(6);
      $('#wp-lon').value = atLon.toFixed(6);
      $('#wp-hint').textContent = 'من الدبوس الذي وضعته على الخريطة — يمكنك تعديلها يدوياً.';
    } else {
      const c = MapView.viewCenter();
      $('#wp-lat').value = c.lat.toFixed(6);
      $('#wp-lon').value = c.lon.toFixed(6);
      $('#wp-hint').textContent = 'لا يوجد إشارة GPS بعد — الإحداثيات من مركز الشاشة. يمكنك لصق إحداثيات أو رابط خرائط جوجل في خانة خط العرض.';
    }
    UI.openSheet('sheet-wp');
  },

  selectCat(cat) {
    const oldLabel = CATS[this.selectedCat].label;
    this.selectedCat = cat;
    $$('#wp-cats .cat').forEach(b => b.classList.toggle('sel', b.dataset.cat === cat));
    // Auto-rename if the user hasn't typed a custom name.
    const nameEl = $('#wp-name');
    if (nameEl.value.startsWith(oldLabel)) nameEl.value = nameEl.value.replace(oldLabel, CATS[cat].label);
  },

  async saveFromForm() {
    const lat = parseCoord($('#wp-lat').value, true);
    const lon = parseCoord($('#wp-lon').value, false);
    if (isNaN(lat) || isNaN(lon)) { UI.toast('إحداثيات غير صحيحة'); return; }
    const wp = {
      id: uid(),
      name: $('#wp-name').value.trim() || CATS[this.selectedCat].label,
      cat: this.selectedCat, lat, lon, photo: this.photo || undefined,
      alt: S.pos && S.pos.alt != null ? Math.round(S.pos.alt) : null,
      created: Date.now()
    };
    await this.add(wp);
    UI.closeSheet();
    navigator.vibrate && navigator.vibrate(60);
    UI.toast(`${CATS[wp.cat].icon} تم حفظ «${wp.name}»`);
  },

  async add(wp) {
    await Store.put('waypoints', wp);
    S.waypoints.push(wp);
    MapView.renderWaypoints();
    Radar.draw();
  },

  async remove(id) {
    await Store.del('waypoints', id);
    S.waypoints = S.waypoints.filter(w => w.id !== id);
    if (S.target && S.target.wpId === id) Guide.stop();
    MapView.renderWaypoints();
    Radar.draw();
  }
};

/* =====================================================================
 * §10 GUIDE — go-to point, follow track, backtrack, planned route
 * ---------------------------------------------------------------------
 * mode 'point': straight-line pointer to a waypoint / track start.
 * mode 'track': follow a polyline — a saved track (forward or reversed
 *   for backtrack) or a PLANNED route (paved part from the router + the
 *   unpaved part from a saved track). Planned routes also carry:
 *     segKind[i]  'road' | 'offroad' | 'direct' for segment pts[i]→pts[i+1]
 *     steps[]     { along, text, kind } turn instructions along the path
 *   The user is projected onto the nearest SEGMENT; the steering point is
 *   60 m ahead along the path. Remaining = distance to it + path after it.
 * ===================================================================== */
/** A destination that came as bare coordinates (a Google link without a place name, a pasted pair)
 *  gets its real name: Google Places when a key is set, otherwise OpenStreetMap. Online only. */
const PlaceName = {
  isCoord(n) { n = String(n || '').trim(); return !n || /^[-+]?\d{1,3}(\.\d+)?\s*[,،]\s*[-+]?\d{1,3}(\.\d+)?$/.test(n) || /^موقع (من|على)/.test(n); },
  async lookup(lat, lon) {
    if (navigator.onLine === false) return '';
    const en = LG.ui === 'en', key = (typeof Search !== 'undefined' && Search.gkey) ? Search.gkey() : '';
    const to = ms => { const c = new AbortController(); setTimeout(() => c.abort(), ms); return c.signal; };
    if (key) try {
      const r = await fetch('https://places.googleapis.com/v1/places:searchNearby', { method: 'POST', signal: to(7000),
        headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': key, 'X-Goog-FieldMask': 'places.displayName,places.formattedAddress' },
        body: JSON.stringify({ maxResultCount: 1, rankPreference: 'DISTANCE', languageCode: en ? 'en' : 'ar', locationRestriction: { circle: { center: { latitude: lat, longitude: lon }, radius: 60 } } }) });
      const j = await r.json(), p = j.places && j.places[0];
      if (p && p.displayName && p.displayName.text) return p.displayName.text;
    } catch (e) {}
    try {
      const r = await fetch(`https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=18&addressdetails=1&accept-language=${en ? 'en' : 'ar,en'}&lat=${lat}&lon=${lon}`, { signal: to(8000) });
      const j = await r.json(), a = j.address || {};
      const first = j.name || a.amenity || a.shop || a.tourism || a.building || a.road || a.neighbourhood || a.suburb || '';
      const area = a.suburb || a.neighbourhood || a.city || a.town || a.village || a.county || a.state || '';
      return [first, area && area !== first ? area : ''].filter(Boolean).join(' — ');
    } catch (e) { return ''; }
  },
  /** Called when guidance starts: if the destination only has coordinates, find its name and put it in the bars. */
  async fix() {
    const t = S.target; if (!t) return;
    const d = t.mode === 'point' ? t : (t.dest || null);
    if (!d || d.lat == null || !this.isCoord(d.name)) return;
    const nm = await this.lookup(d.lat, d.lon);
    if (!nm || S.target !== t) return;
    const old = t.name; d.name = nm;
    if (t.mode === 'point' || this.isCoord(old) || /\d+\.\d{3,}/.test(String(old))) t.name = nm;
    try { Guide.update(); Guide.render(); } catch (e) {}
  }
};

const Guide = {
  arrived: false,

  setPoint(name, lat, lon, extra = {}) {
    S.target = { mode: 'point', name, lat, lon, ...extra };
    this.arrived = false;
    Store.kvSet('activePlan', null).catch(() => {});
    this.afterSet();
  },

  setTrack(name, segments, reverse) {
    let pts = segments.flat().map(p => [p[0], p[1]]);
    if (reverse) pts.reverse();
    Store.kvSet('activePlan', null).catch(() => {});
    this.setPath(name, pts, {});
  },

  /** Follow a planned route (see Router.plan). Persisted for offline restarts. */
  setPlan(plan, silent) {
    Store.kvSet('activePlan', plan).catch(() => {});
    if (S.settings.speedLimit) setTimeout(() => SpeedLimit.prefetchRoute(plan.pts), 1500);
    this.setPath(plan.name, plan.pts, { isPlan: true, segKind: plan.segKind, steps: plan.steps, parts: plan.parts, dest: plan.to, segT: plan.segT, stops: plan.stops || [] }, silent);
    try { Group.autoDest(plan.to); Group.autoRoute(plan.pts, plan.to); } catch (e) {}      // the group leader's destination goes to the group by itself
  },

  /** Common set-up for any polyline target. */
  setPath(name, pts, extra, silent) {
    pts = pts.filter((p, i) => i === 0 || p[0] !== pts[i - 1][0] || p[1] !== pts[i - 1][1]);
    if (pts.length < 2) { UI.toast('المسار لا يحتوي نقاطاً كافية'); return; }
    const cum = [0];
    for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + haversine(pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1]));
    S.target = { mode: 'track', name, pts, cum, near: 0, idx: 0, along: 0, lat: pts[0][0], lon: pts[0][1], needFull: true, lastKind: null, ...extra };
    // time profile (s from the start) built from each road piece's typical speed → ETA like Google
    const sT = S.target.segT;
    if (sT && sT.length === pts.length - 1) { const tc = [0]; for (let i = 0; i < sT.length; i++) tc.push(tc[i] + sT[i]); S.target.tcum = tc; }
    this.arrived = false; Arrive.kept = false; Arrive.hide();
    this.afterSet(silent);
  },

  afterSet(silent) {
    $('#guide').hidden = false;
    $('#guide-bottom').hidden = false;
    document.body.classList.add('guiding');
    $('#guide').classList.remove('arrived');
    if (!silent) UI.closeSheet();     // a silent re-plan (reroute / add-stop) must not shut the radio, chat or settings the driver has open
    this.update();
    MapView.renderPlan();
    MapView.renderGuide();
    UI.frame();
    try { DriveView.enter(); } catch (e) {}
    if (!S.target.t0) S.target.t0 = Date.now();
    try { OfflineRouter.warm(); } catch (e) {}
    if (!silent) { UI.toast('🧭 بدأ التوجيه إلى: ' + S.target.name); Voice.onStart(S.target); }
    try { PlaceName.fix(); } catch (e) {}
  },

  stop() {
    try { Arrive.hide(); } catch (e) {}
    setTimeout(() => { try { LeftFit.run(); } catch (e) {} }, 50);
    if (Sim.on && !Sim.ending) setTimeout(() => Sim.end(true), 0);
    S.target = null;
    Store.kvSet('activePlan', null).catch(() => {});
    $('#guide').hidden = true;
    $('#guide-bottom').hidden = true;
    document.body.classList.remove('guiding'); try { JView.update(null); } catch (e) {}
    try { DriveView.leave(); } catch (e) {}
    MapView.renderPlan();
    MapView.renderGuide();
    UI.frame();
  },

  /**
   * Re-locate the steering point along the followed path.
   * 1. Project the user onto every nearby SEGMENT (not just vertices — saved
   *    route points can be kilometres apart) in a local flat frame (metres).
   * 2. The closest projection gives the cross-track error (offTrack) and the
   *    distance already covered along the path (t.along).
   * 3. The steering point is interpolated 60 m further along the path.
   */
  updateTrackTarget() {
    const t = S.target, p = S.pos, pts = t.pts, cum = t.cum;
    const last = pts.length - 1, total = cum[last];
    const kx = 111320 * Math.cos(toRad(p.lat)), ky = 110574;
    const from = t.needFull ? 0 : Math.max(0, t.near - 30);
    const to = t.needFull ? last : Math.min(last, t.near + 400);
    let best = { i: t.near, f: 0, d: Infinity };
    for (let i = from; i < to; i++) {
      // Segment A→B and user P in metres relative to P.
      const ax = (pts[i][1] - p.lon) * kx, ay = (pts[i][0] - p.lat) * ky;
      const bx = (pts[i + 1][1] - p.lon) * kx, by = (pts[i + 1][0] - p.lat) * ky;
      const dx = bx - ax, dy = by - ay, len2 = dx * dx + dy * dy;
      const f = len2 > 0 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2)) : 0;
      const d = Math.hypot(ax + f * dx, ay + f * dy);
      if (d < best.d) best = { i, f, d };
    }
    t.near = best.i;
    t.offTrack = best.d;
    t.needFull = best.d > 300;               // far from the path → full search next fix
    t.along = cum[best.i] + best.f * (cum[best.i + 1] - cum[best.i]);

    // Steering point: 60 m ahead along the path (interpolated), capped at the end.
    const goal = Math.min(total, t.along + 60);
    let j = best.i;
    while (j < last - 1 && cum[j + 1] < goal) j++;
    const segLen = cum[j + 1] - cum[j];
    const g = segLen > 0 ? (goal - cum[j]) / segLen : 1;
    t.lat = pts[j][0] + (pts[j + 1][0] - pts[j][0]) * g;
    t.lon = pts[j][1] + (pts[j + 1][1] - pts[j][1]) * g;
    t.idx = j + 1;
    t.restAfter = total - goal;              // path length beyond the steering point
  },

  /** Road type of the segment the user is on (planned routes only). */
  currentKind() {
    const t = S.target;
    return t && t.segKind ? t.segKind[Math.min(t.near, t.segKind.length - 1)] : null;
  },

  /** Google «إضافة محطة» during guidance: go to this place first, then carry on. */
  async addStopNow(pl) {
    const t = S.target, p = S.pos;
    if (!t || !t.dest || !p) return;
    UI.toast('➕ جارٍ إضافة المحطة…', 2500);
    try {
      // where along the route does the new place sit? the stop goes in that order among the remaining ones
      let pa = 0, bd = Infinity;
      if (t.pts && t.cum) for (let i = 0; i < t.pts.length; i++) { const d = Math.abs(t.pts[i][0] - pl.lat) + Math.abs(t.pts[i][1] - pl.lon); if (d < bd) { bd = d; pa = t.cum[i]; } }
      const rest = (t.stops || []).filter(x => x.along > (t.along || 0) + 30);
      const before = rest.filter(x => x.along <= pa), after = rest.filter(x => x.along > pa), m = x => ({ lat: x.lat, lon: x.lon, name: x.name });
      const plan = await Router.planMulti([{ lat: p.lat, lon: p.lon, name: 'موقعي' }].concat(before.map(m), [{ lat: pl.lat, lon: pl.lon, name: pl.name }], after.map(m), [t.dest]));
      this.setPlan(plan, true); setFollow(true);
      UI.toast('📍 أُضيفت «' + pl.name + '» كمحطة في مسارك إلى ' + t.dest.name, 4000);
      Voice.say(S.settings.voiceLang === 'en' ? 'Stop added.' : 'تمت إضافة المحطة.', { urgent: true, alert: true });
    } catch (e) { UI.toast('تعذّرت إضافة المحطة'); }
  },

  /** New route from the current position to the same destination (paved sections only). */
  async reroute() {
    const t = S.target, p = S.pos;
    if (!t || !t.dest || !p) return;
    t.rerouting = true; t.lastReroute = Date.now();
    Voice.say(S.settings.voiceLang === 'en' ? 'Recalculating the route.' : 'جارٍ إعادة حساب المسار.', { urgent: true, alert: true });
    try {
      const rest = (t.stops || []).filter(x => x.along > (t.along || 0) + 30);       // stops not reached yet
      const plan = await Router.planMulti([{ lat: p.lat, lon: p.lon, name: 'موقعي' }].concat(rest.map(x => ({ lat: x.lat, lon: x.lon, name: x.name }))).concat([t.dest]));
      if (!S.target || S.target !== t) return;                        // guidance changed meanwhile
      if (!plan.online) throw new Error('offline');
      this.setPlan(plan, true);
      S.target.lastReroute = Date.now();
      UI.toast('🔄 أُعيد حساب المسار', 3500);
      Voice.say(S.settings.voiceLang === 'en' ? 'Route updated.' : 'تم تحديث المسار.', { urgent: true, alert: true });
    } catch (e) {
      if (S.target) { S.target.rerouting = false; S.target.lastReroute = Date.now() + 7000; }
      UI.toast('تعذّرت إعادة حساب المسار — تابع بحسب التنبيه', 4000);
    }
  },

  /** Called on every GPS fix: compute distance/bearing, arrival, road-type change. */
  update() {
    const t = S.target, p = S.pos;
    if (!t || !p) return;
    if (t.mode === 'track') this.updateTrackTarget();
    t.dist = haversine(p.lat, p.lon, t.lat, t.lon);
    t.brg = bearing(p.lat, p.lon, t.lat, t.lon);
    if (t.mode === 'track') {
      const last = t.pts.length - 1;
      t.remaining = t.dist + t.restAfter;
      t.finalDist = haversine(p.lat, p.lon, t.pts[last][0], t.pts[last][1]);
    } else {
      t.remaining = t.dist;
      t.finalDist = t.dist;
    }

    // Entering the unpaved part: suggest recording (only on request — never automatic).
    const kind = this.currentKind();
    // Off a PAVED route → recalculate automatically (needs internet). Unpaved/direct: only the off-route alert.
    t.canReroute = !!(t.isPlan && t.dest && kind === 'road' && S.settings.autoReroute && (navigator.onLine !== false || OfflineRouter.available()));
    // like Google: the limit follows speed and GPS accuracy (≈30 m in town … 60 m on highways),
    // two fixes in a row that keep moving away, at most one try every 8 s
    const spd = p.speed || 0, thr = Math.max(30, Math.min(60, 22 + spd * 1.6), (p.acc || 10) * 1.5);
    const away = t.offTrack > thr && t.offTrack >= (t.offPrev || 0) - 3;
    t.offPrev = t.offTrack;
    if (t.canReroute && away) t.offN = (t.offN || 0) + 1; else t.offN = 0;
    if (t.canReroute && t.offN >= 2 && !t.rerouting && Date.now() - (t.lastReroute || 0) > 8000) this.reroute();

    if (kind && t.lastKind === 'road' && kind !== 'road' && t.offTrack < 150) {
      navigator.vibrate && navigator.vibrate([150, 80, 150]);
      UI.toast(S.rec.status === 'recording'
        ? '🏜️ دخلت الطريق غير المعبّد — التسجيل يعمل'
        : '🏜️ بداية غير المعبّد — اضغط ● لتسجيل مسارك', 6000);
      Voice.onUnpaved();
    }
    if (kind) t.lastKind = kind;

    const arriveR = Math.max(20, Math.min(p.acc, 60));
    if (!this.arrived && t.finalDist <= arriveR) {
      this.arrived = true;
      $('#guide').classList.add('arrived');
      navigator.vibrate && navigator.vibrate([250, 120, 250, 120, 400]);
      Voice.onArrive(t);
      Arrive.show(t);
    } else if (this.arrived && t.finalDist > arriveR * 3) {
      this.arrived = false;
      $('#guide').classList.remove('arrived');
      Arrive.hide();
    }
    Voice.tick(t);
    MapView.renderGuide();
  },

  /** Time to arrival (ms). Planned routes: the router's typical speed of each road piece
   *  still ahead (not how fast you happen to be going this second). Otherwise: your average
   *  moving speed over the last minutes. */
  /** Seconds from the route start to distance `a` along it (time profile). */
  tAt(t, a) {
    const cum = t.cum, tc = t.tcum; a = Math.max(0, Math.min(a, cum[cum.length - 1]));
    let lo = 0, hi = cum.length - 1;
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (cum[mid] <= a) lo = mid; else hi = mid; }
    const f = cum[hi] > cum[lo] ? (a - cum[lo]) / (cum[hi] - cum[lo]) : 0;
    return tc[lo] + f * (tc[hi] - tc[lo]);
  },
  etaMs(t) {
    if (t.tcum && t.cum && t.along != null) {
      const cum = t.cum, tc = t.tcum, a = Math.max(0, Math.min(t.along, cum[cum.length - 1]));
      let lo = 0, hi = cum.length - 1;
      while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (cum[mid] <= a) lo = mid; else hi = mid; }
      const f = cum[hi] > cum[lo] ? (a - cum[lo]) / (cum[hi] - cum[lo]) : 0;
      let sec = tc[tc.length - 1] - (tc[lo] + f * (tc[hi] - tc[lo]));
      if (t.offTrack > 80) sec += t.offTrack / (OFFROAD_KMH / 3.6);
      return Math.max(0, sec * 1000);
    }
    if (t.isPlan && t.remaining != null) {                                      // older saved plans
      const plan = S.lastPlan; const tot = t.cum && t.cum[t.cum.length - 1];
      if (plan && plan.durationS && tot) return plan.durationS * (t.remaining / tot) * 1000;
    }
    const v = S.avgV != null && S.avgV > 1 ? S.avgV : (S.pos && S.pos.speed > 1 ? S.pos.speed : null);
    return v ? t.remaining / v * 1000 : null;
  },

  /** Paint the navigation banner (top) and summary card (bottom). */
  render() {
    const t = S.target;
    if (!t) return;
    const banner = $('#guide'), nextEl = $('#guide-next'), noteEl = $('#guide-note');
    setTxt($('#guide-name'), (t.isPlan ? '🚗 ' : t.mode === 'track' ? '〰 ' : '◉ ') + t.name);
    if (!S.pos || t.dist == null) {
      setTxt(nextEl, 'بانتظار إشارة GPS…');
      setTxt($('#guide-dist'), '--');
      return;
    }
    const kind = this.currentKind();
    // banner colour (green = paved, sand = unpaved) changes only after the kind holds for
    // two updates in a row, so a single odd reading can't make it blink
    const want = !t.isPlan || kind !== 'road';
    if (t._offPend === want || banner.classList.contains('off') === want) banner.classList.toggle('off', want);
    t._offPend = want;

    // Banner text: next turn (planned routes) or a plain direction.
    let text;
    const nx = t.steps && t.steps.find(s => s.along > t.along - 20);   // keep a step visible until ~20 m past it
    const manEl = $('#guide-man'), arrEl = $('#guide-arrow'), roadEl = $('#guide-road'), thenEl = $('#guide-then');
    banner.classList.toggle('plan', !!nx);
    if (nx) {
      // Google: manoeuvre icon + distance (big) + road name; «ثم ↱» when the next one is close
      const d = nx.along - t.along;
      text = d < 40 ? X('الآن', 'Now') : fmtDist(d);
      const k = nx.m ? (nx.m.type + '|' + (nx.m.modifier || '')) : (nx.sp || '');
      if (manEl._k !== k) { manEl.innerHTML = manIcon(nx); manEl._k = k; }
      manEl.removeAttribute('hidden'); arrEl.style.display = 'none';
      const nm = nx.nm && nx.m && nx.m.type !== 'arrive' ? nx.nm : '';
      setTxt(roadEl, nm || stepLabel(nx, LG.ui, false));
      const i = t.steps.indexOf(nx), n2 = t.steps[i + 1];
      if (n2 && n2.along - nx.along < 500 && d < 1500) {
        const k2 = n2.m ? (n2.m.type + '|' + (n2.m.modifier || '')) : (n2.sp || '');
        const ic = $('#guide-then-ic'); if (ic._k !== k2) { ic.innerHTML = manIcon(n2); ic._k = k2; }
        thenEl.hidden = false;
      } else thenEl.hidden = true;
      setTxt(nextEl, text);
      JView.update(nx, d, t.steps[i - 1]);
    } else {
      manEl.setAttribute('hidden', ''); arrEl.style.display = ''; thenEl.hidden = true; setTxt(roadEl, '');
      JView.update(null);
    }
    if (nx) {
      // (text already set)
    } else if (t.mode === 'track') {
      text = X(`اتبع المسار — اتجه ${cardinal(t.brg)}`, `Follow the track — head ${cardinal(t.brg)}`);
    } else {
      text = X(`اتجه ${cardinal(t.brg)} — ${fmtDist(t.dist)}`, `Head ${cardinal(t.brg)} — ${fmtDist(t.dist)}`);
    }
    if (!nx) setTxt(nextEl, text);

    // Bottom card (Google): time left big and green; distance · arrival time under it.
    const ms = this.etaMs(t);
    if (ms != null) {
      const at = new Date(Date.now() + ms);
      setTxt($('#guide-dist'), fmtDurShort(ms));
      setTxt($('#guide-eta'), `${fmtDist(t.remaining)} · وصول ${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`);
    } else { setTxt($('#guide-dist'), fmtDist(t.remaining)); setTxt($('#guide-eta'), ''); }
    $('#guide-bottom').classList.toggle('plan', !!t.isPlan);
    { const de = $('#guide-dest'), nm = (t.name || '').trim(); if (de) { de.hidden = !nm; setTxt(de, nm ? '📍 ' + nm : ''); } }   // where you are going
    // next stop (several destinations): «📍 المحطة التالية: X · 12 د · 7 كم»
    const ns = (t.stops || []).find(x => x.along > (t.along || 0) + 20), sEl = $('#guide-stop');
    if (sEl) {
      if (ns) {
        const sec = t.tcum ? this.tAt(t, ns.along) - this.tAt(t, t.along || 0) : null;
        setTxt(sEl, `📍 ${X('المحطة التالية', 'Next stop')}: ${ns.name}${sec != null ? ' · ' + fmtDurShort(sec * 1000) : ''} · ${fmtDist(ns.along - (t.along || 0))}`);
        sEl.hidden = false;
      } else sEl.hidden = true;
    }
    setTxt($('#guide-brg'), `${Math.round(t.brg)}°`);
    setTxt($('#guide-card'), X(cardinal(t.brg, 'ar'), cardinal(t.brg, 'en').toUpperCase()));

    // Arrow: relative to where the phone/vehicle points when heading is known.
    const rel = S.heading != null ? angleDiff(t.brg, S.heading) : t.brg;
    $('#guide-arrow').style.transform = `rotate(${rel}deg)`;
    const off = t.mode === 'track' && t.offTrack > 80;
    if (off && t.canReroute) { setTxt(noteEl, X('🔄 جارٍ إعادة حساب المسار…', '🔄 Recalculating…')); noteEl.classList.add('warn'); }
    else setTxt(noteEl, off ? `${X('⚠️ خارج المسار بـ ', '⚠️ Off route by ')}${fmtDist(t.offTrack)}`
      : (S.heading == null ? 'السهم بالنسبة للشمال — تحرّك أو فعّل البوصلة' : ''));
    if (!(off && t.canReroute)) noteEl.classList.toggle('warn', off);
    const spdEl = $('#guide-spd');
    if (spdEl) {
      // steady number: light smoothing, and the text only changes when the value does
      const k = S.pos && S.pos.speed != null ? S.pos.speed * 3.6 : null;
      if (k == null) { if (Date.now() - (this._spdT || 0) > 5000) this._spd = null; }
      else this._spdT = Date.now(), this._spd = this._spd == null || Math.abs(k - this._spd) > 25 ? k : this._spd + 0.5 * (k - this._spd);
      const txt = this._spd == null ? '--' : String(this._spd < 2 ? 0 : Math.round(this._spd));
      if (spdEl.textContent !== txt) spdEl.textContent = txt;
    }

    const kindEl = $('#guide-kind');
    if (kind) {
      setTxt(kindEl, kind === 'road' ? 'معبّد' : kind === 'offroad' ? 'غير معبّد · مسار محفوظ' : 'غير معبّد · مباشر');
      kindEl.classList.toggle('off', kind !== 'road');
      kindEl.hidden = false;
    } else kindEl.hidden = true;
  }
};

/* =====================================================================
 * §10j SYGIC-STYLE GUIDANCE EXTRAS — signpost (exit + destination), a bar that shrinks
 * to the turn, lane assist and a drawn 3D junction view before exits / forks /
 * roundabouts / U-turns. All drawn here (SVG) — no images, works offline. The pieces
 * live inside the guide card, so they follow it: full width on top of a phone, the
 * top-left panel on a car screen of any size.
 * ===================================================================== */
const JView = {
  LANE_A: { 'straight': 0, 'none': 0, 'slight right': 40, 'right': 90, 'sharp right': 135, 'uturn': -180,
            'slight left': -40, 'left': -90, 'sharp left': -135, 'merge to right': 30, 'merge to left': -30 },
  _k: '', _lk: '',

  /** Which picture fits this step (null = none). */
  scene(st) {
    const m = st && st.m; if (!m) return null;
    const mod = m.modifier || '', type = m.type || '';
    const side = /left/.test(mod) ? 'L' : 'R';
    if (/roundabout|rotary/.test(type)) return { k: 'round', side, exit: m.exit || 1, mod };
    if (mod === 'uturn') return { k: 'uturn', side: 'L' };
    if (type === 'off ramp' || (type === 'turn' && /slight/.test(mod) && st.x && st.x.mw)) return { k: 'exit', side };
    if (type === 'fork') return { k: 'fork', side };
    if (type === 'on ramp' && /slight|right|left/.test(mod)) return { k: 'exit', side };
    if (/^(turn|end of road|new name|continue|merge|on ramp|notification)$/.test(type) && /right|left/.test(mod))
      return { k: 'turn', side, v: /sharp/.test(mod) ? 'sharp' : /slight/.test(mod) ? 'slight' : 'norm' };
    return null;
  },

  /** Lanes: from OSM, or a likely guess for exits / forks («أقصى اليمين»). */
  lanes(st, sc) {
    if (st.x && st.x.ln) return st.x.ln;
    if (!sc || (sc.k !== 'exit' && sc.k !== 'fork')) return null;
    const turn = sc.side === 'R' ? 'slight right' : 'slight left';
    const l = [['straight', 0], ['straight', 0], ['straight', 0]];
    if (sc.k === 'fork') { l[sc.side === 'R' ? 2 : 0] = [turn, 1]; l[1] = ['straight;' + turn, 1]; }
    else l[sc.side === 'R' ? 2 : 0] = [turn, 1];
    return l;
  },

  laneSvg(ind, on) {
    const arrows = ind.split(';').map(x => this.LANE_A[x] != null ? this.LANE_A[x] : 0);
    const c = on ? '#fff' : 'rgba(255,255,255,.38)';
    let g = '';
    for (const a of arrows) {
      if (Math.abs(a) >= 180) { g += `<path d="M30 44 V22 A9 9 0 0 0 12 22 V30" fill="none" stroke="${c}" stroke-width="6" stroke-linecap="round"/><polygon points="12,38 5,27 19,27" fill="${c}"/>`; continue; }
      const r = a * Math.PI / 180, ex = 24 + Math.sin(r) * 16, ey = 24 - Math.cos(r) * 16;
      const ux = Math.sin(r), uy = -Math.cos(r), nx = -uy, ny = ux, hx = ex + ux * 7, hy = ey + uy * 7;
      g += `<path d="M24 46 V28 L${ex.toFixed(1)} ${ey.toFixed(1)}" fill="none" stroke="${c}" stroke-width="6" stroke-linecap="round" stroke-linejoin="round"/>` +
           `<polygon points="${hx.toFixed(1)},${hy.toFixed(1)} ${(ex - ux * 2 + nx * 8).toFixed(1)},${(ey - uy * 2 + ny * 8).toFixed(1)} ${(ex - ux * 2 - nx * 8).toFixed(1)},${(ey - uy * 2 - ny * 8).toFixed(1)}" fill="${c}"/>`;
    }
    return `<svg viewBox="0 0 48 48" class="${on ? 'on' : ''}">${g}</svg>`;
  },

  /** The drawn junction: sky, ground, the road in perspective, the way to take in blue
   *  with a white arrow, a green sign with the destination, a distance chip. */
  jvSvg(sc, st, night) {
    const sky = night ? '#0d1b2e' : '#8ec1ea', sky2 = night ? '#1b2f4a' : '#cfe6f7', gnd = night ? '#2a2a24' : '#d9c79c';
    const road = night ? '#3a3f47' : '#5a6068', blue = '#1a73e8', W = '#fff';
    let body = '';
    if (sc.k === 'exit' || sc.k === 'fork') {
      const main = sc.k === 'fork' ? `<polygon points="30,170 128,62 150,62 168,170" fill="${road}"/>` : `<polygon points="10,170 124,62 168,62 206,170" fill="${road}"/>`;
      const br = sc.k === 'fork' ? `<polygon points="182,170 160,62 182,62 300,150 300,170" fill="${blue}"/>`
                                 : `<polygon points="214,170 172,62 186,62 300,128 300,170" fill="${road}"/><polygon points="226,170 178,72 210,84 290,170" fill="${blue}"/>`;
      body = main + br +
        (sc.k === 'fork' ? '' : `<line x1="72" y1="170" x2="138" y2="62" stroke="${W}" stroke-width="2" stroke-dasharray="12 10"/><line x1="140" y1="170" x2="150" y2="62" stroke="${W}" stroke-width="2" stroke-dasharray="12 10"/>`) +
        `<line x1="207" y1="170" x2="170" y2="62" stroke="${W}" stroke-width="3"/>` +
        `<path d="M${sc.k === 'fork' ? 232 : 250} 160 L${sc.k === 'fork' ? 214 : 226} 116 L${sc.k === 'fork' ? 238 : 252} 104" fill="none" stroke="${W}" stroke-width="9" stroke-linecap="round" stroke-linejoin="round"/>` +
        `<polygon points="${sc.k === 'fork' ? '250,98 230,96 240,114' : '264,98 244,96 254,114'}" fill="${W}"/>`;
    } else if (sc.k === 'turn') {
      // a city junction in perspective: curbs, lane marks, the cross road, low buildings on
      // the horizon, and the way to take as a blue ribbon with a white arrow (drawn for a
      // right turn, mirrored for left)
      const kerb = night ? '#55595f' : '#c9c3b5', mark = night ? '#d8d8d8' : '#fff', bld = night ? '#1d2a3a' : '#a9bccf', bld2 = night ? '#243447' : '#bccbd9';
      body = `<rect x="0" y="40" width="34" height="22" fill="${bld}"/><rect x="30" y="30" width="22" height="32" fill="${bld2}"/><rect x="56" y="44" width="40" height="18" fill="${bld}"/>` +
        `<rect x="204" y="38" width="30" height="24" fill="${bld2}"/><rect x="236" y="28" width="20" height="34" fill="${bld}"/><rect x="260" y="42" width="40" height="20" fill="${bld2}"/>`;
      const roadA = 'M30 170 L120 104 L180 104 L270 170 Z';                                // the road you are on
      if (sc.v === 'norm') {
        body += `<path d="M0 104 L0 76 L300 76 L300 104 Z M30 170 L120 104 L180 104 L270 170 Z" fill="${kerb}" stroke="${kerb}" stroke-width="7" stroke-linejoin="round"/>` +
          `<path d="M0 101 L0 79 L300 79 L300 101 L184 101 Q178 101 182 106 L266 170 L34 170 L118 106 Q122 101 116 101 Z" fill="${road}"/>` +
          `<line x1="0" y1="90" x2="104" y2="90" stroke="${mark}" stroke-width="1.6" stroke-dasharray="10 9"/><line x1="196" y1="90" x2="300" y2="90" stroke="${mark}" stroke-width="1.6" stroke-dasharray="10 9"/>` +
          `<line x1="150" y1="170" x2="150" y2="110" stroke="${mark}" stroke-width="2.4" stroke-dasharray="13 10"/>` +
          `<line x1="122" y1="108" x2="178" y2="108" stroke="${mark}" stroke-width="3"/>`;
        const P = 'M208 172 L184 120 Q174 92 206 91 L270 91';
        body += `<path d="${P}" fill="none" stroke="#0b4fb3" stroke-width="27" stroke-linejoin="round"/><path d="${P}" fill="none" stroke="${blue}" stroke-width="22" stroke-linejoin="round"/>` +
          `<polygon points="298,91 268,73 268,109" fill="#0b4fb3"/><polygon points="294,91 270,76 270,106" fill="${blue}"/>` +
          `<path d="M207 165 L185 121 Q176 94 207 93 L268 93" fill="none" stroke="${W}" stroke-width="6.5" stroke-linecap="round" stroke-linejoin="round"/><polygon points="287,93 266,81 266,105" fill="${W}"/>`;
      } else if (sc.v === 'slight') {
        body += `<path d="${roadA} M150 104 L162 62 L182 62 L196 104 Z M176 112 L262 62 L292 62 L214 122 Z" fill="${kerb}" stroke="${kerb}" stroke-width="7" stroke-linejoin="round"/>` +
          `<path d="M34 170 L130 100 L158 62 L180 62 L196 100 L266 170 Z M182 110 L264 64 L288 64 L214 124 Z" fill="${road}"/>` +
          `<line x1="150" y1="170" x2="166" y2="66" stroke="${mark}" stroke-width="2.2" stroke-dasharray="13 10"/>`;
        const P = 'M212 172 L194 128 Q188 110 210 98 L268 66';
        body += `<path d="${P}" fill="none" stroke="#0b4fb3" stroke-width="25" stroke-linejoin="round"/><path d="${P}" fill="none" stroke="${blue}" stroke-width="20" stroke-linejoin="round"/>` +
          `<path d="M210 166 L195 128 Q190 112 211 101 L262 72" fill="none" stroke="${W}" stroke-width="6" stroke-linecap="round" stroke-linejoin="round"/><polygon points="281,62 256,66 268,86" fill="${W}"/>`;
      } else {                                                                               // sharp: back and to the side
        body += `<path d="${roadA} M150 104 L160 62 L176 62 L186 104 Z M184 112 L300 126 L300 160 L214 128 Z" fill="${kerb}" stroke="${kerb}" stroke-width="7" stroke-linejoin="round"/>` +
          `<path d="M34 170 L124 102 L156 62 L178 62 L188 102 L266 170 Z M186 114 L300 129 L300 156 L216 126 Z" fill="${road}"/>` +
          `<line x1="150" y1="170" x2="164" y2="66" stroke="${mark}" stroke-width="2.2" stroke-dasharray="13 10"/>`;
        const P = 'M200 172 L180 120 Q170 92 196 100 L286 140';
        body += `<path d="${P}" fill="none" stroke="#0b4fb3" stroke-width="25" stroke-linejoin="round"/><path d="${P}" fill="none" stroke="${blue}" stroke-width="20" stroke-linejoin="round"/>` +
          `<path d="M199 165 L181 121 Q174 99 197 106 L272 138" fill="none" stroke="${W}" stroke-width="6" stroke-linecap="round" stroke-linejoin="round"/><polygon points="292,146 266,128 262,150" fill="${W}"/>`;
      }
    } else if (sc.k === 'round') {
      const n = Math.min(Math.max(+sc.exit || 1, 1), 4);
      body = `<polygon points="100,170 136,112 164,112 200,170" fill="${road}"/><ellipse cx="150" cy="92" rx="96" ry="28" fill="${road}"/><ellipse cx="150" cy="92" rx="52" ry="13" fill="${night ? '#2f5a2a' : '#7cb35c'}"/>` +
        `<polygon points="30,96 0,104 0,88 40,84" fill="${road}"/><polygon points="270,96 300,104 300,88 260,84" fill="${road}"/><polygon points="140,66 136,40 164,40 160,66" fill="${road}"/>`;
      const ex = n === 1 ? 'M164 150 Q190 110 232 104 L300 98' : n === 2 ? 'M162 150 Q176 112 200 100 Q190 76 156 66 L152 42' : 'M160 150 Q186 112 230 96 Q240 74 150 68 Q70 70 60 88 L0 96';
      body += `<path d="${ex}" fill="none" stroke="${blue}" stroke-width="14" stroke-linecap="round" stroke-linejoin="round"/><path d="${ex}" fill="none" stroke="${W}" stroke-width="4" stroke-linecap="round" stroke-linejoin="round" stroke-dasharray="2 9"/>` +
        `<circle cx="${n === 1 ? 292 : n === 2 ? 152 : 6}" cy="${n === 1 ? 98 : n === 2 ? 44 : 96}" r="7" fill="${W}"/>` +
        `<rect x="132" y="80" width="36" height="24" rx="12" fill="${W}"/><text x="150" y="97" text-anchor="middle" font-size="15" font-weight="800" fill="${blue}">${n}</text>`;
    } else if (sc.k === 'uturn') {
      body = `<polygon points="20,170 128,62 172,62 280,170" fill="${road}"/><polygon points="146,170 149,62 151,62 154,170" fill="${night ? '#bbb' : '#e8e8e8'}"/>` +
        `<path d="M200 170 L170 88 Q150 62 132 88 L100 170" fill="none" stroke="${blue}" stroke-width="24" stroke-linejoin="round"/>` +
        `<path d="M196 158 L170 92 Q150 70 134 92 L112 148" fill="none" stroke="${W}" stroke-width="8" stroke-linecap="round" stroke-linejoin="round"/><polygon points="106,164 100,140 122,146" fill="${W}"/>`;
    }
    const dst = (st.x && st.x.dst) || (st.m && st.m.type !== 'arrive' ? st.nm : '') || '';
    const sx = sc.side === 'R' ? 178 : 8;
    const sign = dst ? `<g><rect x="${sx}" y="18" width="114" height="32" rx="5" fill="#0b6e3d" stroke="#fff" stroke-width="2"/><text x="${sx + 57}" y="39" text-anchor="middle" font-size="14" font-weight="700" fill="#fff">${escapeHtml(dst.length > 16 ? dst.slice(0, 15) + '…' : dst)}</text></g>` : '';
    const mirror = sc.side === 'L' && sc.k !== 'round' && sc.k !== 'uturn' ? ' transform="translate(300 0) scale(-1 1)"' : '';
    return `<svg viewBox="0 0 300 170" preserveAspectRatio="xMidYMid slice"><defs><linearGradient id="jvs${night ? 'n' : 'd'}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${sky}"/><stop offset="1" stop-color="${sky2}"/></linearGradient></defs>` +
      `<rect width="300" height="62" fill="url(#jvs${night ? 'n' : 'd'})"/><rect y="62" width="300" height="108" fill="${gnd}"/><g${mirror}>${body}</g>${sign}<g class="jv-d"><rect x="${sc.side === 'R' ? 8 : 222}" y="122" width="70" height="26" rx="13" fill="rgba(0,0,0,.6)"/><text id="jv-dist" x="${sc.side === 'R' ? 43 : 257}" y="140" text-anchor="middle" font-size="14" font-weight="700" fill="#fff"></text></g></svg>`;
  },

  /* ---- Garmin-style view: an overhead gantry with a sign over each group of lanes, every lane
   * drawn on the road (the ones to take lit blue, with arrows) and a distance bar. Works from the
   * lane list (OSM via the router, or the guess above), so it covers exits, splits into 2 or 3,
   * left exits, signal junctions with a U-turn lane on the far left, tunnels and tolls. ---- */
  laneDir(ind, want) {
    const a = ind.split(';'), cls = s => /uturn/.test(s) ? 'U' : /left/.test(s) ? 'L' : /right/.test(s) ? 'R' : 'S';
    const c = a.map(cls);
    return want && c.includes(want) ? want : c[0];
  },
  gvSvg(st, lanes, night, d) {
    const W = 360, BY = 210, HY = 88, n = lanes.length, bx0 = 26, bw = 308, w = bw / n;
    const mod = (st.m && st.m.modifier) || '', want = /uturn/.test(mod) ? 'U' : /left/.test(mod) ? 'L' : /right/.test(mod) ? 'R' : 'S';
    const x = st.x || {};
    const merge = st.m && st.m.type === 'merge';
    const L = lanes.map((l, i) => { const a = this.laneDir(l[0], l[1] ? want : null); return { i, on: !!l[1], ind: l[0], a, g: merge ? 'S' : a, b0: bx0 + i * w, b1: bx0 + (i + 1) * w }; });
    // groups of neighbouring lanes going the same way
    const G = []; for (const l of L) { const last = G[G.length - 1]; if (last && last.g === l.g && last.on === l.on) last.ls.push(l); else G.push({ g: l.g, on: l.on, ls: [l] }); }
    const tops = { S: [180, 94, 7], L: [92, 112, 10], R: [268, 112, 10], U: [40, 150, 14] };
    const cnt = {}; G.forEach(g => { cnt[g.g] = (cnt[g.g] || 0) + g.ls.length; });
    const used = {}, bc = {};
    for (const l of L) { bc[l.g] = bc[l.g] || []; bc[l.g].push((l.b0 + l.b1) / 2); }
    for (const l of L) {
      const [cx0, ty, tw] = tops[l.g], k = used[l.g] = (used[l.g] || 0) + 1, m = cnt[l.g];
      const mid = bc[l.g].reduce((a, b) => a + b, 0) / bc[l.g].length, cx = cx0 + (mid - 180) * (l.g === 'S' ? 0.12 : 0.05);
      l.t0 = cx + (k - 1 - m / 2) * tw; l.t1 = l.t0 + tw; l.ty = ty;
    }
    // a lane edge: straight lines for the road ahead, a smooth S-curve where lanes leave
    const edge = (b, t, ty, g, rev) => g === 'S' ? (rev ? `L${b.toFixed(1)} ${BY}` : `M${b.toFixed(1)} ${BY} L${t.toFixed(1)} ${ty}`)
      : (rev ? `C${t.toFixed(1)} ${(ty + (BY - ty) * 0.38).toFixed(1)} ${b.toFixed(1)} ${(ty + (BY - ty) * 0.6).toFixed(1)} ${b.toFixed(1)} ${BY}`
             : `M${b.toFixed(1)} ${BY} C${b.toFixed(1)} ${(ty + (BY - ty) * 0.6).toFixed(1)} ${t.toFixed(1)} ${(ty + (BY - ty) * 0.38).toFixed(1)} ${t.toFixed(1)} ${ty}`);
    const sky = night ? '#0c1828' : '#86bdea', sky2 = night ? '#1c3150' : '#d7ecfa', gnd = night ? '#2b2a22' : '#d8c596', asp = night ? '#3a3f46' : '#555b63', blue = '#2f7fe0';
    let s = `<defs><linearGradient id="gvs${night ? 'n' : 'd'}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${sky}"/><stop offset="1" stop-color="${sky2}"/></linearGradient></defs>` +
      `<rect width="${W}" height="${HY}" fill="url(#gvs${night ? 'n' : 'd'})"/><rect y="${HY}" width="${W}" height="${BY - HY}" fill="${gnd}"/>`;
    // palms and lamp posts on the shoulders (the Gulf roadside)
    const palm = (px, py, sc) => `<g transform="translate(${px} ${py}) scale(${sc})"><rect x="-1.5" y="-26" width="3" height="26" fill="${night ? '#4a3b2a' : '#8a6a44'}"/><path d="M0 -26 q-12 -2 -18 6 M0 -26 q12 -2 18 6 M0 -26 q-6 -9 -15 -9 M0 -26 q6 -9 15 -9 M0 -26 q0 -10 2 -14" stroke="${night ? '#2f5a2a' : '#3f7d2e'}" stroke-width="4" fill="none" stroke-linecap="round"/></g>`;
    s += palm(14, 120, 0.9) + palm(46, 100, 0.6) + palm(346, 126, 0.9) + palm(318, 102, 0.6);
    // the road: every lane from the bottom to where it goes
    const kerb = night ? '#6b6f74' : '#c9c3b5';
    s += `<path d="${edge(L[0].b0 - 4, L[0].t0 - 2, L[0].ty, L[0].g)} L${(L[n - 1].t1 + 2).toFixed(1)} ${L[n - 1].ty} ${edge(L[n - 1].b1 + 4, L[n - 1].t1 + 2, L[n - 1].ty, L[n - 1].g, true)} Z" fill="${kerb}"/>`;
    for (const l of L) s += `<path d="${edge(l.b0, l.t0, l.ty, l.g)} L${l.t1.toFixed(1)} ${l.ty} ${edge(l.b1, l.t1, l.ty, l.g, true)} Z" fill="${l.on ? blue : asp}"/>`;
    for (let i = 1; i < n; i++) {                       // lane lines: dashed inside a group, solid between groups
      const a = L[i - 1], b = L[i], same = a.g === b.g;
      s += `<path d="${edge(b.b0, same ? b.t0 : (a.t1 + b.t0) / 2, same ? b.ty : Math.max(a.ty, b.ty), b.g)}" stroke="#fff" stroke-width="${same ? 2 : 3.2}" fill="none"${same ? ' stroke-dasharray="11 9"' : ''}/>`;
    }
    s += `<path d="${edge(L[0].b0, L[0].t0, L[0].ty, L[0].g)}" stroke="#fff" stroke-width="2.4" fill="none"/><path d="${edge(L[n - 1].b1, L[n - 1].t1, L[n - 1].ty, L[n - 1].g)}" stroke="#fff" stroke-width="2.4" fill="none"/>`;
    if (x.tun) { const g = L.filter(l => l.g === 'S'); if (g.length) { const a = g[0].t0 - 10, b = g[g.length - 1].t1 + 10; s += `<path d="M${a} ${HY + 8} L${a} ${HY - 10} Q${(a + b) / 2} ${HY - 26} ${b} ${HY - 10} L${b} ${HY + 8} Z" fill="#2a2a2a" stroke="#888" stroke-width="3"/>`; } }
    // lane arrows painted on the road
    const AR = { S: 'M0 8 V-6 M-5 -1 L0 -7 L5 -1', R: 'M-2 8 V0 Q-2 -5 4 -5 M1 -9 L6 -5 L1 -1', L: 'M2 8 V0 Q2 -5 -4 -5 M-1 -9 L-6 -5 L-1 -1', U: 'M4 8 V-2 Q4 -8 -1 -8 Q-6 -8 -6 -2 V3 M-10 -1 L-6 4 L-2 -1' };
    for (const l of L) s += `<path transform="translate(${((l.b0 + l.b1) / 2).toFixed(1)} 176) scale(1.4)" d="${AR[l.a]}" stroke="${l.on ? '#fff' : 'rgba(255,255,255,.75)'}" stroke-width="2.4" fill="none" stroke-linecap="round" stroke-linejoin="round"/>`;
    // the gantry with one sign per group
    s += `<rect x="8" y="12" width="4" height="${HY + 6}" fill="#8a9099"/><rect x="${W - 12}" y="12" width="4" height="${HY + 6}" fill="#8a9099"/><rect x="8" y="12" width="${W - 16}" height="4" fill="#8a9099"/><rect x="8" y="76" width="${W - 16}" height="3" fill="#8a9099"/>`;
    const glyph = { S: '↑', R: '↗', L: '↖', U: '↶' }, def = { S: X('متابعة', 'Ahead'), R: X('يميناً', 'Right'), L: X('يساراً', 'Left'), U: X('للخلف', 'U-turn') };
    const pn = x.pn || null;
    G.forEach((g, gi) => {
      const a = g.ls[0].b0, b = g.ls[g.ls.length - 1].b1;
      let p0 = 16 + (a - bx0) / bw * (W - 32) + 2, p1 = 16 + (b - bx0) / bw * (W - 32) - 2;
      if (p1 - p0 < 46) { const c = (p0 + p1) / 2; p0 = c - 23; p1 = c + 23; }
      const pw = p1 - p0;
      let lab = pn && pn[gi] != null ? pn[gi] : g.on ? (x.dst || st.nm || def[g.g]) : def[g.g];
      const fs = Math.max(9, Math.min(13, pw / Math.max(4, lab.length) * 1.7));
      const maxc = Math.floor(pw / (fs * 0.55)); if (lab.length > maxc) lab = lab.slice(0, maxc - 1) + '…';
      s += `<rect x="${p0.toFixed(1)}" y="20" width="${pw.toFixed(1)}" height="52" rx="4" fill="${night ? '#174f2e' : '#1f6f3f'}" stroke="${g.on ? '#ffd400' : '#fff'}" stroke-width="${g.on ? 3 : 1.5}"/>`;
      if (g.on && x.ex && pw > 60) s += `<rect x="${(p0 + 5).toFixed(1)}" y="24" width="38" height="14" rx="3" fill="#ffd400"/><text x="${(p0 + 24).toFixed(1)}" y="35" text-anchor="middle" font-size="10" font-weight="800" fill="#2b2300">${escapeHtml(X('مخرج ', 'Exit ') + x.ex)}</text>`;
      if (g.on && x.ref && pw > 100) s += `<rect x="${(p1 - 30).toFixed(1)}" y="24" width="25" height="14" rx="3" fill="#fff"/><text x="${(p1 - 17.5).toFixed(1)}" y="35" text-anchor="middle" font-size="10" font-weight="800" fill="#1f6f3f">${escapeHtml(x.ref)}</text>`;
      s += `<text x="${((p0 + p1) / 2).toFixed(1)}" y="${g.on && (x.ex || x.ref) && pw > 60 ? 52 : 46}" text-anchor="middle" font-size="${fs.toFixed(1)}" font-weight="700" fill="#fff">${escapeHtml(lab)}</text>` +
        `<text x="${((p0 + p1) / 2).toFixed(1)}" y="67" text-anchor="middle" font-size="14" fill="#fff" direction="ltr">${g.ls.map(() => glyph[g.g]).join(' ')}</text>`;
    });
    if (x.toll) s += `<g><rect x="${W - 74}" y="96" width="56" height="24" rx="4" fill="#ffd400" stroke="#333"/><text x="${W - 46}" y="113" text-anchor="middle" font-size="11" font-weight="800" fill="#222">${X('بوابة رسوم', 'Toll')}</text></g>`;
    // distance bar
    const fr = Math.max(0, Math.min(1, (d || 0) / 800));
    // (kept inside the part every screen shape shows: phones crop the top and bottom a little)
    s += `<rect x="16" y="92" width="18" height="84" rx="5" fill="rgba(0,0,0,.5)"/><rect x="19" y="${(95 + 78 * (1 - fr)).toFixed(1)}" width="12" height="${(78 * fr).toFixed(1)}" rx="3" fill="#ffd400"/>` +
      `<rect x="38" y="150" width="66" height="24" rx="12" fill="rgba(0,0,0,.6)"/><text id="jv-dist" x="71" y="167" text-anchor="middle" font-size="13" font-weight="700" fill="#fff"></text>`;
    return `<svg viewBox="0 0 ${W} ${BY}" preserveAspectRatio="xMidYMid slice">${s}</svg>`;
  },

  update(st, d, prev) {
    const sign = $('#guide-sign'), bar = $('#guide-bar'), jv = $('#guide-jv'), ln = $('#guide-lanes');
    if (!sign) return;
    if (!st) { sign.hidden = bar.hidden = jv.hidden = ln.hidden = true; document.body.classList.remove('jv-on'); this._k = this._lk = ''; return; }
    const x = st.x || {};
    // 1. signpost: exit number (yellow) · road number · destination
    const ex = x.ex || ((/roundabout|rotary/.test(st.m && st.m.type || '') && st.m.exit) ? X('مخرج ', 'Exit ') + st.m.exit : '');
    setTxt($('#guide-ex'), x.ex ? X('مخرج ', 'Exit ') + x.ex : ex);
    setTxt($('#guide-ref'), x.ref || '');
    setTxt($('#guide-dst'), x.dst ? '➜ ' + x.dst : '');
    $('#guide-ex').hidden = !(x.ex || ex); $('#guide-ref').hidden = !x.ref;
    sign.hidden = !(x.ex || ex || x.ref || x.dst);
    // 2. the bar that shrinks to the turn (last 800 m)
    const span = Math.min(800, prev ? Math.max(150, st.along - prev.along) : 800);
    if (d <= span && d > 0) { bar.hidden = false; $('#guide-bar-i').style.width = Math.max(0, Math.min(100, d / span * 100)).toFixed(1) + '%'; }
    else bar.hidden = true;
    // 3. lanes + junction view, only when close (≤ 900 m) and not past it
    const on = d < 900 && d > -15;
    const sc = this.scene(st), lanes = on ? this.lanes(st, sc) : null;
    const lk = lanes ? lanes.map(l => l.join('')).join('|') : '';
    if (lk !== this._lk) { ln.innerHTML = lanes ? lanes.map(l => this.laneSvg(l[0], l[1])).join('') : ''; this._lk = lk; }
    ln.hidden = !lanes;
    const night = document.documentElement.classList.contains('night');
    const showJv = S.settings.jview === true && on && sc && d < 750 && window.innerHeight >= 330;   // picture is opt-in: the top bar is enough
    const gar = S.settings.jvStyle !== 'sygic' && sc && sc.k !== 'round' && (lanes || (st.x && st.x.ln) || sc.k === 'uturn');
    const gl = gar ? (lanes || (st.x && st.x.ln) || [['uturn', 1], ['left', 0], ['straight', 0], ['straight', 0]]) : null;
    const k = showJv ? JSON.stringify([sc, st.along, night, x.dst, gar, gar ? Math.round(d / 20) : 0]) : '';
    if (k !== this._k) { jv.innerHTML = showJv ? (gar ? this.gvSvg(st, gl, night, d) : this.jvSvg(sc, st, night)) : ''; this._k = k; }
    if (gar && showJv) ln.hidden = true;                                   // lanes are on the road in this view
    jv.hidden = !showJv;
    document.body.classList.toggle('jv-on', !!showJv);
    $('#guide').classList.toggle('jv-end', !!showJv && !lanes);
    if (showJv) {                                              // very short screen: never cover the bottom card
      const gb = $('#guide').getBoundingClientRect(), bb = $('#guide-bottom').getBoundingClientRect();
      if (bb.height && gb.bottom > bb.top - 6 && gb.left < bb.right && bb.left < gb.right) { jv.hidden = true; document.body.classList.remove('jv-on'); }
    }
    const gh = $('#guide').offsetHeight; if (gh && gh !== this._gh) { this._gh = gh; document.body.style.setProperty('--gh', gh + 'px'); }
    if (Date.now() - (this._lf || 0) > 700 || gh !== this._lfh) { this._lf = Date.now(); this._lfh = gh; requestAnimationFrame(() => LeftFit.run()); }
    if (showJv) { const t = $('#jv-dist'); if (t) setTxt(t, d < 40 ? X('الآن', 'Now') : fmtDist(d)); }
  }
};

/** Google-style manoeuvre icon (white, for the green card): a stem from below that bends
 *  by the turn angle and ends in an arrow; roundabouts get a ring; arrival a flag. */
function manIcon(st) {
  const m = (st && st.m) || {}, mod = m.modifier || '', type = m.type || '';
  if (st && (st.sp === 'arrive' || st.sp === 'stop') || type === 'arrive')
    return '<path d="M38 90 V14" class="mi-s"/><path d="M38 16 H76 L66 30 L76 44 H38 Z" class="mi-f"/>';
  const A = { 'straight': 0, 'slight right': 40, 'right': 90, 'sharp right': 135, 'uturn': -180, 'slight left': -40, 'left': -90, 'sharp left': -135 };
  let a = A[mod] != null ? A[mod] : 0;
  if (st && (st.sp === 'off' || st.sp === 'direct')) a = 0;
  const head = (x, y, deg) => {
    const r = deg * Math.PI / 180, ux = Math.sin(r), uy = -Math.cos(r), nx = -uy, ny = ux;
    const P = (px, py) => px.toFixed(1) + ',' + py.toFixed(1);
    return `<polygon class="mi-f" points="${P(x + ux * 14, y + uy * 14)} ${P(x - ux * 6 + nx * 16, y - uy * 6 + ny * 16)} ${P(x - ux * 6 - nx * 16, y - uy * 6 - ny * 16)}"/>`;
  };
  if (/roundabout|rotary/.test(type)) {
    const r = a * Math.PI / 180, ex = 50 + Math.sin(r) * 18, ey = 46 - Math.cos(r) * 18, tx = 50 + Math.sin(r) * 34, ty = 46 - Math.cos(r) * 34;
    return `<circle cx="50" cy="46" r="18" class="mi-s mi-thin"/><path d="M50 92 V64" class="mi-s"/><path d="M${ex.toFixed(1)} ${ey.toFixed(1)} L${tx.toFixed(1)} ${ty.toFixed(1)}" class="mi-s"/>` + head(tx, ty, a);
  }
  if (Math.abs(a) >= 180) {                                       // U-turn (to the left, driving on the right)
    return '<path d="M62 92 V42 A16 16 0 0 0 30 42 V60" class="mi-s"/>' + head(30, 62, 180);
  }
  const r = a * Math.PI / 180, L = Math.abs(a) > 100 ? 26 : 30;
  const sy = Math.abs(a) > 100 ? 44 : 50, ex = 50 + Math.sin(r) * L, ey = sy - Math.cos(r) * L;
  return `<path d="M50 92 V${sy} L${ex.toFixed(1)} ${ey.toFixed(1)}" class="mi-s"/>` + head(ex, ey, a);
}

/** Text of a plan step in 'ar' or 'en' (older saved plans keep their Arabic text). */
function stepLabel(st, lang, forVoice) {
  lang = lang || LG.ui;
  if (st.m) return Router.stepText({ maneuver: st.m, name: st.nm }, lang, forVoice);
  const nm = Voice.nm(st.to, lang);
  if (st.sp === 'off') return lang === 'en' ? 'Enter the unpaved section — follow the saved track' : 'ادخل غير المعبّد — اتبع المسار المحفوظ';
  if (st.sp === 'direct') return lang === 'en' ? 'End of the paved road — head straight to the destination' : 'نهاية الطريق المعبّد — اتجه مباشرة نحو الوجهة';
  if (st.sp === 'stop') return lang === 'en' ? 'Arrive at stop' + (st.to ? ': ' + st.to : '') : 'الوصول إلى المحطة: ' + (st.to || '');
  if (st.sp === 'arrive') return lang === 'en' ? 'Arrive' + (nm ? ' at ' + nm : ' at your destination') : 'الوصول إلى ' + (st.to || '');
  return st.text || '';
}

/* =====================================================================
 * §10a VOICE — spoken guidance (Web Speech API, works offline)
 * ---------------------------------------------------------------------
 * The voice language (ar/en) is independent of the app language. iOS only
 * allows speech after a user gesture, so the first tap unlocks it. Voices
 * come from the phone (iPhone: Settings → Accessibility → Spoken Content
 * → Voices). Output goes through whatever audio route is active, e.g. the
 * car's Bluetooth / CarPlay audio.
 * Announcements: route start, each turn (≈1 km, ≈300 m, "now"), entering
 * the unpaved part, off-route / back on route, remaining-distance
 * milestones, "destination is on your left/right", arrival.
 * ===================================================================== */
const Voice = {
  voices: [], warned: false, unlocked: false, lastText: '', lastLang: 'ar',

  supported() { return 'speechSynthesis' in window && 'SpeechSynthesisUtterance' in window; },

  init() {
    if (!this.supported()) return;
    const load = () => { this.voices = speechSynthesis.getVoices() || []; this.refreshUI(); };
    load();
    if (speechSynthesis.addEventListener) speechSynthesis.addEventListener('voiceschanged', load);
    const unlock = () => { this.unlock(); document.removeEventListener('pointerdown', unlock, true); };
    document.addEventListener('pointerdown', unlock, true);
  },

  /** A silent utterance inside a tap unlocks speech on iOS. */
  unlock() {
    if (this.unlocked || !this.supported()) return;
    this.unlocked = true;
    try { const u = new SpeechSynthesisUtterance(' '); u.volume = 0; speechSynthesis.speak(u); } catch (e) {}
    // iPhone: let the Google-voice player play later without a tap (unlocked by this tap)
    try { const a = this.netA || (this.netA = new Audio()); a.src = 'data:audio/mp3;base64,SUQzBAAAAAAAI1RTU0UAAAAPAAADTGF2ZjU4Ljc2LjEwMAAAAAAAAAAAAAAA//tQxAADB8AhSmxhIIEVCSiJrDCQBTcu3UrAIwUdkRgQbFAZC1CQEwTJ9mjRvBA4UOLD8nKVOWfh+UlK3z/177OXrfOdKl7pyn3Xf//WreyTRUoAWgBgkOAGbZHBgG1OF6zM82DWbZaUmMBptgQhGjsyYqc9ae9XFz280948NMBWInljyzsNRFLPWdnZGWrddDsjK1unuSrVN9jJsK8KuQtQCtMBjCEtImISdNKJOopIpBFpNSMbIHCSRpRR5iakjTiyzLhchUUBwCgyKiweBv/7UsQbg8isVNoMPMjAAAA0gAAABEVFGmgqK////9bP/6XCykxBTUUzLjEwMKqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq'; a.volume = 0; const pr = a.play(); if (pr && pr.catch) pr.catch(() => {}); } catch (e) {}
  },

  /** Best installed voice for 'ar' / 'en' (prefers ar-SA / en-US). */
  pick(lang) {
    const base = lang === 'en' ? 'en' : 'ar';
    const list = this.voices.filter(v => (v.lang || '').toLowerCase().replace('_', '-').startsWith(base));
    if (!list.length) return null;
    const pref = base === 'ar' ? ['ar-sa'] : ['en-us', 'en-gb'];
    for (const pl of pref) { const v = list.find(x => x.lang.toLowerCase().replace('_', '-') === pl); if (v) return v; }
    return list[0];
  },

  /** Speak `text`. urgent = interrupt what is being said (turn "now", off-route, arrival). */
  /** Which speech to use now: 'net' = Google's own voice over the internet (sounds exactly
   *  like Google Maps), 'device' = the phone/car speech engine. */
  engine() {
    const e = S.settings.voiceEngine || 'auto', online = navigator.onLine !== false;
    if (e === 'net') return online ? 'net' : 'device';
    if (e === 'device') return 'device';
    if (window.AndroidApp) {                                             // car: its own speech engine first (works offline);
      let info = ''; try { info = AndroidApp.ttsInfo ? AndroidApp.ttsInfo() : ''; } catch (e) {}   // Google's voice only if it can't speak Arabic
      return !info ? 'device' : (online ? 'net' : 'device');
    }
    return this.supported() ? 'device' : (online ? 'net' : 'device');
  },
  /** Google's voice: short MP3 pieces from Google's speech service, played in order. */
  netSay(text, lang, urgent) {
    const parts = [];
    String(text).replace(/([،,.!؟?:])\s+/g, '$1\n').split('\n').forEach(seg => {
      while (seg.length > 180) { const k = seg.lastIndexOf(' ', 180); parts.push(seg.slice(0, k > 40 ? k : 180)); seg = seg.slice(k > 40 ? k + 1 : 180); }
      if (seg.trim()) parts.push(seg);
    });
    if (urgent) { this.netQ = []; if (this.netA) { try { this.netA.pause(); } catch (e) {} } this.netBusy = false; }
    else if ((this.netQ || []).length > 2) return false;                  // don't pile up stale messages
    this.netQ = (this.netQ || []).concat(parts.map(t => ({ t, lang })));
    if (!this.netBusy) this.netNext();
    return true;
  },
  netNext() {
    const it = (this.netQ || []).shift();
    if (!it) { this.netBusy = false; return; }
    this.netBusy = true;
    const a = this.netA || (this.netA = new Audio());
    a.volume = Math.max(0.1, Math.min(1, +S.settings.voiceVol || 1));
    a.onended = () => this.netNext();
    a.onerror = () => { this.netBusy = false; this.netQ = []; this.netFail = (this.netFail || 0) + 1; this.say(it.t, { lang: it.lang, urgent: true, device: true }); };
    a.src = 'https://translate.google.com/translate_tts?ie=UTF-8&client=tw-ob&tl=' + (it.lang === 'en' ? 'en' : 'ar') + '&ttsspeed=' + (it.lang === 'en' ? '1' : '0.95') + '&q=' + encodeURIComponent(it.t);
    const pr = a.play(); if (pr && pr.catch) pr.catch(() => { if (a.onerror) a.onerror(); });
    clearTimeout(this.netT); this.netT = setTimeout(() => { if (this.netBusy && a.paused) this.netNext(); }, 12000);
  },

  say(text, opt = {}) {
    if (!text || (!S.settings.voiceOn && !opt.force)) return false;
    if (S.settings.voiceMode === 'alerts' && !opt.alert && !opt.force) return false;   // «التنبيهات فقط» (Google)
    const lang = opt.lang || S.settings.voiceLang || 'ar';
    this.lastText = text; this.lastLang = lang; this.lastAt = Date.now();
    if (!opt.device && this.engine() === 'net' && (this.netFail || 0) < 3) return this.netSay(this.clean(text, lang), lang, opt.urgent);
    if (!this.supported()) return false;
    if (!opt.urgent && speechSynthesis.pending) return false;           // do not pile up stale messages
    const u = new SpeechSynthesisUtterance(this.clean(text, lang));
    const v = this.pick(lang);
    if (v) u.voice = v;
    u.lang = v ? v.lang : (lang === 'en' ? 'en-US' : 'ar-SA');
    u.volume = Math.max(0.1, Math.min(1, +S.settings.voiceVol || 1));
    u.rate = lang === 'en' ? 1 : 0.9;
    if (!v && this.voices.length && !this.warned) {
      this.warned = true;
      UI.toast('لا يوجد صوت متاح على الجهاز للغة المختارة — من الآيفون: الإعدادات ← إمكانية الوصول ← المحتوى المنطوق ← الأصوات', 8000);
    }
    const go = () => { try { speechSynthesis.resume(); speechSynthesis.speak(u); } catch (e) {} };
    if (opt.urgent) { try { speechSynthesis.cancel(); } catch (e) {} setTimeout(go, 70); } else go();
    return true;
  },

  /** Why speech can't be heard on this device, in plain words ('' = should work). */
  problem() {
    if (this.engine() === 'net') return '';
    if (window.AndroidApp && AndroidApp.ttsInfo) { try { return AndroidApp.ttsInfo() || ''; } catch (e) { return ''; } }
    if (!this.supported()) return 'هذا المتصفح لا يدعم النطق';
    if (this.voices.length && !this.pick(S.settings.voiceLang)) return 'لا يوجد صوت عربي على الجهاز — الإعدادات ← إمكانية الوصول ← المحتوى المنطوق ← الأصوات ← العربية';
    return '';
  },

  repeat() { if (this.lastText) this.say(this.lastText, { lang: this.lastLang, urgent: true }); },

  /* ----- phrase helpers ----- */
  /** Spoken distance, rounded: "300 متر" / "1.5 كيلومتر" / "300 meters". */
  dist(m, lang) {
    const en = lang === 'en';
    if (m < 1000) {
      const r = m >= 100 ? Math.round(m / 50) * 50 : Math.max(10, Math.round(m / 10) * 10);
      return en ? `${r} meters` : this.arMeters(r);
    }
    if (en) { const k = Math.round(m / 100) / 10; return `${k} ${k === 1 ? 'kilometer' : 'kilometers'}`; }
    // Arabic, the way people say it: «كيلو ونص», «كيلوين», «ثلاثة كيلو» — no «واحد فاصلة خمسة»
    const k = m < 10000 ? Math.round(m / 500) / 2 : Math.round(m / 1000), w = Math.floor(k), half = k - w >= 0.5;
    const AR = ['', 'واحد', 'اثنين', 'ثلاثة', 'أربعة', 'خمسة', 'ستة', 'سبعة', 'ثمانية', 'تسعة', 'عشرة'];
    const base = w === 1 ? 'كيلو' : w === 2 ? 'كيلوين' : w <= 10 ? `${AR[w]} كيلو` : `${w} كيلو`;
    return half ? `${base} ونص` : base;
  },
  /** Arabic meters said naturally (مية، ميتين، ٣٠٠ متر). */
  arMeters(r) {
    if (r < 100 || r >= 1000) return `${r} متر`;
    const H = ['', 'مية', 'ميتين', 'ثلاثمية', 'أربعمية', 'خمسمية', 'ستمية', 'سبعمية', 'ثمانمية', 'تسعمية'], h = Math.floor(r / 100), rem = r % 100;
    return `${H[h]}${rem === 50 ? ' وخمسين' : rem ? ' و' + rem : ''} متر`;
  },
  /** A small deterministic variety so the voice does not repeat itself word for word. */
  vary(list, n) { return list[Math.abs(n | 0) % list.length]; },

  /** Clean an Arabic sentence for the speech engine: no emoji, symbols or dashes it would
   *  read aloud or stumble on; exit numbers as ordinals. */
  clean(t, lang) {
    t = String(t)
      .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{2190}-\u{21FF}]/gu, '')
      .replace(/\s*[—–]\s*/g, lang === 'en' ? ', ' : '، ')
      .replace(/[·•|]/g, '، ').replace(/°/g, lang === 'en' ? ' degrees' : ' درجة');
    if (lang !== 'en') {
      const ORD = ['', 'الأول', 'الثاني', 'الثالث', 'الرابع', 'الخامس', 'السادس', 'السابع', 'الثامن'];
      t = t.replace(/المخرج (\d)\b/g, (x, n) => 'المخرج ' + (ORD[+n] || n))
        .replace(/(\d+) متر/g, (x, n) => this.arMeters(+n))
        .replace(/ـ/g, '');
    }
    return t.replace(/\s{2,}/g, ' ').trim();
  },
  /** Names written in Arabic are not read by an English voice. */
  nm(name, lang) { return (name && !(lang === 'en' && /[؀-ۿ]/.test(name))) ? name : ''; },

  /** Announce the start of guidance. */
  onStart(t) {
    t.v = null;
    const md = this.mode();
    if (md !== 'on') setTimeout(() => UI.toast(md === 'off' ? '🔇 التوجيه الصوتي مكتوم — اضغط زر الصوت أعلى بطاقة التوجيه لتشغيله' : '🔔 الصوت على «التنبيهات فقط» — اضغط زر الصوت لسماع كل التعليمات', 6000), 1800);
    if (S.settings.voiceOn && !this.startWarned) { const why = this.problem(); if (why) { this.startWarned = true; setTimeout(() => UI.toast('🔇 التوجيه الصوتي لا يعمل: ' + why, 9000), 2500); } }
    const lang = S.settings.voiceLang, nm = this.nm(t.name, lang);
    const d = t.remaining != null ? t.remaining : (S.pos ? haversine(S.pos.lat, S.pos.lon, t.lat, t.lon) : null);
    const ds = d != null ? this.dist(d, lang) : '';
    // like Google: «توجّه شمالاً على طريق الملك فهد» then the first manoeuvre
    const first = t.steps && t.steps.find(s => !(s.m && s.m.type === 'depart') && s.along > 30);
    const dep = t.steps && t.steps.find(s => s.m && s.m.type === 'depart');
    const road = dep && this.nm(dep.nm, lang);
    const dir = t.brg != null ? cardinal(t.mode === 'track' && t.pts && t.pts.length > 1 ? bearing(t.pts[0][0], t.pts[0][1], t.pts[1][0], t.pts[1][1]) : t.brg, lang === 'en' ? 'en' : 'ar') : '';
    let txt;
    if (lang === 'en') {
      txt = `Head ${dir}${road ? ' on ' + road : ''}.` + (first && first.along < 2000 ? ` Then ${stepLabel(first, lang, true).replace(/^./, c => c.toLowerCase())}.` : (ds ? ` ${ds} to ${nm || 'your destination'}.` : ''));
    } else {
      const AD = { 'شمال': 'الشمال', 'شمال شرق': 'الشمال الشرقي', 'شرق': 'الشرق', 'جنوب شرق': 'الجنوب الشرقي', 'جنوب': 'الجنوب', 'جنوب غرب': 'الجنوب الغربي', 'غرب': 'الغرب', 'شمال غرب': 'الشمال الغربي' };
      txt = this.vary(['على بركة الله، ', 'تمام، ', 'لنبدأ، '], Math.floor(Date.now() / 60000)) + `توجّه ${dir ? 'نحو ' + (AD[dir] || dir) : ''}${road ? ' على ' + road : ''}` + (first && first.along < 2000 ? `، ثم ${stepLabel(first, lang, true)}.` : `.${ds ? ' المسافة إلى ' + (nm || 'وجهتك') + ' ' + ds + '.' : ''}`);
    }
    this.say(txt, { urgent: true });
  },

  /** «وجهتك على اليمين» — which side the destination is, from your direction of travel. */
  arriveSide(t, lang) {
    const en = lang === 'en';
    let side = '';
    if (S.pos && S.heading != null) {
      const rel = angleDiff(bearing(S.pos.lat, S.pos.lon, t.lat, t.lon), S.heading);
      side = Math.abs(rel) < 25 ? (en ? 'ahead' : 'أمامك') : Math.abs(rel) > 150 ? '' : rel > 0 ? (en ? 'on the right' : 'على اليمين') : (en ? 'on the left' : 'على اليسار');
    }
    return en ? `your destination is ${side || 'nearby'}` : `ستجد وجهتك ${side || 'قريبة منك'}`;
  },
  /** Which lanes to keep to, from the map's lane data (left → right), or '' when it isn't clear. */
  lanePhrase(st, en) {
    const ln = st && st.x && st.x.ln; if (!ln || ln.length < 2) return '';
    const n = ln.length, ok = ln.map(l => !!l[1]), c = ok.filter(Boolean).length;
    if (!c || c === n) return '';
    const first = ok.indexOf(true), last = ok.lastIndexOf(true);
    if (last - first + 1 !== c) return '';                                   // not side by side
    if (last === n - 1) return en ? `Keep to the ${c === 1 ? 'right lane' : c === 2 ? 'two right lanes' : 'right lanes'}` : `التزم ${c === 1 ? 'المسار الأيمن' : c === 2 ? 'المسارين الأيمنين' : 'المسارات اليمنى'}`;
    if (first === 0) return en ? `Keep to the ${c === 1 ? 'left lane' : c === 2 ? 'two left lanes' : 'left lanes'}` : `التزم ${c === 1 ? 'المسار الأيسر' : c === 2 ? 'المسارين الأيسرين' : 'المسارات اليسرى'}`;
    return en ? `Keep to the ${c === 1 ? 'middle lane' : 'middle lanes'}` : `التزم ${c === 1 ? 'المسار الأوسط' : 'المسارات الوسطى'}`;
  },

  onArrive(t) {
    const lang = S.settings.voiceLang, nm = this.nm(t.name, lang), side = this.arriveSide(t, lang);
    this.say(lang === 'en' ? `You have arrived${nm ? ' at ' + nm : ''}. ${side.replace(/^./, c => c.toUpperCase())}.` : `وصلنا${nm ? ' إلى ' + nm : ''}، ${side}.`, { urgent: true, alert: true });
  },

  onUnpaved() {
    const lang = S.settings.voiceLang;
    this.say(lang === 'en' ? 'Entering the unpaved section.' : 'هنا يبدأ الطريق غير المعبّد، تمهّل وانتبه.');
  },

  /** Called on every GPS fix while guiding. */
  tick(t) {
    if (!S.settings.voiceOn || !S.pos) return;
    const lang = S.settings.voiceLang, en = lang === 'en', now = Date.now();
    const v = t.v || (t.v = { done: {}, first: true, offN: 0, offAt: 0, offOn: false, remDone: {}, dirN: 0, dirAt: 0 });
    const speed = Math.max(0, S.pos.speed || 0);
    const off = t.mode === 'track' && t.offTrack != null ? t.offTrack : 0;

    // 1. Off route / back on route.
    if (t.mode === 'track') {
      if (off > 100) v.offN++; else v.offN = 0;
      if (v.offN >= 3 && !t.canReroute && (!v.offOn || now - v.offAt > 45000) && !Guide.arrived) {
        v.offOn = true; v.offAt = now;
        const d = this.dist(off, lang);
        this.say(en ? `You are off route by ${d}.` : `يبدو أنك خرجت عن المسار، أنت بعيد ${d}.`, { urgent: true, alert: true });
      } else if (v.offOn && off < 50) {
        v.offOn = false;
        this.say(en ? 'Back on route.' : this.vary(['رجعت إلى المسار.', 'تمام، أنت على المسار.'], Math.floor(now / 1000)), { urgent: true, alert: true });
      }
    }

    // 2. Turns (planned routes). far ≈1 km, near ≈ 20 s ahead (200–450 m), now ≈ 40 m.
    if (t.steps && t.along != null && off < 150) {
      const k = t.steps.findIndex(s => s.along > t.along - 20 && !(s.m && s.m.type === 'depart'));
      if (k >= 0) {
        const st = t.steps[k], d = st.along - t.along;
        const prev = k > 0 ? t.steps[k - 1].along : 0;
        const special = !!st.sp && st.sp !== 'arrive';
        const stages = st.sp === 'stop'
          ? [['n', Math.min(400, Math.max(150, speed * 15))], ['w', 30]]
          : st.sp === 'arrive'
          ? [['n', Math.min(400, Math.max(150, speed * 15))]]          // «ستجد وجهتك على اليمين»; arrival itself is said by onArrive
          : special
          ? [['n', 200], ['w', 40]]
          : [['f', (st.along - prev) > (speed > 22 ? 2600 : 1300) ? (speed > 22 ? 2000 : 1000) : -1], ['n', Math.min(500, Math.max(200, speed * 20))], ['w', Math.max(40, speed * 3)]];
        const crossed = stages.filter(([id, thr]) => thr > 0 && d <= thr && !v.done[k + id]);
        crossed.forEach(([id]) => { v.done[k + id] = 1; });
        if (crossed.length && !v.first) {
          const last = crossed[crossed.length - 1][0];
          let instr = stepLabel(st, lang, true);
          // like Google: two manoeuvres close together are said together («…، ثم انعطف يساراً»)
          const nx = t.steps[k + 1];
          if ((last === 'w' || last === 'n') && nx && nx.along - st.along < 150 && !(nx.sp === 'arrive')) {
            instr += en ? `, then ${stepLabel(nx, lang, true).replace(/^./, c => c.toLowerCase())}` : (nx.along - st.along < 70 ? '، وبعدها مباشرة ' : '، ثم ') + stepLabel(nx, lang, true);
            v.done[(k + 1) + 'n'] = 1; v.done[(k + 1) + 'f'] = 1;
          }
          if (st.sp === 'arrive') instr = this.arriveSide(t, lang);
          if (st.sp === 'stop' && last === 'w') {
            const nxs = t.steps.slice(k + 1).find(x => x.sp === 'stop' || x.sp === 'arrive');
            const nn = nxs ? (nxs.to || t.name) : t.name;
            this.say(en ? `You have reached ${st.to}. Continuing to ${nn}.` : `وصلت إلى ${st.to}. المتابعة إلى ${nn}.`, { urgent: true, alert: true });
            UI.toast('📍 وصلت إلى «' + st.to + '» — المتابعة إلى «' + nn + '»', 5000);
            v.after = k;
          } else {
            const seq = k + (last === 'f' ? 1 : last === 'n' ? 2 : 3);
            let msg = last === 'w' ? (en ? instr : (/^(استمر|اخرج|في |ادخل)/.test(instr) ? instr : this.vary(['الآن، ', 'هنا، ', ''], seq) + instr))
              : (en ? `In ${this.dist(d, lang)}, ${instr}` : (last === 'f' ? this.vary(['بعد حوالي ', 'بعد '], seq) : this.vary(['بعد ', 'بعد ', 'بعد قرابة '], seq)) + this.dist(d, lang) + '، ' + instr);
            const lp = last !== 'w' ? this.lanePhrase(st, en) : '';              // like Google: «التزم المسارين الأيمنين»
            if (lp) msg += en ? `. ${lp}` : `. ${lp}`;
            this.say(msg, { urgent: last === 'w' });
            if (last === 'w') v.after = k;                                  // speak «استمر…» once it's done
          }
        }
        // after a manoeuvre, a long stretch ahead: «استمر على طريق الملك فهد لمسافة 12 كيلو»
        if (v.after != null && k > v.after && !v.done[k + 'c'] && !v.first) {
          v.done[k + 'c'] = 1; v.after = null;
          if (d > 3000) {
            const road = (t.steps[k - 1] && t.steps[k - 1].nm) || '';
            const rn = this.nm(road, lang);
            const nxt = stepLabel(st, lang, true), thenS = nxt && !st.sp ? (en ? `, then ${nxt.replace(/^./, c => c.toLowerCase())}` : `، وبعدها ${nxt}`) : '';
            this.say(en ? `Continue${rn ? ' on ' + rn : ''} for ${this.dist(d, lang)}${thenS}.` : `استمر${rn ? ' على ' + rn : ''} لمسافة ${this.dist(d, lang)}${thenS}.`);
          }
        }
      }
    }

    // 2b. Long quiet stretch on a planned route: a co-driver would say «كل شيء تمام، باقي …»
    if (t.isPlan && t.remaining != null && speed > 12 && !Guide.arrived && !v.first) {
      const quiet = now - (this.lastAt || 0);
      if (quiet > 240000 && now - (v.reassureAt || 0) > 240000 && t.remaining > 3000) {
        v.reassureAt = now;
        const stN = t.steps && t.steps.find(s => s.along > t.along + 10);
        if (!stN || stN.along - t.along > 3000) this.say(en ? `You are on the right road. ${this.dist(t.remaining, lang)} to go.` : `أنت على الطريق الصحيح، باقي ${this.dist(t.remaining, lang)} على وجهتك.`);
      }
    }

    // 3. Remaining-distance milestones (tracks and direct points; fewer for planned routes).
    if (t.remaining != null) {
      const ms = t.isPlan ? [] : [10000, 5000, 2000, 1000, 500, 200];   // planned routes: turn-by-turn only, like Google
      let say = null;
      for (const m of ms) if (t.remaining <= m && !v.remDone[m]) { v.remDone[m] = 1; say = m; }
      if (say && !v.first && !Guide.arrived) {
        const d = this.dist(t.remaining, lang);
        this.say(en ? `${d} remaining.` : `باقي ${d} على وجهتك.`);
      }
    }

    // 4. Direct-to-point: tell where the destination is when the heading is clearly off.
    if (t.mode === 'point' && S.heading != null && speed > 3 && !Guide.arrived) {
      const rel = angleDiff(t.brg, S.heading);
      if (Math.abs(rel) > 50) v.dirN++; else v.dirN = 0;
      if (v.dirN >= 4 && now - v.dirAt > 25000) {
        v.dirAt = now; v.dirN = 0;
        const side = Math.abs(rel) > 130 ? (en ? 'behind you' : 'خلفك') : rel > 0 ? (en ? 'to your right' : 'على يمينك') : (en ? 'to your left' : 'على يسارك');
        this.say(en ? `The destination is ${side}.` : `الوجهة ${side}.`);
      }
    }
    v.first = false;
  },

  /** Google's sound button: 🔊 all guidance → 🔔 alerts only → 🔇 mute → 🔊 … */
  mode() { return !S.settings.voiceOn ? 'off' : (S.settings.voiceMode === 'alerts' ? 'alerts' : 'on'); },
  setMode(m) {
    S.settings.voiceMode = m === 'alerts' ? 'alerts' : 'on';
    S.settings.voiceOn = m !== 'off';
    saveSettings();
    if (m === 'off') { try { speechSynthesis.cancel(); } catch (e) {} try { if (this.netA) this.netA.pause(); this.netQ = []; } catch (e) {} }
    this.refreshUI();
  },
  toggle() {
    const nx = { on: 'alerts', alerts: 'off', off: 'on' }[this.mode()];
    this.setMode(nx);
    UI.toast({ on: '🔊 التوجيه الصوتي: تشغيل', alerts: '🔔 التنبيهات فقط (إعادة الحساب، الخروج عن المسار، الوصول)', off: '🔇 التوجيه الصوتي: كتم' }[nx], 3000);
  },

  test() {
    this.unlock();
    const why = this.problem();
    if (why) UI.toast('🔇 ' + why, 9000);
    const lang = S.settings.voiceLang;
    const eng = this.engine();
    UI.toast(eng === 'net' ? '🔊 صوت قوقل (عبر الإنترنت)' : '🔊 محرك النطق في الجهاز', 3000);
    this.say(lang === 'en' ? 'In 300 meters, turn right. Voice guidance is working.' : 'بعد ثلاثمية متر، انعطف يميناً. التوجيه الصوتي يعمل.', { urgent: true, force: true });
  },

  refreshUI() {
    const b = $('#guide-voice');
    if (b) b.textContent = { on: '🔊', alerts: '🔔', off: '🔇' }[this.mode()];
    $$('.vmode button').forEach(x => x.classList.toggle('on', x.dataset.v === this.mode()));
    const h = $('#voice-hint');
    if (h) {
      if (this.engine() === 'net') h.textContent = X('يُستخدم صوت قوقل عبر الإنترنت (مثل خرائط قوقل). بدون إنترنت يُستخدم محرك النطق في الجهاز.', 'Using Google’s voice over the internet. Offline, the device speech engine is used.');
      else if (window.AndroidApp && AndroidApp.ttsInfo) h.textContent = AndroidApp.ttsInfo();
      else if (!this.supported()) h.textContent = X('هذا المتصفح لا يدعم الصوت', 'This browser does not support speech');
      else if (this.voices.length && !this.pick(S.settings.voiceLang))
        h.textContent = X('لا يوجد صوت لهذه اللغة على الجهاز — الإعدادات ← إمكانية الوصول ← المحتوى المنطوق ← الأصوات', 'No voice installed for this language — Settings → Accessibility → Spoken Content → Voices');
      else h.textContent = '';
    }
  }
};

/* =====================================================================
 * §10b ROUTER — paved-road routing + unpaved continuation
 * ---------------------------------------------------------------------
 * Paved part: OSRM routing service (OpenStreetMap roads, car profile —
 * desert tracks are not routable, so the result stays on real roads).
 * Needs internet ONCE: the computed plan is stored on the device and
 * can be started later with no connection.
 * Unpaved part: if the destination is the END of a saved track (e.g. the
 * camp route), the road route goes to that track's START and the saved
 * track is followed from there. Otherwise a direct line joins the last
 * road point to the destination. Without internet the road part is
 * replaced by a direct line (still useful as a bearing).
 * ===================================================================== */
const Router = {
  MOD: {
    right: 'يميناً', left: 'يساراً', 'slight right': 'قليلاً لليمين', 'slight left': 'قليلاً لليسار',
    'sharp right': 'بحدة لليمين', 'sharp left': 'بحدة لليسار', straight: 'مباشرة', uturn: 'للخلف'
  },

  MOD_EN: {
    right: 'right', left: 'left', 'slight right': 'slightly right', 'slight left': 'slightly left',
    'sharp right': 'sharply right', 'sharp left': 'sharply left', straight: 'straight', uturn: 'around'
  },

  /** Instruction from an OSRM-like step {maneuver:{type,modifier,exit}, name}, in 'ar' or 'en'.
   *  forVoice drops Arabic road names from English speech (an English voice cannot read them). */
  stepText(st, lang = 'ar', forVoice = false) {
    const m = st.maneuver || {};
    let nm = st.name || '';
    if (lang === 'en') {
      if (forVoice && /[\u0600-\u06FF]/.test(nm)) nm = '';
      const mod = this.MOD_EN[m.modifier] || '';
      const on = nm ? ` onto ${nm}` : '';
      if (m.modifier === 'uturn') return 'Make a U-turn' + on;
      switch (m.type) {
        case 'depart': return 'Head out' + (nm ? ` on ${nm}` : '');
        case 'arrive': return 'End of the paved road';
        case 'roundabout': case 'rotary': case 'roundabout turn':
          return (m.exit ? `At the roundabout take exit ${m.exit}` : 'Enter the roundabout') + on;
        case 'exit roundabout': case 'exit rotary': return 'Exit the roundabout' + on;
        case 'merge': return `Merge ${mod}`.trim() + on;
        case 'on ramp': return `Take the ramp ${mod}`.trim() + on;
        case 'off ramp': return `Take the exit ${mod}`.trim() + on;
        case 'fork': return `Keep ${mod || 'straight'} at the fork`.trim() + on;
        case 'end of road': return `At the end of the road turn ${mod}`.trim() + on;
        case 'continue': case 'new name': return `Continue ${mod || 'straight'}` + on;
        default: return (m.modifier === 'straight' ? 'Continue straight' : `Turn ${mod}`.trim()) + on;
      }
    }
    const mod = this.MOD[m.modifier] || '';
    const name = nm ? (forVoice ? ` إلى ${nm}` : ` — ${nm}`) : '';
    if (m.modifier === 'uturn') return 'استدر للخلف' + name;
    switch (m.type) {
      case 'depart': return 'انطلق' + name;
      case 'arrive': return 'نهاية الطريق المعبّد';
      case 'roundabout': case 'rotary': case 'roundabout turn':
        return `في الدوّار خذ المخرج ${m.exit || ''}`.trim() + name;
      case 'exit roundabout': case 'exit rotary': return 'اخرج من الدوّار' + name;
      case 'merge': return `اندمج ${mod}`.trim() + name;
      case 'on ramp': return `خذ المدخل ${mod}`.trim() + name;
      case 'off ramp': return `خذ المخرج ${mod}`.trim() + name;
      case 'fork': return `خذ التفرّع ${mod}`.trim() + name;
      case 'end of road': return `في نهاية الطريق انعطف ${mod}`.trim() + name;
      case 'continue': case 'new name': return `استمر ${mod || 'مباشرة'}` + name;
      default: return (m.modifier === 'straight' ? 'استمر مباشرة' : `انعطف ${mod}`.trim()) + name;
    }
  },

  /** Sygic-style extras of an OSRM step: signpost destinations, exit number, road ref,
   *  lanes at the manoeuvre (left → right, with the valid ones) and the road class. */
  extra(st) {
    const x = {};
    if (st.destinations) x.dst = String(st.destinations).split(':').pop().split(',').slice(0, 2).join('، ').trim();
    if (st.exits) x.ex = String(st.exits).split(';')[0].trim();
    if (st.ref) x.ref = String(st.ref).split(';')[0].trim();
    const it = st.intersections && st.intersections[0];
    if (it && it.lanes && it.lanes.length > 1 && it.lanes.length <= 8 && it.lanes.some(l => l.valid) && it.lanes.some(l => !l.valid))
      x.ln = it.lanes.map(l => [(l.indications || ['straight']).join(';'), l.valid ? 1 : 0]);
    const cl = (st.intersections || []).map(i => (i.classes || []).join(',')).join(',');
    if (/motorway/.test(cl)) x.mw = 1;
    if (/tunnel/.test(cl)) x.tun = 1;
    if (/toll/.test(cl)) x.toll = 1;
    return Object.keys(x).length ? x : undefined;
  },

  /** Ask OSRM for a driving route a → b. Throws when offline / no route. */
  async osrm(a, b) {
    const url = `${ROUTER_URL}${a.lon.toFixed(6)},${a.lat.toFixed(6)};${b.lon.toFixed(6)},${b.lat.toFixed(6)}` +
                '?overview=full&geometries=geojson&steps=true&annotations=duration&alternatives=' + (this._wantAlts ? 'true' : 'false');
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 15000);
    try {
      const r = await fetch(url, { signal: ctrl.signal });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const j = await r.json();
      if (j.code !== 'Ok' || !j.routes || !j.routes.length) throw new Error(j.message || 'لا يوجد طريق');
      const one = rt => {
        let acc = 0;
        const steps = [];
        for (const st of (rt.legs[0] && rt.legs[0].steps) || []) {
          const mv = st.maneuver || {};
          steps.push({ rel: acc, text: this.stepText(st), type: mv.type,
                       m: { type: mv.type, modifier: mv.modifier, exit: mv.exit }, nm: st.name || '', x: Router.extra(st) });
          acc += st.distance;
        }
        return {
          pts: rt.geometry.coordinates.map(c => [c[1], c[0]]),
          distance: rt.distance, duration: rt.duration, steps,
          segDur: rt.legs[0] && rt.legs[0].annotation && rt.legs[0].annotation.duration,   // s per geometry segment (road's typical speed)
          via: ((rt.legs[0] && rt.legs[0].summary) || '').split(',')[0].trim(),
          snapStart: j.waypoints[0].distance || 0, snapEnd: j.waypoints[1].distance || 0
        };
      };
      const main = one(j.routes[0]);
      main.alts = j.routes.slice(1, 3).map(one);                       // Google-style alternatives
      return main;
    } finally { clearTimeout(timer); }
  },

  /** A saved track whose END is at the destination (≤ 80 m) → used for the unpaved approach. */
  findApproachTrack(dest) {
    let best = null, bestD = 80;
    for (const t of S.tracks) {
      const ls = t.segments[t.segments.length - 1], e = ls[ls.length - 1];
      const d = haversine(dest.lat, dest.lon, e[0], e[1]);
      if (d < bestD) { bestD = d; best = t; }
    }
    return best;
  },

  /** All saved tracks that end at (or next to) the destination — the possible unpaved ways in. */
  findApproachTracks(dest, radius = 150) {
    return S.tracks.map(t => {
      const ls = t.segments[t.segments.length - 1], e = ls[ls.length - 1];
      return { t, d: haversine(dest.lat, dest.lon, e[0], e[1]) };
    }).filter(x => x.d < radius).sort((a, b) => a.d - b.d).map(x => x.t);
  },

  /** Minimum distance (m) from a point to a polyline (segment projection). */
  distToPath(p, pts) {
    const kx = 111320 * Math.cos(toRad(p.lat)), ky = 110574;
    let best = Infinity, idx = 0;
    for (let i = 0; i < pts.length - 1; i++) {
      const ax = (pts[i][1] - p.lon) * kx, ay = (pts[i][0] - p.lat) * ky;
      const bx = (pts[i + 1][1] - p.lon) * kx, by = (pts[i + 1][0] - p.lat) * ky;
      const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
      const f = l2 > 0 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / l2)) : 0;
      const d = Math.hypot(ax + f * dx, ay + f * dy);
      if (d < best) { best = d; idx = i; }
    }
    return { d: best, idx };
  },

  /**
   * Build a plan from → to.
   * Returns { name, pts, segKind, steps, parts:[{kind, pts}], roadM, offM, durationS, online, created }.
   */
  async plan(from, to, forcedRoad) {
    const approach = to.noApproach ? null : (to.trackId ? S.tracks.find(t => t.id === to.trackId) : this.findApproachTrack(to));
    let offPts = approach ? approach.segments.flat().map(p => [p[0], p[1]]) : null;
    const parts = [];
    const osrmSteps = [];
    let online = true, roadDuration = 0;

    // Already inside / next to the unpaved route? Follow it from the nearest point.
    if (offPts) {
      const near = this.distToPath(from, offPts);
      if (near.d < 300) {
        offPts = offPts.slice(near.idx);
        parts.push({ kind: 'direct', pts: [[from.lat, from.lon], offPts[0]] });
        parts.push({ kind: 'offroad', pts: offPts });
        return this.finish(from, to, parts, osrmSteps, true, 0, approach);
      }
    }

    const roadGoal = offPts ? { lat: offPts[0][0], lon: offPts[0][1] } : to;
    let road = null;
    // Route preference (settings): fastest (default, like Google), shortest, avoid / prefer motorways.
    // The internet router only does «fastest»; the other choices, and any trip without
    // internet, use the offline road network bundled with the map.
    const pref = S.settings.routePref || 'fastest';
    const src = S.settings.routeSource || 'auto';
    this._lastPref = pref; this._lastOffline = false;
    this._lastAlts = [];
    if (forcedRoad) road = forcedRoad;
    else if (src === 'auto' && pref === 'fastest' && navigator.onLine !== false && !(Date.now() - (this._netFail || 0) < 120000)) {
      // (a network that failed in the last 2 min — e.g. car Wi-Fi without internet — is skipped: offline at once)
      try { road = await this.osrm(from, roadGoal); this._lastAlts = road.alts || []; this._netFail = 0; }
      catch (e) { console.warn('online routing failed', e); this._netFail = Date.now(); }
    }
    if (!road) {
      // driving now from here? the heading picks your carriageway on a divided road
      const P0 = S.pos, from2 = (P0 && P0.course != null && (P0.speed || 0) > 3 && haversine(P0.lat, P0.lon, from.lat, from.lon) < 40) ? Object.assign({}, from, { hd: P0.course }) : from;
      try { road = await OfflineRouter.route(from2, roadGoal, pref); this._offErr = ''; }
      catch (e) {
        console.warn('offline routing failed', e);
        const m = String(e && e.message || e);
        this._offErr = /nearby/.test(m) ? 'لا يوجد طريق معبّد قريب من البداية أو الوجهة' : /no road route/.test(m) ? 'لا يوجد طريق متصل بين البداية والوجهة في الخرائط المحفوظة'
          : /HTTP|fetch|Failed|network/i.test(m) ? 'شبكة الطرق غير محفوظة على هذا الجهاز — نزّل «الخريطة الرسومية» من الإعدادات مع الإنترنت مرة واحدة' : 'تعذّر حساب الطريق المعبّد بدون إنترنت (' + m.slice(0, 60) + ')';
      }
    }
    if (!road) online = false;

    this._via = road && road.via || '';
    if (road && road.pts.length > 1) {
      roadDuration = road.duration;
      this._lastPref = pref; this._lastOffline = !!road.offline;
      if (road.snapStart > 40) parts.push({ kind: 'direct', pts: [[from.lat, from.lon], road.pts[0]] });
      parts.push({ kind: 'road', pts: road.pts, steps: road.steps, segDur: road.segDur });
      const end = road.pts[road.pts.length - 1];
      const gapTo = offPts ? offPts[0] : [to.lat, to.lon];
      if (haversine(end[0], end[1], gapTo[0], gapTo[1]) > 40) parts.push({ kind: 'direct', pts: [end, gapTo] });
    } else {
      parts.push({ kind: 'direct', pts: [[from.lat, from.lon], offPts ? offPts[0] : [to.lat, to.lon]] });
    }
    if (offPts) parts.push({ kind: 'offroad', pts: offPts });
    return this.finish(from, to, parts, osrmSteps, online, roadDuration, approach);
  },

  /** Several destinations in order (like Google «إضافة محطة»): one plan per leg, joined. */
  async planMulti(points) {
    const plans = [];
    for (let i = 0; i + 1 < points.length; i++) plans.push(await this.plan(points[i], points[i + 1]));
    return plans.length === 1 ? plans[0] : this.merge(plans);
  },
  merge(plans) {
    const last = plans[plans.length - 1];
    const out = { name: last.name, from: plans[0].from, to: last.to, pts: [], segKind: [], steps: [], segT: [], parts: [], stops: [],
                  roadM: 0, offM: 0, durationS: 0, online: plans.every(p => p.online), created: Date.now(),
                  pref: plans[0].pref, offlineRoad: plans.some(p => p.offlineRoad), via: '' };
    let L = 0;
    const push = (pt, kind, sec) => {
      const q = out.pts[out.pts.length - 1];
      if (q) { const d = haversine(q[0], q[1], pt[0], pt[1]); L += d; out.segKind.push(kind); out.segT.push(sec != null ? sec : d / (OFFROAD_KMH / 3.6)); }
      out.pts.push([pt[0], pt[1]]);
    };
    plans.forEach((p, i) => {
      let base;
      const q = out.pts[out.pts.length - 1];
      if (!q) { push(p.pts[0]); base = 0; }
      else if (haversine(q[0], q[1], p.pts[0][0], p.pts[0][1]) > 0.5) { push(p.pts[0], 'direct'); base = L; }
      else base = L;
      const sT = p.segT && p.segT.length === p.pts.length - 1 ? p.segT : null;
      for (let k = 1; k < p.pts.length; k++) push(p.pts[k], (p.segKind && p.segKind[k - 1]) || 'road', sT ? sT[k - 1] : null);
      for (const st of p.steps || []) {
        if (st.sp === 'arrive' && i < plans.length - 1) {
          out.steps.push({ along: base + st.along, sp: 'stop', to: p.to.name, kind: st.kind, stop: i + 1 });
          out.stops.push({ name: p.to.name, lat: p.to.lat, lon: p.to.lon, along: base + st.along });
        } else out.steps.push(Object.assign({}, st, { along: base + st.along }));
      }
      out.parts = out.parts.concat(p.parts || []);
      out.roadM += p.roadM || 0; out.offM += p.offM || 0;
    });
    out.durationS = out.segT.reduce((a, b) => a + b, 0);
    out.steps.sort((a, b) => a.along - b.along);
    return out;
  },

  /** Concatenate parts into one path with per-segment kind and absolute-distance steps. */
  finish(from, to, parts, _unused, online, roadDuration, approach) {
    const pts = [], segKind = [], steps = [], segT = [];
    let along = 0, roadM = 0, offM = 0;
    parts.forEach((part, pi) => {
      const startAlong = along;
      const sd = part.kind === 'road' && part.segDur && part.segDur.length === part.pts.length - 1 ? part.segDur : null;
      part.pts.forEach((p, k) => {
        if (pts.length) {
          const q = pts[pts.length - 1];
          if (q[0] === p[0] && q[1] === p[1]) return;
          const d = haversine(q[0], q[1], p[0], p[1]);
          along += d;
          if (part.kind === 'road') roadM += d; else offM += d;
          segKind.push(part.kind);
          // seconds for this piece: the road's typical speed from the router, else off-road pace
          segT.push(Math.round((sd && k > 0 && sd[k - 1] > 0 ? sd[k - 1] : d / (OFFROAD_KMH / 3.6)) * 10) / 10);
        }
        pts.push([p[0], p[1]]);
      });
      // Instructions for this part.
      if (part.kind === 'road' && part.steps) {
        for (const s of part.steps) {
          if (s.type === 'arrive' && pi < parts.length - 1) continue;   // replaced below
          steps.push({ along: startAlong + s.rel, text: s.text, kind: 'road', m: s.m, nm: s.nm, x: s.x });
        }
      } else if (part.kind === 'offroad') {
        steps.push({ along: startAlong, text: 'ادخل غير المعبّد — اتبع المسار المحفوظ', kind: 'offroad', sp: 'off' });
      } else if (part.kind === 'direct' && pi > 0) {
        steps.push({ along: startAlong, text: 'نهاية الطريق المعبّد — اتجه مباشرة نحو الوجهة', kind: 'direct', sp: 'direct' });
      }
    });
    steps.push({ along, text: 'الوصول إلى ' + to.name, kind: segKind[segKind.length - 1] || 'road', sp: 'arrive', to: to.name });
    steps.sort((a, b) => a.along - b.along);
    return {
      name: to.name, from: { lat: from.lat, lon: from.lon, name: from.name }, to: { lat: to.lat, lon: to.lon, name: to.name, trackId: to.trackId, noApproach: to.noApproach },
      pts, segKind, steps, parts: parts.map(p => ({ kind: p.kind, pts: p.pts })),
      roadM, offM, durationS: roadDuration + offM / (OFFROAD_KMH / 3.6), segT, online, via: this._via || '', created: Date.now(),
      pref: this._lastPref || S.settings.routePref || 'fastest', offlineRoad: !!this._lastOffline
    };
  }
};


/* =========================================================================
 * Offline road routing — a road network of the Kingdom (motorways down to
 * unclassified rural roads) extracted from the bundled vector map, routed on
 * the device with A*. Profiles: fastest (default, like Google), shortest,
 * avoid motorways, prefer motorways. Used when there is no internet, or always
 * for the non-default profiles. One-way streets are not known (map limitation).
 * ========================================================================= */
const OfflineRouter = {
  KEY: '__roads', g: null, loading: null,
  SPEED: [110, 90, 70, 60, 50, 40],                    // km/h by class: motorway … unclassified
  CELL: 4096,                                          // spatial index cell (≈ 4.4 km)
  /** Can reroute without internet: the graph is loaded, bundled (car app) or saved on this device. */
  available() { return !!this.g || !!window.AndroidApp || !!this._saved; },
  /** Load the roads in the background when guidance starts, so a reroute offline is instant. */
  warm() {
    if (this.g || this.loading || this._warmT) return;
    this._warmT = setTimeout(async () => {
      this._warmT = null;
      try { if (window.AndroidApp || await this.saved()) { this._saved = true; await this.load(); } } catch (e) {}
    }, 3000);
  },

  async fetchBuf() {
    // APK: bundled file. Web: saved copy (IndexedDB) or download once.
    try { const rec = await Vector.get(this.KEY); if (rec && rec.buf) return rec.buf; } catch (e) {}
    const r = await fetch('./vector/roads.bin');
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const buf = await r.arrayBuffer();
    if (!window.AndroidApp) { try { await Vector.put({ name: this.KEY, buf, t: Date.now() }); } catch (e) {} }
    return buf;
  },
  /** One-way directions (tools/oneway, from OpenStreetMap): g.dir[e] 0 both, 1 only a→b, 2 only b→a. */
  attachDir(g, buf) {
    try {
      const h = new DataView(buf, 0, 12);
      if (h.getUint32(0, true) !== 0x52444b44 || h.getUint32(8, true) !== g.nE) return;   // 'DKDR', must fit this graph
      g.dir = new Uint8Array(buf, 12, g.nE);
    } catch (e) {}
  },
  async fetchDir() {
    const K = this.KEY + 'dir';
    try {
      const r = await fetch('./vector/roads-dir.bin', { cache: 'no-cache' });
      if (r.ok) { const buf = await r.arrayBuffer(); if (!window.AndroidApp) try { await Vector.put({ name: K, buf, t: Date.now() }); } catch (e) {} return buf; }
    } catch (e) {}
    try { const rec = await Vector.get(K); if (rec && rec.buf) return rec.buf; } catch (e) {}
    return null;
  },
  async saved() { if (window.AndroidApp) return true; try { const rec = await Vector.get(this.KEY); return !!(rec && rec.buf); } catch (e) { return false; } },

  graphs: {}, gLoading: {},
  KSA_BOX: [34.4, 16.0, 55.8, 32.6],
  inBox(b, p) { return p.lon >= b[0] && p.lon <= b[2] && p.lat >= b[1] && p.lat <= b[3]; },
  /** Which road graph to use: a country pack when both ends are inside it and one is outside KSA's. */
  pickGraph(a, b) {
    const P = (typeof Packs !== 'undefined' && Packs.installed) || {};
    for (const cc of Object.keys(P)) {
      const bb = P[cc].bbox; if (!bb || !(P[cc].files || []).some(f => f.p === 'roads.bin')) continue;
      // both ends inside the country's box → its own roads (KSA's rectangle also covers Kuwait,
      // Qatar, Bahrain and most of the UAE, so it can't decide this)
      if (this.inBox(bb, a) && this.inBox(bb, b)) return cc;
    }
    return 'ksa';
  },
  async use(key) {
    if (key === 'ksa') { await this.load(); this.g = this.graphs.ksa; return this.g; }
    if (!this.graphs[key]) {
      if (!this.gLoading[key]) this.gLoading[key] = Packs.arrayBuffer(key, 'roads.bin').then(async buf => {
        const g = this.parse(buf);
        if (((Packs.installed[key] || {}).files || []).some(f => f.p === 'roads-dir.bin')) try { this.attachDir(g, await Packs.arrayBuffer(key, 'roads-dir.bin')); } catch (e) {}
        this.graphs[key] = g; return g;
      });
      try { await this.gLoading[key]; } catch (e) { delete this.gLoading[key]; throw e; }
    }
    this.g = this.graphs[key]; return this.g;
  },
  load() {
    if (this.graphs.ksa) { this.g = this.graphs.ksa; return Promise.resolve(this.g); }
    if (this.loading) return this.loading;
    this.loading = (async () => {
      const buf = await this.fetchBuf();
      const g = this.parse(buf);
      try { const d = await this.fetchDir(); if (d) this.attachDir(g, d); } catch (e) {}
      this.graphs.ksa = this.g = g;
      return this.g;
    })();
    this.loading.catch(() => { this.loading = null; });
    return this.loading;
  },
  parse(buf) {
    {
      const h = new DataView(buf, 0, 32);
      if (h.getUint32(0, true) !== 0x47524b44) throw new Error('bad roads file');
      const nN = h.getUint32(8, true), nE = h.getUint32(12, true), nG = h.getUint32(16, true), nNm = h.getUint32(20, true), nmB = h.getUint32(24, true);
      let o = 32;
      const xy = new Int32Array(buf, o, 2 * nN); o += 8 * nN;
      const ea = new Uint32Array(buf, o, nE); o += 4 * nE;
      const eb = new Uint32Array(buf, o, nE); o += 4 * nE;
      const el = new Float32Array(buf, o, nE); o += 4 * nE;
      const en = new Uint32Array(buf, o, nE); o += 4 * nE;
      const go = new Uint32Array(buf, o, nE); o += 4 * nE;
      const gc = new Uint16Array(buf, o, nE); o += 2 * nE;
      const ec = new Uint8Array(buf, o, nE); o += nE;
      const ef = new Uint8Array(buf, o, nE); o += nE;
      o += (4 - (o % 4)) % 4;
      const geom = new Int16Array(buf, o, 2 * nG); o += 4 * nG;
      o += (4 - (o % 4)) % 4;
      const names = new TextDecoder().decode(new Uint8Array(buf, o, nmB)).split('\n');
      // adjacency (CSR)
      const deg = new Uint32Array(nN + 1);
      for (let e = 0; e < nE; e++) { deg[ea[e]]++; deg[eb[e]]++; }
      const adjOff = new Uint32Array(nN + 1);
      for (let i = 0; i < nN; i++) adjOff[i + 1] = adjOff[i] + deg[i];
      const fill = adjOff.slice(0, nN), adj = new Uint32Array(2 * nE);
      for (let e = 0; e < nE; e++) { adj[fill[ea[e]]++] = e; adj[fill[eb[e]]++] = e; }
      // spatial index: one entry per (edge, cell) along each road
      const C = this.CELL, keys = [];
      const tmp = new Float64Array(1 << 16); let tn = 0;
      const out = [];
      for (let e = 0; e < nE; e++) {
        let x = xy[2 * ea[e]], y = xy[2 * ea[e] + 1], last = -1;
        const push = (px, py) => { const k = ((px / C) | 0) * 16384 + ((py / C) | 0); if (k !== last) { out.push(k * 2097152 + e); last = k; } };
        push(x, y);
        for (let k = 0, s = go[e]; k < gc[e]; k++, s++) { x += geom[2 * s]; y += geom[2 * s + 1]; push(x, y); }
        push(xy[2 * eb[e]], xy[2 * eb[e] + 1]);
      }
      const idx = Float64Array.from(out); idx.sort();
      return { nN, nE, xy, ea, eb, el, en, go, gc, ec, ef, geom, names, adjOff, adj, idx,
               dist: new Float64Array(nN + 2), seen: new Int32Array(nN + 2), prevE: new Int32Array(nN + 2), prevN: new Int32Array(nN + 2), stamp: 0 };
    }
  },

  // --- coordinates (global Web-Mercator units at z13 × 4096) ---
  N: Math.pow(2, 25),
  toXY(lat, lon) {
    const s = Math.sin(lat * Math.PI / 180);
    return [(lon + 180) / 360 * this.N, (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * this.N];
  },
  toLL(x, y) {
    const n = Math.PI - 2 * Math.PI * y / this.N;
    return [180 / Math.PI * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n))), x / this.N * 360 - 180];
  },
  mpu(y) { const lat = this.toLL(0, y)[0]; return 40075016.686 / this.N * Math.cos(lat * Math.PI / 180); },

  /** Polyline of an edge in global units, from node a to node b. */
  edgePts(e) {
    const g = this.g; let x = g.xy[2 * g.ea[e]], y = g.xy[2 * g.ea[e] + 1];
    const p = [[x, y]];
    for (let k = 0, s = g.go[e]; k < g.gc[e]; k++, s++) { x += g.geom[2 * s]; y += g.geom[2 * s + 1]; p.push([x, y]); }
    p.push([g.xy[2 * g.eb[e]], g.xy[2 * g.eb[e] + 1]]);
    return p;
  },

  /** Nearest road point to (lat, lon): { e, seg, t, px, py, d (m), fromA (m), toB (m) }. */
  /** Nearest road. With `hd` (your heading while driving) a carriageway you could not be driving
   *  on — one-way the other way, or crossing your direction — counts 30 m farther. */
  snap(lat, lon, hd) {
    const g = this.g, [X, Y] = this.toXY(lat, lon), C = this.CELL, cx = (X / C) | 0, cy = (Y / C) | 0, m = this.mpu(Y);
    const hx = hd != null ? Math.sin(hd * Math.PI / 180) : 0, hy = hd != null ? -Math.cos(hd * Math.PI / 180) : 0;
    let best = null;
    const lower = k => { let lo = 0, hi = g.idx.length; const v = k * 2097152; while (lo < hi) { const mid = (lo + hi) >> 1; if (g.idx[mid] < v) lo = mid + 1; else hi = mid; } return lo; };
    for (let r = 0; r <= 6; r++) {
      const cand = new Set();
      for (let i = -r; i <= r; i++) for (let j = -r; j <= r; j++) {
        if (Math.max(Math.abs(i), Math.abs(j)) !== r) continue;
        const k = (cx + i) * 16384 + (cy + j);
        for (let q = lower(k); q < g.idx.length && Math.floor(g.idx[q] / 2097152) === k; q++) cand.add(g.idx[q] % 2097152);
      }
      for (const e of cand) {
        const p = this.edgePts(e);
        let acc = 0;
        for (let s = 0; s < p.length - 1; s++) {
          const [ax, ay] = p[s], [bx, by] = p[s + 1], dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy;
          const t = L2 > 0 ? Math.max(0, Math.min(1, ((X - ax) * dx + (Y - ay) * dy) / L2)) : 0;
          const qx = ax + t * dx, qy = ay + t * dy, sl = Math.sqrt(L2) * m;
          let d = Math.hypot(X - qx, Y - qy) * m;
          if (hd != null && L2 > 0) {
            const c = (dx * hx + dy * hy) / Math.sqrt(L2), dr = g.dir ? g.dir[e] : 0;
            const fit = dr === 1 ? c : dr === 2 ? -c : Math.abs(c);
            if (fit < 0.5) d += 30;
          }
          if (!best || d < best.d) best = { e, seg: s, t, px: qx, py: qy, d, fromA: acc + t * sl };
          acc += sl;
        }
        if (best && best.e === e) best.total = acc;
      }
      if (best && best.d < (r + 0.5) * C * m) break;     // nothing nearer can be in farther rings
    }
    if (best) {
      if (best.total == null) { const p = this.edgePts(best.e); let a = 0; for (let s = 0; s < p.length - 1; s++) a += Math.hypot(p[s + 1][0] - p[s][0], p[s + 1][1] - p[s][1]) * m; best.total = a; }
      const scale = this.g.el[best.e] / (best.total || 1);       // match stored length
      best.fromA *= scale; best.toB = this.g.el[best.e] - best.fromA;
    }
    return best;
  },

  profile(pref) {
    const sp = this.SPEED;
    const mult = c => pref === 'avoid_hw' ? (c <= 1 ? 4 : 1) : pref === 'prefer_hw' ? (c <= 1 ? 0.7 : c >= 4 ? 1.3 : 1) : 1;
    if (pref === 'shortest') return { cost: (e, g) => g.el[e] * (g.ef[e] ? 1.05 : 1), h: 1 };
    const maxV = Math.max(...sp) / 3.6, minMult = pref === 'prefer_hw' ? 0.7 : 1;
    return {
      cost: (e, g) => { const c = g.ec[e]; const v = sp[c] * (g.ef[e] ? 0.6 : 1) / 3.6; return g.el[e] / v * mult(c); },
      h: minMult / maxV
    };
  },

  /** Road route a → b. Returns the same shape as Router.osrm(). */
  async route(a, b, pref = 'fastest') {
    const key = this.pickGraph(a, b);
    if (key !== 'ksa') {                       // a country's roads; if they fail, KSA's (they reach the borders too)
      try { return await this.route1(key, a, b, pref); }
      catch (e) { console.warn('pack roads failed, trying KSA roads', key, e); }
    }
    return this.route1('ksa', a, b, pref);
  },
  async route1(key, a, b, pref) {
    const g = await this.use(key);
    if (g.dir) {                                   // keep to one-way streets; if that finds nothing (a map slip), without
      try { return this.route2(g, a, b, pref, g.dir); }
      catch (e) { if (!/no road route/.test(e.message)) throw e; console.warn('no route keeping one-ways — retrying without'); }
    }
    return this.route2(g, a, b, pref, null);
  },
  route2(g, a, b, pref, dir) {
    const okAB = e => !dir || dir[e] !== 2, okBA = e => !dir || dir[e] !== 1;    // may drive a→b / b→a
    const sa = this.snap(a.lat, a.lon, dir && a.hd), sb = this.snap(b.lat, b.lon);
    if (!sa || !sb) throw new Error('no road nearby');
    const P = this.profile(pref);
    const S0 = g.nN, G0 = g.nN + 1;            // virtual start / goal nodes
    const stamp = ++g.stamp;
    const get = v => g.seen[v] === stamp ? g.dist[v] : Infinity;
    const set = (v, d, pe, pn) => { g.seen[v] = stamp; g.dist[v] = d; g.prevE[v] = pe; g.prevN[v] = pn; };
    const [gx, gy] = [sb.px, sb.py], mG = this.mpu(gy);
    const H = v => { const x = v === S0 ? sa.px : g.xy[2 * v], y = v === S0 ? sa.py : g.xy[2 * v + 1]; return Math.hypot(x - gx, y - gy) * mG * P.h; };
    // heap of [f, node]
    const hf = [], hn = [];
    const push = (f, n) => { let i = hf.length; hf.push(f); hn.push(n); while (i > 0) { const p = (i - 1) >> 1; if (hf[p] <= f) break; hf[i] = hf[p]; hn[i] = hn[p]; i = p; } hf[i] = f; hn[i] = n; };
    const pop = () => { const n = hn[0], lf = hf.pop(), ln = hn.pop(); if (hf.length) { let i = 0; const L = hf.length; while (true) { let c = 2 * i + 1; if (c >= L) break; if (c + 1 < L && hf[c + 1] < hf[c]) c++; if (hf[c] >= lf) break; hf[i] = hf[c]; hn[i] = hn[c]; i = c; } hf[i] = lf; hn[i] = ln; } return n; };
    const frac = (e, part) => P.cost(e, g) * part / (g.el[e] || 1);
    set(S0, 0, -1, -1);
    // start: onto both ends of the snapped edge
    const A0 = g.ea[sa.e], B0 = g.eb[sa.e];
    if (okBA(sa.e)) { set(A0, frac(sa.e, sa.fromA), sa.e, S0); push(get(A0) + H(A0), A0); }
    if (B0 !== A0 && okAB(sa.e)) { set(B0, frac(sa.e, sa.toB), sa.e, S0); push(get(B0) + H(B0), B0); }
    // same edge: direct along it
    if (sa.e === sb.e && (sb.fromA >= sa.fromA ? okAB(sa.e) : okBA(sa.e))) set(G0, frac(sa.e, Math.abs(sb.fromA - sa.fromA)), sa.e, S0);
    let iter = 0;
    while (hf.length) {
      const f = hf[0], u = pop();
      if (u === G0) break;
      if (f > get(G0)) break;
      const du = get(u);
      if (f - H(u) > du + 1e-6) continue;
      if (++iter > 3e6) break;
      // reached an end of the goal edge?
      if ((u === g.ea[sb.e] && okAB(sb.e)) || (u === g.eb[sb.e] && okBA(sb.e))) {
        const d = du + frac(sb.e, u === g.ea[sb.e] ? sb.fromA : sb.toB);
        if (d < get(G0)) { set(G0, d, sb.e, u); push(d, G0); }
      }
      for (let k = g.adjOff[u]; k < g.adjOff[u + 1]; k++) {
        const e = g.adj[k], fwd = g.ea[e] === u, v = fwd ? g.eb[e] : g.ea[e];
        if (dir && dir[e] && (fwd ? dir[e] === 2 : dir[e] === 1)) continue;   // against a one-way
        const nd = du + P.cost(e, g);
        if (nd < get(v)) { set(v, nd, e, u); push(nd + H(v), v); }
      }
    }
    if (get(G0) === Infinity) throw new Error('no road route');
    // rebuild the path: list of [edge, fromNode]
    const chain = []; let v = G0;
    while (v !== S0) { chain.push([g.prevE[v], g.prevN[v], v]); v = g.prevN[v]; }
    chain.reverse();
    const ptsXY = [[sa.px, sa.py]]; const legs = [];      // legs: {e, startIdx}
    for (const [e, from, to] of chain) {
      let p = this.edgePts(e);
      const forward = (from === S0) ? (to === g.eb[e] || (to === G0 && sb.fromA >= sa.fromA)) : (from === g.ea[e]);
      if (!forward) p = p.slice().reverse();
      if (from === S0 || to === G0) {
        // partial edge: cut between the snapped point(s)
        const cut = (pp, snapPt, keepAfter) => {
          let bi = 0, bd = Infinity;
          for (let i = 0; i < pp.length - 1; i++) { const [ax, ay] = pp[i], [bx, by] = pp[i + 1]; const dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy; const t = L2 ? Math.max(0, Math.min(1, ((snapPt[0] - ax) * dx + (snapPt[1] - ay) * dy) / L2)) : 0; const d = Math.hypot(ax + t * dx - snapPt[0], ay + t * dy - snapPt[1]); if (d < bd) { bd = d; bi = i; } }
          return keepAfter ? [snapPt].concat(pp.slice(bi + 1)) : pp.slice(0, bi + 1).concat([snapPt]);
        };
        if (from === S0) p = cut(p, [sa.px, sa.py], true);
        if (to === G0) p = cut(p, [sb.px, sb.py], false);
      }
      legs.push({ e, at: ptsXY.length - 1 });
      for (let i = 1; i < p.length; i++) ptsXY.push(p[i]);
    }
    // distances, duration, instructions
    const pts = ptsXY.map(q => this.toLL(q[0], q[1]));
    const cum = [0];
    for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + haversine(pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1]));
    let duration = 0;
    const segDur = new Array(Math.max(0, pts.length - 1)).fill(0);
    legs.forEach((L, i) => {
      const end = i + 1 < legs.length ? legs[i + 1].at : pts.length - 1, len = cum[end] - cum[L.at];
      const c = g.ec[L.e], v = this.SPEED[c] * (g.ef[L.e] ? 0.6 : 1) / 3.6; duration += len / v;
      for (let k = L.at; k < end; k++) segDur[k] = (cum[k + 1] - cum[k]) / v;
    });
    const nm = e => g.names[g.en[e]] || '';
    const brg = (i, j) => bearing(pts[i][0], pts[i][1], pts[j][0], pts[j][1]);
    const steps = [{ rel: 0, text: '', type: 'depart', m: { type: 'depart' }, nm: legs.length ? nm(legs[0].e) : '' }];
    for (let i = 1; i < legs.length; i++) {
      const at = legs[i].at, e0 = legs[i - 1].e, e1 = legs[i].e;
      if (at <= 0 || at >= pts.length - 1 || cum[at] < 40 || cum[cum.length - 1] - cum[at] < 20) continue;
      let ia = at - 1; while (ia > 0 && cum[at] - cum[ia] < 15) ia--;
      let ib = at + 1; while (ib < pts.length - 1 && cum[ib] - cum[at] < 15) ib++;
      let turn = ((brg(at, ib) - brg(ia, at)) + 540) % 360 - 180;    // + right, − left
      const n0 = nm(e0), n1 = nm(e1), link0 = g.ef[e0], link1 = g.ef[e1];
      const big = Math.abs(turn) >= 35, renamed = n1 && n1 !== n0;
      let type = null;
      if (!link0 && link1 && g.ec[e0] <= 1) type = 'off ramp';
      else if (link0 && !link1 && g.ec[e1] <= 1) type = 'merge';
      else if (!link0 && link1) type = 'on ramp';
      else if (big) type = 'turn';
      else if (renamed && g.ec[e1] !== g.ec[e0]) type = 'continue';
      if (!type) continue;
      if (type === 'turn' && n1 && n1 === n0 && Math.abs(turn) < 60) continue;          // a bend of the same road
      const lastS = steps[steps.length - 1];
      if (type === 'continue' && (cum[at] - lastS.rel < 150 || n1 === lastS.nm)) continue;
      const a = Math.abs(turn), side = turn > 0 ? 'right' : 'left';
      const modifier = a > 165 ? 'uturn' : a >= 120 ? 'sharp ' + side : a >= 60 ? side : a >= 25 ? 'slight ' + side : 'straight';
      const st = { maneuver: { type, modifier }, name: n1 };
      steps.push({ rel: cum[at], text: Router.stepText(st), type, m: { type, modifier }, nm: n1 });
    }
    steps.push({ rel: cum[cum.length - 1], text: '', type: 'arrive', m: { type: 'arrive' }, nm: '' });
    steps[0].text = Router.stepText({ maneuver: { type: 'depart' }, name: steps[0].nm });
    steps[steps.length - 1].text = Router.stepText({ maneuver: { type: 'arrive' } });
    return { pts, distance: cum[cum.length - 1], duration, steps, segDur, snapStart: sa.d, snapEnd: sb.d, offline: true };
  }
};

/* =====================================================================
 * §10c PLAN SHEET — choose «من / إلى», compute, start
 * ===================================================================== */
const PlanUI = {
  result: null,

  /** Options for the «من» and «إلى» selects. */
  options(isFrom) {
    const o = [];
    if (isFrom) o.push(['me', '📡 موقعي الحالي']);
    const favs = Fav.all();
    if (favs.length) {
      o.push(['__group', '⭐ المفضلة']);
      for (const w of favs) o.push(['wp:' + w.id, `${w.fav === 'star' ? '⭐' : FAV_KINDS[w.fav].icon} ${w.name}`]);
    }
    const wps = [...S.waypoints].filter(w => w.region !== REGION_REF)
      .sort((a, b) => regionRank(a.region || REGION_MINE) - regionRank(b.region || REGION_MINE)
        || (a.region || '').localeCompare(b.region || '', 'ar') || a.name.localeCompare(b.name, 'ar'));
    let lastRegion = null;
    for (const w of wps) {
      const r = w.region || REGION_MINE;
      if (r !== lastRegion) { o.push(['__group', r]); lastRegion = r; }
      const c = CATS[w.cat] || CATS.other;
      const withTrack = !isFrom && Router.findApproachTrack(w) ? ' (مع مسار غير معبّد)' : '';
      o.push(['wp:' + w.id, `${c.icon} ${w.name}${withTrack}${w.verified === false ? ' · غير موثّق' : ''}`]);
    }
    for (const t of S.tracks) {
      if (!isFrom) o.push(['trkend:' + t.id, `🏁 نهاية: ${t.name}`]);
      o.push(['trkstart:' + t.id, `🟢 بداية: ${t.name}`]);
    }
    o.push(['center', '✛ مركز الشاشة']);
    o.push(['coord', '⌨ إحداثيات / رابط خرائط جوجل']);
    // '__group' rows become <optgroup> headers (region names).
    let html = '', open = false;
    for (const [v, l] of o) {
      if (v === '__group') { html += (open ? '</optgroup>' : '') + `<optgroup label="${escapeHtml(l)}">`; open = true; continue; }
      if (open && !v.startsWith('wp:')) { html += '</optgroup>'; open = false; }
      html += `<option value="${v}">${escapeHtml(l)}</option>`;
    }
    return html + (open ? '</optgroup>' : '');
  },

  /* ---------- stops between «من» and «إلى» (Google: «إضافة محطة», up to 9) ---------- */
  stops: [],
  renderStops() {
    const box = $('#plan-stops'); if (!box) return;
    const opts = this.options(false);
    box.innerHTML = this.stops.map((st, i) => `
      <div class="stop-row" data-i="${i}">
        <span class="stop-n">${i + 1}</span>
        <div class="stop-f"><select class="stop-sel" data-i="${i}">${opts}</select>
          <input class="stop-coord ltr" data-i="${i}" type="text" placeholder="إحداثيات أو رابط خرائط جوجل" ${st.key === 'coord' ? '' : 'hidden'} value="${escapeHtml(st.coord || '')}"></div>
        <button type="button" class="stop-b" data-act="plan-stop-up" data-i="${i}" aria-label="تقديم">↑</button>
        <button type="button" class="stop-b" data-act="plan-stop-del" data-i="${i}" aria-label="حذف">✕</button>
      </div>`).join('');
    box.querySelectorAll('.stop-sel').forEach(sel => {
      const i = +sel.dataset.i; if (this.stops[i].key) sel.value = this.stops[i].key; else this.stops[i].key = sel.value;
      sel.addEventListener('change', () => { this.stops[i].key = sel.value; this.invalidate(); this.renderStops(); });
    });
    box.querySelectorAll('.stop-coord').forEach(inp => inp.addEventListener('input', () => { const st = this.stops[+inp.dataset.i]; st.coord = inp.value; st.name = ''; this.invalidate(); }));
    $('#plan-to-lbl').firstChild.nodeValue = this.stops.length ? 'الوجهة الأخيرة' : 'إلى';
  },
  invalidate() { this.result = null; $('#plan-go').disabled = true; $('#plan-sim').disabled = true; $('#sheet-plan').classList.remove('has-route'); $('#plan-summary').hidden = true; $('#plan-opts').hidden = true; },
  addStop(key) {
    if (this.stops.length >= 9) { UI.toast('حتى 9 محطات (مثل قوقل)'); return; }
    // like Google: the current destination becomes a stop, the new place the destination
    const t = $('#plan-to'), cur = t.value;
    this.stops.push({ key: cur, coord: $('#plan-to-coord').value });
    if (key) t.value = key;
    else { t.selectedIndex = 0; UI.toast('اختر الوجهة الجديدة في «الوجهة الأخيرة»', 3000); setTimeout(() => { try { t.focus(); } catch (e) {} }, 100); }
    $('#plan-to-coord').value = '';
    this.syncCoordFields(); this.invalidate(); this.renderStops();
  },
  moveStop(i) {
    if (i <= 0) {                                 // first stop ↑ → swap with the destination order start: no-op
      if (this.stops.length) { UI.toast('هذه أول محطة'); } return;
    }
    const a = this.stops; [a[i - 1], a[i]] = [a[i], a[i - 1]]; this.invalidate(); this.renderStops();
  },
  delStop(i) { this.stops.splice(i, 1); this.invalidate(); this.renderStops(); },
  swap() {
    const f = $('#plan-from'), t = $('#plan-to');
    const fv = f.value, tv = t.value;
    if (fv === 'me') { UI.toast('البداية «موقعي» لا يمكن أن تكون وجهة'); return; }
    if (![...f.options].some(o => o.value === tv)) { UI.toast('لا يمكن عكس هذه الوجهة'); return; }
    const fc = $('#plan-from-coord').value; $('#plan-from-coord').value = $('#plan-to-coord').value; $('#plan-to-coord').value = fc;
    f.value = tv; t.value = fv; this.stops.reverse(); this.syncCoordFields(); this.invalidate(); this.renderStops();
  },

  /** A Google link with several points: «من» = you, every stop in order, then the destination. */
  openRoute(r) {
    const c = p => `${p.lat.toFixed(6)}, ${p.lon.toFixed(6)}`;
    this.stops = r.stops.slice(0, 9).map(p => ({ key: 'coord', coord: c(p), name: p.name }));
    this.toLink = { txt: c(r), name: r.name || c(r) };
    this.open('coord', true, c(r), true);
    this.toLink = { txt: c(r), name: r.name || c(r) };
    if (r.lost) UI.toast(`⚠️ ${r.lost} من المحطات بالاسم فقط في الرابط — لم تُضف`, 5000);
    else if (r.stops.length > 9) UI.toast('أُضيفت أول 9 محطات فقط', 4000);
  },

  open(toKey, autoCalc, toCoordText, keepStops) {
    if (!keepStops) this.stops = [];
    this.toLink = null;
    $('#plan-from').innerHTML = this.options(true);
    $('#plan-to').innerHTML = this.options(false);
    if (!S.pos) $('#plan-from').value = 'center';
    if (toCoordText) $('#plan-to-coord').value = toCoordText;
    if (toKey) $('#plan-to').value = toKey;
    else {
      // Default destination: a waypoint that ends a saved track (e.g. the camp), else the first one.
      const w = S.waypoints.find(x => Router.findApproachTrack(x));
      if (w) $('#plan-to').value = 'wp:' + w.id;
    }
    this.syncCoordFields();
    this.renderStops();
    this.result = null;
    $('#plan-summary').hidden = true;
    $('#plan-go').disabled = true; $('#plan-sim').disabled = true; $('#sheet-plan').classList.remove('has-route');
    $('#plan-favs').innerHTML = Fav.rowHtml();
    $('#plan-favs').hidden = !!toKey;
    $('#plan-last').hidden = !S.lastPlan;
    if (S.lastPlan) $('#plan-last').title = `آخر مسار محسوب: ${S.lastPlan.name} (يعمل دون اتصال)`;
    UI.openSheet('sheet-plan');
    if (autoCalc) this.calc();
  },

  syncCoordFields() {
    $('#plan-from-coord-wrap').hidden = $('#plan-from').value !== 'coord';
    $('#plan-to-coord-wrap').hidden = $('#plan-to').value !== 'coord';
  },

  /** Turn a select value into {lat, lon, name, trackId?, noApproach?}. */
  resolve(key, coordInput) {
    if (key === 'me') return S.pos ? { lat: S.pos.lat, lon: S.pos.lon, name: 'موقعي' } : null;
    if (key === 'center') { const c = MapView.viewCenter(); return { ...c, name: 'مركز الشاشة' }; }
    if (key === 'coord') {
      const v = $(coordInput).value, p = parsePair(v);
      const nm = coordInput === '#plan-to-coord' && this.toLink && this.toLink.txt === v ? this.toLink.name : (p && p.name);
      return p ? { ...p, name: nm || `${p.lat.toFixed(5)}, ${p.lon.toFixed(5)}` } : null;
    }
    const [type, id] = key.split(':');
    if (type === 'wp') { const w = S.waypoints.find(x => x.id === id); return w && { lat: w.lat, lon: w.lon, name: w.name }; }
    const t = S.tracks.find(x => x.id === id);
    if (!t) return null;
    if (type === 'trkend') {
      const ls = t.segments[t.segments.length - 1], e = ls[ls.length - 1];
      return { lat: e[0], lon: e[1], name: 'نهاية ' + t.name, trackId: t.id };
    }
    const s = t.segments[0][0];
    return { lat: s[0], lon: s[1], name: 'بداية ' + t.name, noApproach: true };
  },

  setResult(plan) {
    const sum = $('#plan-summary');
    this.result = plan;
    S.lastPlan = plan;
    Store.kvSet('lastPlan', plan).catch(() => {});
    sum.innerHTML =
      `<div>الطول: <b class="ltr">${fmtDist(plan.roadM + plan.offM)}</b> · الوقت التقريبي: <b class="ltr">${fmtDuration(plan.durationS * 1000)}</b></div>` +
      (plan.stops && plan.stops.length ? `<div>📍 ${plan.stops.length} ${plan.stops.length === 1 ? 'محطة' : 'محطات'}: ${plan.stops.map(x => escapeHtml(x.name)).join(' ← ')} ← 🏁 ${escapeHtml(plan.name)}</div>` : '') +
      `<div><i class="lg road"></i> معبّد: <span class="ltr">${fmtDist(plan.roadM)}</span> &nbsp; <i class="lg off"></i> غير معبّد: <span class="ltr">${fmtDist(plan.offM)}</span></div>` +
      `<div class="muted" style="font-size:13px">طريقة الحساب: ${({ fastest: 'الأسرع', shortest: 'الأقصر', avoid_hw: 'تجنّب الطرق السريعة', prefer_hw: 'تفضيل الطرق السريعة' })[plan.pref || 'fastest']}${plan.offlineRoad ? ' · محسوب على الجهاز بدون إنترنت' : ''}</div>` +
      (plan.online ? '<div class="warn">✓ حُفظ المسار على الجهاز — يمكن بدء الملاحة لاحقاً دون اتصال.</div>'
                   : `<div class="warn">⚠️ لم يُعثر على طريق معبّد — الجزء المعبّد مرسوم كخط مباشر.${Router._offErr ? '<br>السبب: ' + escapeHtml(Router._offErr) : ''}</div>`);
  },

  /** Choice list shown when more than one unpaved way leads to the destination. */
  pick(i) {
    const o = this.options_ && this.options_[i];
    if (!o) return;
    this.setResult(o.plan);
    const box = $('#plan-opts');
    box.hidden = false;
    box.innerHTML = '<div class="po-h">' + (this.optsTitle || 'أي طريق غير معبّد ستسلك بعد انتهاء الطريق المعبّد؟') + '</div>' + this.options_.map((x, k) =>
      `<button type="button" class="po${k === i ? ' sel' : ''}" data-act="plan-pick" data-i="${k}">
         <b>${escapeHtml(x.label)}</b>
         <small>معبّد <span class="ltr">${fmtDist(x.plan.roadM)}</span> · غير معبّد <span class="ltr">${fmtDist(x.plan.offM)}</span> · <span class="ltr">${fmtDuration(x.plan.durationS * 1000)}</span></small>
       </button>`).join('');
  },

  async calc() {
    const from = this.resolve($('#plan-from').value, '#plan-from-coord');
    const to = this.resolve($('#plan-to').value, '#plan-to-coord');
    if (!from) { UI.toast($('#plan-from').value === 'me' ? 'لا توجد إشارة GPS بعد — اختر نقطة بداية أخرى' : 'إحداثيات البداية غير صحيحة'); return; }
    if (!to) { UI.toast('إحداثيات الوجهة غير صحيحة'); return; }
    const stops = [];
    for (let i = 0; i < this.stops.length; i++) {
      const st = this.stops[i];
      const r = st.key === 'coord' ? (p => p ? { lat: p.lat, lon: p.lon, name: st.name || p.name || `${p.lat.toFixed(5)}, ${p.lon.toFixed(5)}` } : null)(parsePair(st.coord || '')) : this.resolve(st.key);
      if (!r) { UI.toast(`المحطة ${i + 1}: الموقع غير صحيح`); return; }
      stops.push(r);
    }
    const sum = $('#plan-summary');
    sum.hidden = false;
    sum.innerHTML = 'جارٍ حساب المسار…';
    $('#plan-calc').disabled = true;
    try {
      // Several saved unpaved ways end at the destination → compute each and let the user choose.
      const cands = (to.noApproach || to.trackId || stops.length) ? [] : Router.findApproachTracks(to);
      $('#plan-opts').hidden = true;
      if (stops.length) {
        // several destinations: one leg after another (no alternatives, like Google)
        this.options_ = null;
        sum.innerHTML = `جارٍ حساب ${stops.length + 1} مراحل…`;
        this.setResult(await Router.planMulti([from].concat(stops, [to])));
      } else if (cands.length > 1) {
        this.optsTitle = null;
        const plans = await Promise.all(cands.map(t => Router.plan(from, { ...to, trackId: t.id })));
        this.options_ = cands.map((t, i) => ({ label: '〰 ' + t.name, plan: plans[i] }));
        try { this.options_.push({ label: '➖ بعد الطريق المعبّد: خط مباشر إلى الوجهة', plan: await Router.plan(from, { ...to, noApproach: true }) }); } catch (e) {}
        let best = 0;
        this.options_.forEach((o, i) => { if (o.plan.durationS < this.options_[best].plan.durationS && o.plan.online) best = i; });
        this.pick(best);
      } else {
        this.options_ = null;
        Router._wantAlts = true;
        let main;
        try { main = await Router.plan(from, to); } finally { Router._wantAlts = false; }
        const alts = Router._lastAlts || [];
        if (alts.length) {
          // like Google: two or three ways there, fastest first, pick one
          const ps = [main];
          for (const r of alts) { try { ps.push(await Router.plan(from, to, r)); } catch (e) {} }
          ps.sort((a, b) => a.durationS - b.durationS);
          this.optsTitle = 'طرق أخرى إلى الوجهة';
          this.options_ = ps.map((p, i) => ({ label: (i === 0 ? '⚡ الأسرع' : '🛣️ بديل ' + i) + (p.via ? ' — عبر ' + p.via : ''), plan: p }));
          this.pick(0);
        } else this.setResult(main);
      }
      $('#plan-go').disabled = false; $('#plan-sim').disabled = false; $('#sheet-plan').classList.add('has-route'); if (PlanUI._autoGo) { PlanUI._autoGo = false; setTimeout(() => { UI.closeSheet(); PlanUI.go(); }, 300); }
    } catch (e) {
      sum.innerHTML = '<div class="warn">تعذّر حساب المسار: ' + escapeHtml(e.message) + '</div>';
    } finally {
      $('#plan-calc').disabled = false;
    }
  },

  go() {
    if (!this.result) return;
    if (Sim.on) Sim.end(true);
    Guide.setPlan(this.result);
    setFollow(true);
  },

  last() { if (S.lastPlan) { Guide.setPlan(S.lastPlan); setFollow(true); } }
};

/* =====================================================================
 * §11 MAP VIEW — Leaflet (online tiles + cached offline tiles)
 * ===================================================================== */
const MapView = {
  map: null,
  base: null,
  me: null, acc: null,
  recLine: null, guideLine: null, targetMk: null,
  wpLayer: null, trkLayer: null, regionLayer: null,
  tileOk: 0, tileErr: 0, _fallbackTimer: null,
  firstFix: true,

  available() { return typeof window.L !== 'undefined' && !!this.map; },

  init() {
    if (typeof window.L === 'undefined') return false;   // Leaflet not cached yet
    this.map = L.map('map', {
      zoomControl: false,
      attributionControl: true,
      // Smooth, Google-like zooming: continuous pinch (no snapping to whole levels),
      // gentle wheel steps, a soft glide after a flick.
      zoomSnap: 0, zoomDelta: 0.5, wheelPxPerZoomLevel: 90, wheelDebounceTime: 20,
      inertia: true, inertiaDeceleration: 2200, inertiaMaxSpeed: 3000, easeLinearity: 0.2,
      bounceAtZoomLimits: false,
      center: [DEFAULT_CENTER.lat, DEFAULT_CENTER.lon],
      zoom: 6,
      maxZoom: 19,
      worldCopyJump: true,
      tap: false,
      // leaflet-rotate: the map turns with the direction of travel (compass button)
      rotate: true, bearing: 0, touchRotate: false, shiftKeyRotate: false,
      rotateControl: false, compassBearing: false
    });
    this.map.attributionControl.setPrefix(false);
    this.map.attributionControl.setPosition('bottomleft');   // under the FABs

    this.regionLayer = L.layerGroup().addTo(this.map);
    this.trkLayer = L.layerGroup().addTo(this.map);
    this.planLayer = L.layerGroup().addTo(this.map);
    this.recLine = L.polyline([], { color: LINE.rec.color, weight: LINE.rec.weight, opacity: .95 }).addTo(this.map);
    this.recGap = L.polyline([], { color: '#8a94a0', weight: 4, opacity: .95, dashArray: '2 9', lineCap: 'round', interactive: false }).addTo(this.map);
    this.guideLine = L.polyline([], { color: '#ffd54f', weight: 3, dashArray: '10 8', interactive: false }).addTo(this.map);
    this.wpLayer = L.layerGroup().addTo(this.map);

    this.setLayer(S.settings.layer, true);

    // Car screens / tablets: the window can change size after start (e.g. the system
    // switches the app from a phone-size window to full screen). Keep Leaflet in sync,
    // otherwise "centre on me" uses the old size and the position drifts off-screen.
    const mapEl = document.getElementById('map');
    const fixSize = () => {
      if (!this.map) return;
      const sz = this.map.getSize();
      if (Math.abs(sz.x - mapEl.clientWidth) > 1 || Math.abs(sz.y - mapEl.clientHeight) > 1) {
        this.map.invalidateSize({ animate: false });
        if (S.follow && S.pos && S.view === 'map') { this.map.setView([S.pos.lat, S.pos.lon], this.map.getZoom(), { animate: false }); this.followTo(L.latLng(S.pos.lat, S.pos.lon), false); }
      }
    };
    if (window.ResizeObserver) new ResizeObserver(fixSize).observe(mapEl);
    addEventListener('resize', () => { if (View3D.on()) View3D.apply(); });
    addEventListener('resize', fixSize);
    setInterval(fixSize, 2000);

    // Manual dragging disables follow mode.
    this.map.on('dragstart', () => { if (S.follow) { this.dragFollow = true; } this.lastDrag = Date.now(); setFollow(false); });
    this.map.on('drag zoomstart', () => { this.lastDrag = Date.now(); });
    this.map.on('move zoom viewreset rotate resize', () => Car3D.update());
    // No automatic return: the map goes back to your position only when you press «موقعي».
    this.map.on('click', () => { if (S.selTrack) { S.selTrack = null; this.renderTracks(); } });
    // Manual zoom (pinch / buttons) pauses the speed-based auto zoom.
    this.map.on('zoomstart', () => { const z = this.zAuto; if (z && !z.busy) { z.manual = Date.now() + 60000; z.user = true; } });
    // the zoom you pick by hand becomes the zoom the map keeps
    this.map.on('zoomend', () => { if (this.zAuto) this.zAuto.busy = false; });
    // after any zoom (buttons, pinch, auto) the position goes back to its spot on the screen (the quarter line)
    this.map.on('zoomend', () => { try { if (S.follow && S.pos && S.view === 'map' && !View3D.on()) { const np = this.navPos || S.pos; this.followTo(L.latLng(np.lat, np.lon), false); } } catch (e) {} });
    // Long-press (iOS/Android) or right-click: drop a pin there.
    // Long-press anywhere (with or without a place there) → card with «الاتجاه إلى هنا»,
    // «حفظ النقطة», … Works on every device: our own timer, plus the browser's
    // context menu where it exists (de-duplicated).
    this.map.on('contextmenu', e => {
      if (Date.now() - (this._lpAt || 0) < 1500) return;
      const ll = e.originalEvent ? this.screenToLatLng(e.originalEvent.clientX, e.originalEvent.clientY) : e.latlng;
      this._lpAt = Date.now(); Place.openAt(ll.lat, ll.lng);
    });
    (() => {
      const el = this.map.getContainer(), down = new Map(); let timer = null, sx = 0, sy = 0, ll0 = null, pid = null, lpPid = null;
      const cancel = () => { if (timer) clearTimeout(timer); timer = null; };
      el.addEventListener('pointerdown', e => {
        if (e.pointerType === 'mouse' && e.button !== 0) return;
        down.set(e.pointerId, 1);
        if (down.size > 1) { cancel(); return; }             // pinch → no long-press
        if (e.target.closest && e.target.closest('.leaflet-marker-icon, .leaflet-control')) return;
        sx = e.clientX; sy = e.clientY; pid = e.pointerId; cancel();
        try { ll0 = this.screenToLatLng(sx, sy); } catch (x) { ll0 = null; }   // where the finger is NOW
        timer = setTimeout(() => {
          timer = null; if (!ll0 || down.size !== 1) return;
          this._lpAt = Date.now(); lpPid = pid;
          try { if (navigator.vibrate) navigator.vibrate(30); } catch (x) {}
          Place.openAt(ll0.lat, ll0.lng);
        }, 600);
      }, true);
      // Track fingers on the whole window: a finger lifted outside the map must not leave
      // a stale "pressed" state behind (that blocked every later long-press).
      addEventListener('pointermove', e => { if (timer && Math.hypot(e.clientX - sx, e.clientY - sy) > 14) cancel(); }, true);
      let swallow = 0;
      const up = e => { if (lpPid !== null && e.pointerId === lpPid) { swallow = Date.now(); lpPid = null; } down.delete(e.pointerId); cancel(); };
      // The finger lift after a long-press must not "click" whatever the card put under it
      // (its ✕, the backdrop, a button) — swallow that one click.
      const eat = e => { if (swallow && Date.now() - swallow < 700) { swallow = 0; e.preventDefault(); e.stopPropagation(); } };
      addEventListener('click', eat, true);
      addEventListener('mouseup', e => { if (swallow && Date.now() - swallow < 700) e.stopPropagation(); }, true);
      addEventListener('pointerup', up, true);
      addEventListener('pointercancel', up, true);
      addEventListener('blur', () => { down.clear(); cancel(); });
      this.map.on('zoomstart', () => { if (down.size > 1) cancel(); });
    })();
    // Google Maps gestures on top of Leaflet's pan / pinch:
    //  • two fingers twisting → rotate the map (leaves the driving view; «استئناف» returns)
    //  • two fingers sliding up together → tilt to 3D, down → flat
    //  • double-tap and slide the second tap up/down → one-finger zoom
    (() => {
      const el = this.map.getContainer(), P = new Map();
      let g = null, lastTap = null, oz = null;
      const ang = (a, b) => Math.atan2(b.y - a.y, b.x - a.x) * 180 / Math.PI;
      el.addEventListener('pointerdown', e => {
        if (e.pointerType === 'mouse') return;
        P.set(e.pointerId, { x: e.clientX, y: e.clientY });
        if (P.size === 2) {
          const [a, b] = [...P.values()];
          g = { a0: ang(a, b), d0: Math.hypot(b.x - a.x, b.y - a.y), y0: (a.y + b.y) / 2, b0: this.map.getBearing ? this.map.getBearing() : 0, mode: null };
          oz = null; this.map.dragging.enable();
        } else if (P.size === 1) {
          const now = Date.now();
          if (lastTap && now - lastTap.t < 320 && Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) < 40) {
            oz = { y0: e.clientY, x: e.clientX, y: e.clientY, z0: this.map.getZoom(), moved: false, id: e.pointerId };
            this.map.dragging.disable();
          }
        }
      }, true);
      addEventListener('pointermove', e => {
        if (!P.has(e.pointerId)) return;
        P.set(e.pointerId, { x: e.clientX, y: e.clientY });
        if (oz && e.pointerId === oz.id) {
          const dy = e.clientY - oz.y0;
          if (!oz.moved && Math.abs(dy) < 8) return;
          oz.moved = true;
          const z = Math.max(3, Math.min(this.map.getMaxZoom(), oz.z0 + dy / 140));
          try { this.map.setZoomAround(this.screenToLatLng(oz.x, oz.y), z, { animate: false }); } catch (x) {}
          return;
        }
        if (g && P.size === 2) {
          const [a, b] = [...P.values()];
          const da = ((ang(a, b) - g.a0) + 540) % 360 - 180, dd = Math.hypot(b.x - a.x, b.y - a.y) / g.d0, dy = (a.y + b.y) / 2 - g.y0;
          if (!g.mode) {
            if (Math.abs(da) > 14) g.mode = 'rot';
            else if (Math.abs(dy) > 55 && Math.abs(dd - 1) < 0.15 && Math.abs(da) < 8) g.mode = 'tilt';
          }
          if (g.mode === 'rot' && this.map.setBearing) {
            if (S.follow || !S.freeBear) { S.freeBear = true; if (S.follow) setFollow(false); }
            this.map.setBearing(g.b0 + da);
            updateCompass && updateCompass();
          } else if (g.mode === 'tilt' && !g.done) {
            g.done = true;
            const want = dy < 0;                                   // slide up = tilt (3D)
            if (want !== View3D.on()) View3D.toggle();
          }
        }
      }, true);
      const up = e => {
        if (!P.has(e.pointerId)) return;
        P.delete(e.pointerId);
        if (oz && e.pointerId === oz.id) {
          this.map.dragging.enable();
          if (oz.moved) { this._ozAt = Date.now(); const zA = this.zAuto; if (zA) zA.manual = Date.now() + 60000; }
          oz = null; lastTap = null; return;
        }
        if (P.size < 2) g = null;
        if (P.size === 0) lastTap = { t: Date.now(), x: e.clientX, y: e.clientY };
      };
      addEventListener('pointerup', up, true);
      addEventListener('pointercancel', up, true);
      // after a one-finger zoom the browser's double-tap must not zoom again
      el.addEventListener('dblclick', e => { if (Date.now() - (this._ozAt || 0) < 600) { e.stopPropagation(); e.preventDefault(); } }, true);
    })();
    // Reset tile counters each time the view changes (for radar fallback).
    this.map.on('movestart zoomstart', () => { this.tileOk = 0; this.tileErr = 0; });
    // Markers scale with zoom (small when zoomed out, full size up close).
    this.map.on('zoomend', () => this.scaleMarkers());
    this.map.on('zoomend', () => { clearTimeout(this._clT); this._clT = setTimeout(() => this.renderWaypoints(), 120); });
    this.map.on('zoomend', () => { const f = View3D.far(); if (f !== this._far3d) { this._far3d = f; if (S.settings.view3d || S.nav3d) View3D.apply(); } });
    this.scaleMarkers();
    setTimeout(() => Overlays.apply(), 800);
    let lmT = null;
    this.map.on('moveend zoomend', () => { clearTimeout(lmT); lmT = setTimeout(() => Landmarks.draw(), 250); });
    // Google: a distance scale appears while you zoom, then fades away
    L.control.scale({ metric: true, imperial: false, position: 'bottomleft', maxWidth: 110 }).addTo(this.map);
    let sT = null;
    this.map.on('zoomstart', () => { if (this.zAuto && this.zAuto.busy) return; document.body.classList.add('zooming'); clearTimeout(sT); });
    this.map.on('zoomend', () => { clearTimeout(sT); sT = setTimeout(() => document.body.classList.remove('zooming'), 2200); });
    return true;
  },

  /**
   * Build the layer stack (bottom → top). Fallback layers are CACHE-ONLY
   * (URL marker ?co=1 → sw.js never touches the network for them):
   *   1. coarse all-Saudi terrain (zoom ≤ 9, stretched when zoomed in)
   *   2. the other detailed layer (terrain under satellite, or satellite
   *      under terrain/streets) — fills single missing tiles
   *   3. the selected layer (network + cache)
   * Missing tiles of an upper layer are transparent, so the best image
   * available on the device always shows through.
   */
  makeLayer(key, { cacheOnly = false, maxNative, zIndex }) {
    const def = LAYERS[key];
    const url = def.url + (cacheOnly ? '?co=1' : '');
    const layer = L.tileLayer(url, {
      subdomains: def.subs || 'abc',
      maxNativeZoom: maxNative || def.maxNative,
      maxZoom: 19,
      attribution: cacheOnly ? '' : def.attr,
      errorTileUrl: TRANSPARENT_PX,    // never show broken gray tiles
      keepBuffer: TILE_BUF + 1,
      updateWhenIdle: true,
      updateWhenZooming: false,           // keep the old tiles scaled during a zoom → no flashing
      zIndex
    });
    // A real image counts as "loaded"; the transparent error pixel does not.
    layer.on('tileload', e => { if (!String(e.tile.src).startsWith('data:')) this.tileOk++; });
    layer.on('tileerror', () => { if (!cacheOnly) { this.tileErr++; this.scheduleFallbackCheck(); } });
    return layer.addTo(this.map);
  },

  /** Switch base layer (and rebuild the fallback stack). */
  setLayer(key, silent, keep) {
    if (key === 'vec') return this.setVectorLayer(silent);
    if (!LAYERS[key]) key = 'sat';
    for (const l of [this.base, this.fb, this.bg, this.bgSat, this.vec, ...(this.over || [])]) if (l) this.map.removeLayer(l);
    this.vec = null; this.over = [];
    // Bottom → top: Kingdom terrain (z≤9), Kingdom satellite (z≤11), other detailed layer, selected layer.
    this.bg = this.makeLayer(BG_LAYER, { cacheOnly: true, maxNative: BG_MAX_ZOOM, zIndex: 1 });
    this.bgSat = this.makeLayer('sat', { cacheOnly: true, maxNative: BG_SAT_MAX_ZOOM, zIndex: 2 });
    this.fb = this.makeLayer(key === 'sat' ? 'topo' : 'sat', { cacheOnly: true, zIndex: 3 });
    this.base = this.makeLayer(key, { zIndex: 4 });
    // custom stack: chosen layers above the base, bottom → top = terrain, streets
    const st = S.settings.stackOver || [], ops = S.settings.stackOps || {};
    this.overMap = {};
    ['topo', 'osm'].forEach((k, i) => { if (st.includes(k) && k !== key) { const l = this.makeLayer(k, { zIndex: 5 + i }); l.setOpacity(ops[k] || 0.55); this.over.push(l); this.overMap[k] = l; } });
    if (!keep) { S.settings.layer = key; saveSettings(); }      // keep = shown only as a stand-in; the saved choice stays
    updateLayerCards();
    if (!silent) UI.toast('الخريطة: ' + LAYERS[key].name);
  },

  /** Offline vector map of the whole Kingdom (roads, names, villages). */
  async setVectorLayer(silent, keep) {
    const layer = await Vector.makeLayer();
    if (!layer) {
      if (!Vector.broken && !this._vecHint) { this._vecHint = 1; UI.toast('الخريطة الرسومية تحتاج إنترنت أو تنزيلاً مرة واحدة — تُعرض الأقمار الصناعية الآن', 5000); }
      if (!silent && S.settings.layer === 'vec') { S.settings.layer = 'sat'; saveSettings(); }      // you asked for another map by hand
      if (!this.base) this.setLayer('sat', true, true);                                             // stand-in; the saved choice stays «رسومية»
      updateLayerCards();
      return;
    }
    for (const l of [this.base, this.fb, this.bg, this.bgSat, this.vec]) if (l) this.map.removeLayer(l);
    this.base = this.fb = this.bg = this.bgSat = null;
    this.vec = layer.addTo(this.map);
    this.tileErr = 0; clearTimeout(this._fallbackTimer);
    if (!keep) { S.settings.layer = 'vec'; saveSettings(); }          // keep = automatic stand-in: the saved choice (streets) stays
    this.standIn = !!keep;
    updateLayerCards();
    if (!silent) UI.toast('الخريطة: رسومية (بدون إنترنت)');
  },

  /**
   * If tiles keep failing and none load (no signal + area not downloaded),
   * switch to the radar automatically instead of showing an empty map.
   */
  scheduleFallbackCheck() {
    clearTimeout(this._fallbackTimer);
    this._fallbackTimer = setTimeout(async () => {
      // the offline vector map is on screen: it never needs the radar (errors of the
      // background photo layers or of one empty vector square must not throw you out)
      if (this.vec && this.map && this.map.hasLayer(this.vec)) { this.tileErr = 0; return; }
      if (S.view === 'map' && this.tileErr >= 3 && this.tileOk === 0) {
        // Prefer the offline vector map when it is saved (always); radar otherwise (if enabled).
        let has = Vector.hasData; if (!has) { try { has = !!(await Vector.meta()); } catch (e) {} }
        if (S.settings.layer !== 'vec' && has) {
          this.setVectorLayer(true, true);
          UI.toast('🗺️ لا توجد صور شوارع محفوظة هنا — تُعرض الخريطة الرسومية المخزّنة', 4500);
          return;
        }
        return;   // radar removed in v3.44: the vector map is always used
        setView('radar', true);
        UI.toast('📡 لا توجد صور ولا تضاريس محفوظة لهذه المنطقة — تم التحويل لوضع الرادار', 4500);
      }
    }, 1500);
  },

  /** Centre of whatever the user is looking at (map or radar). */
  viewCenter() {
    if (S.view === 'radar' || !this.map) return Radar.getCenter();
    const c = this.map.getCenter();
    return { lat: c.lat, lon: c.lng };
  },

  /** Rebuild the live marker after the user picks another position-marker style. */
  resetMe() {
    if (this.me) { this.me.remove(); this.me = null; }
    if (this.acc) { this.acc.remove(); this.acc = null; }
    this.onPos(); this.updateHeading(); Car3D.update();
  },

  /** Update the live marker & accuracy circle; follow if enabled. */
  onPos() {
    if (!this.map || !S.pos) return;
    const ll = [S.pos.lat, S.pos.lon];
    if (!this.me) {
      if (!this.map.getPane('me')) { const pn = this.map.createPane('me'); pn.style.zIndex = 665; pn.style.pointerEvents = 'none'; }   // above pins, labels and tooltips, below popups
      this.me = L.marker(ll, {
        icon: L.divIcon({ className: '', html: meMarkerHtml(), iconSize: [70, 70], iconAnchor: [35, 35] }),
        interactive: false, zIndexOffset: 1000, keyboard: false, pane: 'me'
      }).addTo(this.map);
      this.acc = L.circle(ll, { radius: S.pos.acc, color: '#1a73e8', weight: 1, fillOpacity: .1, interactive: false, className: 'acc-circle' }).addTo(this.map);
    } else {
      this.acc.setRadius(S.pos.acc);
    }
    if (S.follow && S.view === 'map' && this.firstFix) { this.map.setView(ll, 17, { animate: false }); this.firstFix = false; }
    this.navFix();
    if (S.follow && S.view === 'map') this.autoZoom();
  },

  /* ---- Smooth movement & rotation (like Google): one 60 fps loop moves the marker,
   *  the map and its rotation together. Between GPS fixes (≈1/s) the position glides
   *  ahead from speed and heading; a new fix is blended in over ~½ s instead of
   *  jumping; the heading eases; standing still, GPS jitter is ignored. ---- */
  navFix() {
    const now = performance.now(), n = this.nav || (this.nav = { fix: null, off: { la: 0, lo: 0, t: now }, hd: null, raf: 0, me: 0 });
    const v = S.pos.speed != null && isFinite(S.pos.speed) ? S.pos.speed : 0;
    const cur = n.fix ? this.navPredict(now) : null;
    let lat = S.pos.lat, lon = S.pos.lon;
    let along = null;
    if (cur && v < 0.8 && haversine(cur.lat, cur.lon, lat, lon) < Math.max(5, (S.pos.acc || 10) * 0.5)) { lat = cur.lat; lon = cur.lon; along = n.fix && n.fix.along; }   // standing: hold still
    else {
      // Google: the marker sits ON the road. On a planned route, put it on the route line
      // (and later move it along the line, round the bends); while free-driving, on the
      // nearest road of the offline road network when it runs your way.
      const sn = this.snapFix(lat, lon, v);
      if (sn) { lat = sn.lat; lon = sn.lon; along = sn.along; }
    }
    // Three inputs fused like Google: POSITION (snapped to the road), SPEED (smoothed) and the
    // TURN RATE (how fast the heading is changing, °/s). With the turn rate the marker and the
    // map follow an ARC between fixes — round a roundabout instead of shooting off along the
    // tangent and being pulled back.
    const pf = n.fix, hd = S.heading;
    let w = 0;
    if (pf && pf.hd != null && hd != null && v > 2) {
      const dts = Math.max(0.2, (now - pf.t) / 1000);
      const raw = Math.max(-60, Math.min(60, angleDiff(hd, pf.hd) / dts));
      w = (pf.w || 0) + (1 - Math.exp(-dts / 0.8)) * (raw - (pf.w || 0));
    }
    const vs = pf && pf.vs != null ? pf.vs + (1 - Math.exp(-Math.max(0.2, (now - pf.t) / 1000) / 1.2)) * (v - pf.vs) : v;
    n.fix = { lat, lon, t: now, v: vs, hd, along, w };
    // carry the difference between where the marker is drawn and the new fix, then fade it out
    if (cur && haversine(cur.lat, cur.lon, lat, lon) < 80) n.off = { la: cur.lat - lat, lo: cur.lon - lon, t: now };
    else n.off = { la: 0, lo: 0, t: now };
    this.navKick();
  },
  /** Where the fix belongs on the road: {lat, lon, along?} or null (show the raw fix). */
  snapFix(lat, lon, v) {
    const t = S.target, acc = S.pos.acc || 10;
    try {
      if (t && t.mode === 'track' && t.isPlan && t.along != null && t.offTrack != null && t.cum
          && t.offTrack < Math.max(20, Math.min(35, acc * 1.5))) {
        const q = this.pathAt(t.along);
        return { lat: q[0], lon: q[1], along: t.along };
      }
      const R = OfflineRouter;
      // Free driving (or a route that is not followed): put the marker on the road it is really on.
      // The poorer the GPS, the wider we look (accuracy circle), but only roads that run your way count.
      if ((!t || !t.isPlan) && v > 2.5 && S.settings.snapRoads !== false) {
        if (!R.g) { R.warm(); return null; }
        const lim = Math.min(70, Math.max(18, acc * 0.9)), hd = S.heading;
        const sn = R.snap(lat, lon, v > 4 ? hd : null);
        if (sn && sn.d < lim) {
          const pp = R.edgePts(sn.e), a = R.toLL(pp[sn.seg][0], pp[sn.seg][1]), b = R.toLL(pp[sn.seg + 1][0], pp[sn.seg + 1][1]);
          const rb = bearing(a[0], a[1], b[0], b[1]), df = hd == null ? 0 : Math.abs(angleDiff(rb, hd));
          if (df < 35 || df > 145) { const q = R.toLL(sn.px, sn.py); return { lat: q[0], lon: q[1] }; }
        }
      }
    } catch (e) {}
    return null;
  },
  navPredict(now) {
    const n = this.nav, f = n.fix; if (!f) return null;
    let lat = f.lat, lon = f.lon;
    this.navAlong = null; this.navHd = null;
    if (f.along != null && f.v >= 0.8 && S.target && S.target.cum) {
      // along the route line at your speed — follows bends instead of cutting across them
      const dt = Math.min((now - f.t) / 1000, 2), tot = S.target.cum[S.target.cum.length - 1];
      const a = Math.min(tot, f.along + f.v * dt), q = this.pathAt(a);
      lat = q[0]; lon = q[1]; this.navAlong = a;
    } else if (f.v >= 0.8 && f.hd != null) {
      // constant speed + constant turn rate: the path between fixes is an arc
      const dt = Math.min((now - f.t) / 1000, 1.5), w = (f.w || 0) * Math.PI / 180, h0 = f.hd * Math.PI / 180;
      let dn, de;
      if (Math.abs(w) < 1e-3) { dn = f.v * dt * Math.cos(h0); de = f.v * dt * Math.sin(h0); }
      else { const r = f.v / w; dn = r * (Math.sin(h0 + w * dt) - Math.sin(h0)); de = r * (Math.cos(h0) - Math.cos(h0 + w * dt)); }
      lat += dn / 111320; lon += de / (111320 * Math.cos(lat * Math.PI / 180));
      this.navHd = (f.hd + (f.w || 0) * dt + 360) % 360;                 // heading along that arc
    }
    const k = Math.exp(-(now - n.off.t) / 450);
    return { lat: lat + n.off.la * k, lon: lon + n.off.lo * k };
  },
  navKick() { if (this.nav && !this.nav.raf) { this.nav.last = performance.now(); this.nav.raf = requestAnimationFrame(t => this.navFrame(t)); } },
  navFrame(now) {
    const n = this.nav; n.raf = 0;
    const m = this.map; if (!m || !S.pos || !n.fix) return;
    const dt = Math.min(Math.max((now - (n.last || now)) / 1000, 0), 0.25); n.last = now;
    const p = this.navPredict(now); this.navPos = p;
    const ll = L.latLng(p.lat, p.lon);
    if (this.me) this.me.setLatLng(ll);
    if (this.acc) this.acc.setLatLng(ll);
    // heading: ease towards the target (ignore it when standing — compass/GPS wobble)
    let easing = false;
    // Slow driving: GPS course wobbles, so small changes are ignored (dead band grows as you
    // slow down) and turning is calmer — the map stays still in traffic and car parks.
    const raw = this.roadHeading(), v = S.pos.speed != null ? S.pos.speed : 0;
    const band = v < 0.8 ? 40 : v < 2 ? 15 : 0;                        // moving: no dead band — rotation is continuous
    if (raw == null) n.hold = null;
    else if (n.hold == null || now < (n.trackTo || 0) || Math.abs(angleDiff(raw, n.hold)) > band) {
      // a real turn: follow it smoothly for a moment (no 20° steps), then settle again
      if (n.hold != null && !(now < (n.trackTo || 0))) n.trackTo = now + 1500;
      n.hold = raw;
    }
    const target = n.hold, slow = v < 2 ? 1.6 : 1;
    if (target != null) {
      // two eased headings: the MAP turns a little faster (≈0.45 s) than the MARKER (≈0.7 s),
      // so the road ahead lines up first and the marker settles into it
      const ease = (cur, tau) => {
        if (cur == null) return target;
        const diff = angleDiff(target, cur);
        if (Math.abs(diff) <= 0.3) return target;
        easing = true; return (cur + diff * (1 - Math.exp(-dt / tau)) + 360) % 360;
      };
      // heading-up: marker and map share one heading, so the marker always stands straight
      // up the screen (it used to lag the map and look slanted across the road)
      n.hdMap = ease(n.hdMap, (v > 4 ? 0.3 : 0.45) * slow);            // the turn rate already leads: a light easing keeps it smooth
      n.hd = hup() ? n.hdMap : ease(n.hd, 0.6 * slow);
      this._lastHd = n.hd;
    }
    // map rotation follows its (faster) eased heading
    if (m.setBearing && !S.freeBear) {                                 // free: you turned the map by hand
      const want = hup() && n.hdMap != null ? n.hdMap : 0;
      if (Math.abs(angleDiff(want, this.screenRot())) > 0.15) m.setBearing((360 - want) % 360);
    }
    this.paintHeading();
    // keep the position where it belongs on the screen
    const panning = m._panAnim && m._panAnim._inProgress;           // «موقعي» glide in progress
    if (S.follow && S.view === 'map' && !m._animatingZoom && !panning && !(m.dragging && m.dragging.moving && m.dragging.moving())) {
      const d = this.followDelta(ll);
      if (d && (Math.abs(d.x) > 0.05 || Math.abs(d.y) > 0.05)) {
        if (Math.abs(d.x) > 400 || Math.abs(d.y) > 400) m.panBy(d, { animate: false });
        else { m._rawPanBy(d); m.fire('move'); n.moved = true; }
      }
      if (n.moved && now - (n.me || 0) > 600) { n.me = now; n.moved = false; m.fire('moveend'); }   // tiles/places load while moving
    }
    Car3D.update();
    const moving = n.fix.v >= 0.8 && now - n.fix.t < 3000;
    const fading = Math.exp(-(now - n.off.t) / 450) * (Math.abs(n.off.la) + Math.abs(n.off.lo)) * 111320 > 0.2;
    if (moving || fading || easing || panning) this.navKick();
    else if (n.moved) { n.moved = false; m.fire('moveend'); }
  },
  /** Direction to show. While driving a planned route and on it, the ROAD's direction a
   *  little ahead (like Google: the marker sits along the road, not on a wobbly GPS course);
   *  otherwise the fused GPS/compass heading. */
  roadHeading() {
    const t = S.target, p = S.pos;
    try {
      if (t && t.mode === 'track' && t.isPlan && t.along != null && t.offTrack != null && t.offTrack < 25
          && p && p.speed != null && p.speed > 1.5) {
        // direction of the road at the marker: a little behind to a little ahead (smooth over
        // the line's corners), the look-ahead growing with speed — Google turns with the road
        const a0 = this.navAlong != null ? this.navAlong : t.along;
        const look = Math.max(6, Math.min(20, p.speed * 0.8));          // short: in a roundabout the map turns WITH the marker
        const a = this.pathAt(a0 - 3), b = this.pathAt(a0 + look);
        if (haversine(a[0], a[1], b[0], b[1]) > 3) {
          const rb = bearing(a[0], a[1], b[0], b[1]);
          // trust the road unless you're clearly heading another way (U-turn, wrong carriageway)
          if (S.heading == null || Math.abs(angleDiff(rb, S.heading)) < 60) return rb;
        }
      }
    } catch (e) {}
    return this.navHd != null ? this.navHd : S.heading;            // free driving: heading along the predicted arc
  },
  /** Container-pixel shift that puts `ll` on its target spot of the screen. */
  followDelta(ll) {
    const m = this.map, T = this.targetScreen(); if (!T) return null;
    try {
      const d = m.latLngToContainerPoint(ll).subtract(m.latLngToContainerPoint(this.screenToLatLng(T.x, T.y)));
      return isFinite(d.x) && isFinite(d.y) ? d : null;
    } catch (e) { return null; }
  },
  /** Turn the marker (cone, car, arrow …) to the eased heading. */
  paintHeading() {
    if (!this.me) return;
    const el = this.me.getElement(); const me = el && el.firstElementChild; if (!me) return;
    const cone = me.firstElementChild;
    me.classList.toggle('no-heading', S.heading == null && this._lastHd == null);
    const r = ((this._lastHd || 0) - this.screenRot()).toFixed(1);
    if (cone && S.heading != null) cone.style.transform = `rotate(${r}deg)`;
    const ic = me.querySelector('.me-ic');
    if (ic && ic.dataset.turn) ic.style.transform = `rotate(${r}deg)`;
  },

  /** Keep the position in view: centred normally; in the 3D view low on the screen
   *  (like Google's driving mode) so the road ahead fills the tilted map. */
  /** Screen point → map position, correct also in the tilted 3D view (inverse perspective). */
  screenToLatLng(cx, cy) {
    const st = $('#stage'), m = this.map;
    if (!st || !st.classList.contains('v3d')) return m.mouseEventToLatLng({ clientX: cx, clientY: cy });
    const sr = st.getBoundingClientRect(), cs = getComputedStyle(st), el = m.getContainer();
    const d = parseFloat(cs.perspective) || 700;
    const po = (cs.perspectiveOrigin || '').split(' ').map(parseFloat);
    const ox = isFinite(po[0]) ? po[0] : sr.width / 2, oy = isFinite(po[1]) ? po[1] : sr.height * 0.35;
    const W = el.offsetWidth, H = el.offsetHeight, px = el.offsetLeft + W / 2, py = el.offsetTop + H;
    const a = (parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--tilt')) || 58) * Math.PI / 180;
    const sX = cx - sr.left, sY = cy - sr.top;
    const v = d * (sY - py) / (d * Math.cos(a) + (sY - oy) * Math.sin(a));
    const k = d / (d - v * Math.sin(a));
    const u = (sX - ox) / k + ox - px;
    return m.containerPointToLatLng(L.point(u + W / 2, v + H));
  },

  /** Where your position sits on the VISIBLE screen while following (like Google):
   *  centred left–right; lower third when moving (more road ahead), a bit below the
   *  middle when standing; low in 3D. Measured on the real screen, so a car screen's
   *  scaling or a rotated map can't push it into a corner. */
  targetScreen() {
    const st = document.getElementById('stage'); if (!st) return null;
    const r = st.getBoundingClientRect(), vv = window.visualViewport;
    const vw = vv ? vv.width : innerWidth, vh = vv ? vv.height : innerHeight, vx = vv ? vv.offsetLeft : 0, vy = vv ? vv.offsetTop : 0;
    const left = Math.max(r.left, vx), right = Math.min(r.right, vx + vw), top = Math.max(r.top, vy), bottom = Math.min(r.bottom, vy + vh);
    if (right - left < 50 || bottom - top < 50) return null;
    const moving = S.pos && S.pos.speed > 1.5;
    const frac = View3D.on() ? 0.8 : moving ? 0.68 : 0.56;
    // wide car screen while guiding: the cards sit on the left, so you go in the middle
    // of the free part on the right (Google's landscape layout)
    let x = (left + right) / 2;
    if (document.body.classList.contains('guiding') && innerWidth >= 640 && innerWidth > innerHeight) {
      const pw = Math.max(330, Math.min(520, innerWidth * 0.34)) + 24;
      x = left + pw + (right - left - pw) / 2;
    }
    // portrait guidance (phone / tablet): between the bottom card and the top card, the marker sits where the
    // first quarter from the bottom ends — a long view of the road ahead, like Google
    if (document.body.classList.contains('guiding') && !(innerWidth >= 640 && innerWidth > innerHeight)) {
      const g = document.getElementById('guide'), gb = document.getElementById('guide-bottom');
      const t = g && !g.hidden ? Math.max(top, g.getBoundingClientRect().bottom) : top;
      const b = gb && !gb.hidden ? Math.min(bottom, gb.getBoundingClientRect().top) : bottom;
      if (b - t > 120) return { x, y: b - (b - t) * 0.25 };
    }
    // normal view (phone / tablet upright): the free map between the search bar and the bottom tabs — same quarter rule
    if (!document.body.classList.contains('guiding') && !(innerWidth >= 640 && innerWidth > innerHeight)) {
      const tb = document.getElementById('topbar'), nv = document.getElementById('toolbar');
      const t = tb ? Math.max(top, tb.getBoundingClientRect().bottom) : top, b = nv ? Math.min(bottom, nv.getBoundingClientRect().top) : bottom;
      if (b - t > 160) return { x, y: b - (b - t) * 0.25 };
    }
    return { x, y: top + (bottom - top) * frac };
  },
  followTo(ll, animate) {
    const m = this.map; if (!m) return;
    const el = m.getContainer(), sz = m.getSize();
    if (!View3D.on() && (Math.abs(sz.x - el.clientWidth) > 1 || Math.abs(sz.y - el.clientHeight) > 1)) m.invalidateSize({ animate: false });
    const d = this.followDelta(ll);
    if (!d) {      // fallback: plain centring
      if (animate) m.panTo(ll, { animate: true, duration: .4 }); else m.panTo(ll, { animate: false });
      return;
    }
    if (Math.abs(d.x) < 1 && Math.abs(d.y) < 1) return;
    m.panBy(d, { animate: !!animate, duration: .4 });
  },

  /** Speed-based zoom like Google Maps: close when stopped or slow, a little farther
   *  on fast roads (never too far), closer again when a turn is coming. Speed is
   *  smoothed over ~8 s and the zoom glides in small steps, so it never jumps.
   *  A manual zoom pauses it for a minute. */
  autoZoom() {
    if (!S.settings.autoZoom || !S.follow || !S.pos) return;
    if (S.pos.acc != null && S.pos.acc > 50) return;                  // ignore poor fixes
    const z = this.zAuto || (this.zAuto = { sp: null, t: 0, last: 0, manual: 0, busy: false });
    const now = Date.now();
    const kmh = S.pos.speed == null ? 0 : Math.min(S.pos.speed * 3.6, 220);
    const dt = z.t ? Math.min((now - z.t) / 1000, 10) : 10;
    z.t = now;
    z.sp = z.sp == null ? kmh : z.sp + (1 - Math.exp(-dt / 8)) * (kmh - z.sp);
    if (now < z.manual || z.busy) return;
    // Like Google Maps: the camera comes in close when you're slow and pulls back as speed
    // rises (more road ahead); it comes in again before each manoeuvre so the junction is
    // clear, and pulls back a little more on long empty highway stretches.
    const T = [[0, 17.6], [20, 17.4], [40, 17], [60, 16.6], [80, 16.2], [100, 15.8], [120, 15.4], [140, 15.1]];
    const sp = Math.min(z.sp, kmh + 15);
    let tz = T[T.length - 1][1];
    for (let i = 1; i < T.length; i++) if (sp <= T[i][0]) { const f = (sp - T[i - 1][0]) / (T[i][0] - T[i - 1][0]); tz = T[i - 1][1] + f * (T[i][1] - T[i - 1][1]); break; }
    const td = this.turnDist();
    let turnSoon = false;
    if (td != null) {
      if (td > 4000 && sp > 80) tz -= 0.4;                                   // long straight: see further
      const D = Math.max(150, Math.min(450, sp / 3.6 * 12));                 // ≈12 s before the turn
      if (td < D) { turnSoon = true; tz = Math.max(tz, sp < 40 ? 17.8 : 17.2); }
    }
    if (sp < 40 && this.tightTurnAhead()) { turnSoon = true; tz = Math.max(tz, 18.2); }
    tz += (+S.settings.zoomBias || 0);                                       // your «closer / farther» preference
    tz = Math.max(13, Math.min(tz, this.map.getMaxZoom()));
    // standing still (lights, traffic): the camera holds — no zooming in and out
    if (kmh < 4 && z.sp < 8 && !turnSoon) return;
    const pace = { calm: [2200, 0.25], normal: [1300, 0.35], fast: [900, 0.5] }[S.settings.zoomPace || 'normal'] || [1300, 0.35];
    if (now - z.last < pace[0]) return;
    const cur = this.map.getZoom(), diff = tz - cur;
    if (Math.abs(diff) < 0.15) return;
    const nz = Math.round((cur + Math.sign(diff) * Math.min(Math.abs(diff), pace[1])) * 20) / 20;
    z.last = now; z.busy = true;
    // zoom around your position so it stays where it is on the screen (low in 3D)
    this.map.setZoomAround(L.latLng(S.pos.lat, S.pos.lon), nz, { animate: true });
    setTimeout(() => { z.busy = false; }, 900);
  },

  /** Point on the planned path at distance `a` (m) from its start. */
  pathAt(a) {
    const t = S.target, cum = t.cum, pts = t.pts;
    a = Math.max(0, Math.min(a, cum[cum.length - 1]));
    let lo = 0, hi = cum.length - 1;
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (cum[mid] <= a) lo = mid; else hi = mid; }
    const f = cum[hi] > cum[lo] ? (a - cum[lo]) / (cum[hi] - cum[lo]) : 0;
    return [pts[lo][0] + f * (pts[hi][0] - pts[lo][0]), pts[lo][1] + f * (pts[hi][1] - pts[lo][1])];
  },
  /** How much the path turns at distance `a`: 0 = straight on, 180 = U-turn. */
  turnAngleAt(a) {
    const p0 = this.pathAt(a - 30), p1 = this.pathAt(a), p2 = this.pathAt(a + 30);
    return Math.abs(angleDiff(bearing(p1[0], p1[1], p2[0], p2[1]), bearing(p0[0], p0[1], p1[0], p1[1])));
  },
  /** Within the next 200 m: a corner of 120° or tighter (it turns ≥ 60°), or two
   *  manoeuvres less than 120 m apart (e.g. two entrances next to each other). */
  tightTurnAhead() {
    const t = S.target;
    if (!t || !t.steps || !t.cum || t.along == null) return false;
    const ahead = t.steps.filter(st => st.along > t.along - 15 && st.along < t.along + 320 && !(st.m && /^(depart|arrive)$/.test(st.m.type)) && st.sp !== 'arrive');
    for (let i = 0; i < ahead.length; i++) {
      const st = ahead[i]; if (st.along > t.along + 200) break;
      if (this.turnAngleAt(st.along) >= 60) return true;
      if (ahead[i + 1] && ahead[i + 1].along - st.along < 120) return true;
    }
    return false;
  },

  /** Metres to the next manoeuvre of a planned road route, or null. */
  turnDist() {
    const t = S.target;
    if (!t || !t.steps || t.along == null) return null;
    const st = t.steps.find(s => s.along > t.along - 20 && !(s.m && s.m.type === 'depart'));
    return st ? Math.max(0, st.along - t.along) : null;
  },

  /** Screen rotation of the map in degrees (0 = north up). */
  // leaflet-rotate turns the map content clockwise by its bearing, so the
  // direction shown at the top of the screen is -bearing.
  screenRot() { return this.map && this.map.getBearing ? -this.map.getBearing() : 0; },

  /** Heading-up: keep the direction of travel pointing up (like Google Maps). */
  applyBearing() {
    if (!this.map || !this.map.setBearing) return;
    if (this.nav && this.nav.fix) { this.navKick(); return; }        // eased by the smooth loop
    if (S.freeBear) return;                                         // you turned the map by hand
    const want = (hup() && S.heading != null) ? S.heading : 0;   // direction to show at the top
    if (Math.abs(angleDiff(want, this.screenRot())) >= 2) this.map.setBearing((360 - want) % 360);
  },

  /** Rotate the heading cone on the live marker. */
  updateHeading() {
    this.applyBearing();
    if (!this.me) return;
    const el = this.me.getElement();
    if (!el) return;
    const me = el.firstElementChild;
    const cone = me && me.firstElementChild;
    if (!cone) return;
    if (this.nav && this.nav.fix) { this.navKick(); return; }          // eased by the smooth loop
    me.classList.toggle('no-heading', S.heading == null);
    if (S.heading != null) { this._lastHd = S.heading; cone.style.transform = `rotate(${S.heading - this.screenRot()}deg)`; }
    const ic = me.querySelector('.me-ic');            // car / arrow / motorbike turn with the travel direction
    if (ic && ic.dataset.turn) ic.style.transform = `rotate(${(this._lastHd || 0) - this.screenRot()}deg)`;
    Car3D.update();
  },

  /* ---- current recording polyline ---- */
  renderRec() {
    if (!this.map) return;
    const segs = (S.rec && S.rec.segments) || [];
    this.recLine.setLatLngs(segs.filter(s => s.length).map(s => s.map(p => [p[0], p[1]])));
    if (this.recGap) this.recGap.setLatLngs(((S.rec && S.rec.gaps) || []).map(g => [[g[0], g[1]], [g[2], g[3]]]));
  },
  addRecPoint(pt) {
    if (!this.map) return;
    // Rebuild cheaply: Leaflet handles multi-polylines as nested arrays.
    this.renderRec();
  },

  /* ---- saved / imported tracks ---- */
  renderTracks() {
    Radar.draw();
    if (!this.map) return;
    this.trkLayer.clearLayers();
    // Off-white when not selected; the selected track gets its own colour, a thick white casing and end markers.
    const list = S.tracks.filter(t => t.visible).sort((x, y) => (x.id === S.selTrack) - (y.id === S.selTrack));
    for (const t of list) {
      const latlngs = t.segments.map(sg => sg.map(p => [p[0], p[1]]));
      const sel = t.id === S.selTrack;
      if (sel) {
        L.polyline(latlngs, { color: '#fff', weight: 10, opacity: .95, interactive: false }).addTo(this.trkLayer);
        L.polyline(latlngs, { color: trkColor(t), weight: 6, opacity: 1, interactive: false }).addTo(this.trkLayer);
      } else {
        L.polyline(latlngs, { color: '#1f2933', weight: 5, opacity: .35, interactive: false }).addTo(this.trkLayer);
        L.polyline(latlngs, { color: tintWhite(trkColor(t), .8), weight: 3, opacity: .95, interactive: false }).addTo(this.trkLayer);
      }
      (t.gaps || []).forEach(g => L.polyline([[g[0], g[1]], [g[2], g[3]]], { color: '#8a94a0', weight: sel ? 4 : 3, opacity: sel ? .95 : .7, dashArray: '2 9', lineCap: 'round', interactive: false }).addTo(this.trkLayer));
      // Wide invisible line = easy to tap.
      L.polyline(latlngs, { color: '#000', weight: 22, opacity: 0, bubblingMouseEvents: false })
        .on('click', e => { L.DomEvent.stopPropagation(e); S.selTrack = t.id; this.renderTracks(); L.popup().setLatLng(e.latlng).setContent(this.trackPopup(t)).openOn(this.map); })
        .addTo(this.trkLayer);
      if (sel) {
        const first = t.segments[0][0];
        const lastSeg = t.segments[t.segments.length - 1];
        const last = lastSeg[lastSeg.length - 1];
        L.marker([first[0], first[1]], { icon: L.divIcon({ className: '', html: '<div class="trk-end s"></div>', iconSize: [14, 14], iconAnchor: [7, 7] }), interactive: false }).addTo(this.trkLayer);
        L.marker([last[0], last[1]], { icon: L.divIcon({ className: '', html: '<div class="trk-end e"></div>', iconSize: [14, 14], iconAnchor: [7, 7] }), interactive: false }).addTo(this.trkLayer);
      }
    }
  },

  trackPopup(t) {
    return `<b><i class="trk-dot" style="background:${trkColor(t)}"></i>${escapeHtml(t.name)}</b><br><span class="ltr">${fmtDist(t.distance)}</span>${(t.gaps || []).length ? `<br><small>⚠️ ${t.gaps.length} جزء تقديري (خط رمادي متقطع) — التطبيق كان في الخلفية</small>` : ''}
      <div class="pop-actions">
        <button class="btn btn-sm" data-act="trk-edit" data-id="${t.id}">✏️ تحرير</button>
        <button class="btn btn-sm" data-act="trk-follow" data-id="${t.id}">اتبع المسار</button>
        <button class="btn btn-sm" data-act="trk-back" data-id="${t.id}">عودة على الأثر</button>
        <button class="btn btn-sm" data-act="trk-start" data-id="${t.id}">إلى البداية</button>
      </div>`;
  },

  /* ---- waypoints ---- */
  scaleMarkers() {
    const z = this.map.getZoom();
    const k = Math.max(0.5, Math.min(1.15, 0.5 + (z - 5) * 0.075));   // z5 → 0.5 … z14+ → ~1.15
    const el = this.map.getContainer();
    el.style.setProperty('--mk', k.toFixed(2));
    el.classList.toggle('mk-nolabel', z < 9);                           // hide names when far out
  },

  renderWaypoints() {
    if (!this.map) return;
    this.wpLayer.clearLayers();
    const mk = w => {
      const c = CATS[w.cat] || CATS.other;
      return L.marker([w.lat, w.lon], {
        icon: L.divIcon({
          className: '',
          html: `<div class="wp-mk"><div class="wp-ico"><span>${c.icon}</span></div><div class="wp-lbl">${escapeHtml(w.name)}</div></div>`,
          iconSize: [120, 60], iconAnchor: [60, 40]
        })
      }).on('click', () => Place.openWp(w)).addTo(this.wpLayer);       // Google-style info card
    };
    const z = this.map.getZoom(), list = S.waypoints;
    if (z >= 13 || list.length < 8) { list.forEach(mk); return; }        // close enough: every pin on its own
    // far out: merge pins that would overlap (≈56 px grid) into one numbered bubble
    const cell = 56, cells = new Map();
    for (const w of list) {
      const pt = this.map.project([w.lat, w.lon], z), key = Math.floor(pt.x / cell) + ':' + Math.floor(pt.y / cell);
      (cells.get(key) || cells.set(key, []).get(key)).push(w);
    }
    cells.forEach(g => {
      if (g.length === 1) { mk(g[0]); return; }
      const lat = g.reduce((a, w) => a + w.lat, 0) / g.length, lon = g.reduce((a, w) => a + w.lon, 0) / g.length;
      const kinds = {}; g.forEach(w => { kinds[w.cat] = (kinds[w.cat] || 0) + 1; });
      const top = Object.keys(kinds).sort((a, b) => kinds[b] - kinds[a])[0], ic = (CATS[top] || CATS.other).icon;
      L.marker([lat, lon], {
        icon: L.divIcon({ className: '', html: `<div class="wp-cl"><span class="wp-cl-i">${ic}</span><b>${g.length}</b></div>`, iconSize: [46, 46], iconAnchor: [23, 23] })
      }).on('click', () => this.map.fitBounds(L.latLngBounds(g.map(w => [w.lat, w.lon])).pad(0.4), { maxZoom: 14 })).addTo(this.wpLayer);
    });
  },

  /* ---- dropped pin (long-press) ---- */
  showPin() {
    if (!this.map) return;
    if (this.pinMk) { this.map.removeLayer(this.pinMk); this.pinMk = null; }
    if (!S.pin) return;
    this.pinMk = L.marker([S.pin.lat, S.pin.lon], {
      icon: L.divIcon({ className: '', html: '<div class="drop-pin"></div>', iconSize: [28, 40], iconAnchor: [14, 40] }),
      interactive: false, zIndexOffset: 900
    }).addTo(this.map);
  },

  /* ---- downloaded regions (dashed rectangles) ---- */
  renderRegions() {
    Radar.draw();
    if (!this.map) return;
    this.regionLayer.clearLayers();
    if (!S.settings.showRegions) return;                  // hidden unless chosen in settings
    for (const r of S.regions) {
      L.rectangle([[r.b.s, r.b.w], [r.b.n, r.b.e]], {
        color: '#10b981', weight: 1.5, dashArray: '6 6', fill: false, interactive: false
      }).addTo(this.regionLayer);
    }
  },

  /* ---- planned route: paved solid blue, unpaved dashed/dotted orange ---- */
  renderPlan() {
    Radar.draw();
    if (!this.map) return;
    this.planLayer.clearLayers();
    const t = S.target;
    if (!t || !t.parts) return;
    for (const part of t.parts) {
      const st = LINE[part.kind];
      // dark casing under every planned line (Google-style outline), then the line itself
      L.polyline(part.pts, { color: part.kind === 'road' ? '#1b2a8f' : '#6b3e00', weight: st.weight + 4, opacity: part.kind === 'road' ? .9 : .6,
        dashArray: st.dash ? st.dash.join(' ') : null, lineCap: 'round', lineJoin: 'round', interactive: false }).addTo(this.planLayer);
      L.polyline(part.pts, { color: st.color, weight: st.weight, opacity: 1, dashArray: st.dash ? st.dash.join(' ') : null, lineCap: 'round', lineJoin: 'round', interactive: false })
        .addTo(this.planLayer);
    }
    // numbered stops and the final flag (Google «المحطات»)
    (t.stops || []).forEach((x, i) => L.marker([x.lat, x.lon], { interactive: false,
      icon: L.divIcon({ className: '', html: `<div class="stop-mk">${i + 1}</div>`, iconSize: [26, 26], iconAnchor: [13, 13] }) }).addTo(this.planLayer));
    if (t.dest && (t.stops || []).length) L.marker([t.dest.lat, t.dest.lon], { interactive: false,
      icon: L.divIcon({ className: '', html: '<div class="stop-mk fin">🏁</div>', iconSize: [28, 28], iconAnchor: [14, 14] }) }).addTo(this.planLayer);
    this.recLine.bringToFront();
  },

  /* ---- guidance line & target marker ---- */
  renderGuide() {
    if (!this.map) return;
    const t = S.target;
    if (!t || !S.pos) {
      this.guideLine.setLatLngs([]);
      if (this.targetMk) { this.map.removeLayer(this.targetMk); this.targetMk = null; }
      if (this.flagMk) { this.map.removeLayer(this.flagMk); this.flagMk = null; }
      return;
    }
    this.guideLine.setLatLngs([[S.pos.lat, S.pos.lon], [t.lat, t.lon]]);
    // 🏁 a chequered flag where the route ends (its pole stands on the last point)
    const end = t.pts && t.pts.length ? t.pts[t.pts.length - 1] : [t.lat, t.lon];
    if (!this.flagMk) {
      const sq = [], n = 4, w = 7, h = 6;
      for (let r = 0; r < 3; r++) for (let c = 0; c < n; c++) sq.push(`<rect x="${4 + c * w}" y="${3 + r * h}" width="${w}" height="${h}" fill="${(r + c) % 2 ? '#fff' : '#111'}"/>`);
      const svg = `<svg width="38" height="44" viewBox="0 0 38 44"><ellipse cx="4" cy="41" rx="4" ry="2" fill="rgba(0,0,0,.25)"/><rect x="2.5" y="2" width="3" height="39" rx="1.5" fill="#333"/>` +
        `<g stroke="#111" stroke-width=".8">${sq.join('')}</g><rect x="4" y="3" width="${n * w}" height="${3 * h}" fill="none" stroke="#111" stroke-width="1.2"/></svg>`;
      this.flagMk = L.marker(end, { icon: L.divIcon({ className: 'finish-flag', html: svg, iconSize: [38, 44], iconAnchor: [4, 42] }), interactive: false, zIndexOffset: 900 }).addTo(this.map);
    } else this.flagMk.setLatLng(end);
    // (the blue ring marker ahead of the arrow was removed in v3.47.1)
  },

  fitPoints(latlngs) {
    if (!this.map || !latlngs.length) return;
    setFollow(false);
    this.map.fitBounds(L.latLngBounds(latlngs), { padding: [40, 40], maxZoom: 16 });
  },

  renderAll() {
    this.renderRegions();
    this.renderTracks();
    this.renderWaypoints();
    this.renderRec();
    this.renderPlan();
    this.renderGuide();
  }
};

/* =====================================================================
 * §12 RADAR — offline coordinate grid & tactical radar (HTML canvas)
 * ---------------------------------------------------------------------
 * Pure geometry, needs no tiles. Uses a local equirectangular projection
 * around the view centre (accurate to well under 1 % for the few tens of
 * km shown on screen):
 *     x = Δlon · 111 320 · cos(lat₀) / mpp     y = −Δlat · 110 574 / mpp
 * mpp = metres per CSS pixel (zoom). Optional heading-up rotation.
 * Gestures: one-finger drag = pan, pinch / wheel = zoom.
 * ===================================================================== */
const Radar = {
  canvas: null, ctx: null, dpr: 1, W: 0, H: 0,
  mpp: 4,                  // metres per pixel
  center: null,            // manual centre when not following
  pointers: new Map(),
  pinch: null,
  _queued: false,

  init() {
    this.canvas = $('#radar');
    this.ctx = this.canvas.getContext('2d');
    window.addEventListener('resize', () => this.resize());
    window.addEventListener('orientationchange', () => setTimeout(() => this.resize(), 300));
    this.bindGestures();
    this.resize();
  },

  resize() {
    const r = this.canvas.getBoundingClientRect();
    this.dpr = Math.min(window.devicePixelRatio || 1, 3);
    this.W = r.width; this.H = r.height;
    this.canvas.width = Math.round(r.width * this.dpr);
    this.canvas.height = Math.round(r.height * this.dpr);
    this.draw();
  },

  getCenter() {
    if (S.follow && S.pos) return { lat: S.pos.lat, lon: S.pos.lon };
    if (this.center) return this.center;
    if (S.pos) return { lat: S.pos.lat, lon: S.pos.lon };
    return { ...DEFAULT_CENTER };
  },

  rotation() { return hup() && S.heading != null ? S.heading : 0; },

  /** World (lat/lon) → pixel offset from centre (before rotation). */
  project(lat, lon, c) {
    const kx = 111320 * Math.cos(toRad(c.lat));
    return [(lon - c.lon) * kx / this.mpp, -(lat - c.lat) * 110574 / this.mpp];
  },
  /** Inverse of project(). */
  unproject(x, y, c) {
    const kx = 111320 * Math.cos(toRad(c.lat));
    return { lat: c.lat - y * this.mpp / 110574, lon: c.lon + x * this.mpp / kx };
  },

  /** World point → screen pixel (includes the heading-up rotation). */
  screenOf(lat, lon) {
    const c = this.getCenter();
    const [x, y] = this.project(lat, lon, c);
    const r = -toRad(this.rotation());
    return [this.W / 2 + x * Math.cos(r) - y * Math.sin(r), this.H / 2 + x * Math.sin(r) + y * Math.cos(r)];
  },
  /** Screen pixel → world point. */
  worldAt(sx, sy) {
    const c = this.getCenter();
    const dx = sx - this.W / 2, dy = sy - this.H / 2, r = toRad(this.rotation());
    return this.unproject(dx * Math.cos(r) - dy * Math.sin(r), dx * Math.sin(r) + dy * Math.cos(r), c);
  },
  /** Nearest waypoint within 26 px of a screen point, or null. */
  hitWaypoint(sx, sy) {
    let best = null, bestD = 26;
    for (const w of S.waypoints) {
      const [x, y] = this.screenOf(w.lat, w.lon);
      const d = Math.hypot(x - sx, y - sy);
      if (d < bestD) { bestD = d; best = w; }
    }
    return best;
  },

  /** Lat/lon bounds of the visible area (used by «حفظ المنطقة»). */
  getBounds() {
    const c = this.getCenter();
    const half = Math.hypot(this.W, this.H) / 2;
    const a = this.unproject(-half, -half, c), b = this.unproject(half, half, c);
    return { n: a.lat, s: b.lat, w: a.lon, e: b.lon };
  },

  zoom(factor) {
    this.mpp = Math.min(3000, Math.max(0.25, this.mpp * factor));
    this.draw();
  },

  /** Coalesce draw requests into one animation frame. */
  draw() {
    if (S.view !== 'radar' || !this.ctx || this._queued) return;
    this._queued = true;
    requestAnimationFrame(() => { this._queued = false; this._paint(); });
  },

  /* ---------- painting ---------- */
  _paint() {
    const { ctx, W, H, dpr } = this;
    if (!W || !H) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    // Background: dark radial gradient.
    const g = ctx.createRadialGradient(W / 2, H / 2, 10, W / 2, H / 2, Math.hypot(W, H) / 2);
    g.addColorStop(0, '#0a1219'); g.addColorStop(1, '#030507');
    ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);

    const c = this.getCenter();
    const rot = toRad(this.rotation());

    ctx.save();
    ctx.translate(W / 2, H / 2);
    ctx.rotate(-rot);                       // heading-up: rotate the world

    this._grid(c, rot);
    this._regions(c);
    this._rings(c, rot);
    this._tracks(c);
    this._recTrack(c);
    this._guide(c);
    this._waypoints(c, rot);
    this._user(c);

    ctx.restore();
    this._hud(c, rot);
  },

  /** Lat/lon graticule with adaptive "nice" spacing and edge labels. */
  _grid(c, rot) {
    const { ctx } = this;
    const halfPx = Math.hypot(this.W, this.H) / 2;
    const latSpan = halfPx * this.mpp / 110574;
    const lonSpan = halfPx * this.mpp / (111320 * Math.cos(toRad(c.lat)));
    const steps = [0.00005, 0.0001, 0.0002, 0.0005, 0.001, 0.002, 0.005, 0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10];
    const step = steps.find(s => (2 * latSpan) / s <= 8) || 10;
    const dec = step >= 1 ? 0 : Math.min(5, Math.ceil(-Math.log10(step)));
    const labelR = Math.min(this.W, this.H) / 2 - 14;

    ctx.lineWidth = 1;
    ctx.strokeStyle = 'rgba(34,211,238,0.18)';
    ctx.fillStyle = 'rgba(103,232,249,0.85)';
    ctx.font = '600 11px -apple-system, Segoe UI, sans-serif';
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';

    // Parallels (constant latitude) → horizontal lines.
    for (let lat = Math.floor((c.lat - latSpan) / step) * step; lat <= c.lat + latSpan; lat += step) {
      const y = this.project(lat, c.lon, c)[1];
      ctx.beginPath(); ctx.moveTo(-halfPx, y); ctx.lineTo(halfPx, y); ctx.stroke();
      if (Math.abs(y) < labelR) this._label(`${lat.toFixed(dec)}°`, -Math.sqrt(labelR * labelR - y * y) + 26, y, rot);
    }
    // Meridians (constant longitude) → vertical lines.
    for (let lon = Math.floor((c.lon - lonSpan) / step) * step; lon <= c.lon + lonSpan; lon += step) {
      const x = this.project(c.lat, lon, c)[0];
      ctx.beginPath(); ctx.moveTo(x, -halfPx); ctx.lineTo(x, halfPx); ctx.stroke();
      if (Math.abs(x) < labelR) this._label(`${lon.toFixed(dec)}°`, x, Math.sqrt(labelR * labelR - x * x) - 8, rot);
    }
  },

  /** Draw text that stays upright even when the world is rotated. */
  _label(text, x, y, rot, color) {
    const { ctx } = this;
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(rot);
    const w = ctx.measureText(text).width + 8;
    ctx.fillStyle = 'rgba(3,5,7,0.75)';
    ctx.fillRect(-w / 2, -8, w, 16);
    ctx.fillStyle = color || 'rgba(103,232,249,0.9)';
    ctx.fillText(text, 0, 0);
    ctx.restore();
  },

  /** Range rings around the user (or centre) with distance labels. */
  _rings(c, rot) {
    const { ctx } = this;
    const o = S.pos ? this.project(S.pos.lat, S.pos.lon, c) : [0, 0];
    const maxR = Math.min(this.W, this.H) / 2;
    const steps = [5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000, 50000, 100000, 200000];
    const ringM = steps.find(s => (maxR * this.mpp) / s <= 4) || 200000;
    ctx.strokeStyle = 'rgba(16,185,129,0.45)';
    ctx.lineWidth = 1.2;
    ctx.setLineDash([4, 6]);
    for (let i = 1; i <= 6; i++) {
      const r = ringM * i / this.mpp;
      if (r > maxR * 1.6) break;
      ctx.beginPath(); ctx.arc(o[0], o[1], r, 0, Math.PI * 2); ctx.stroke();
      // Label at the ring's top in SCREEN space: the screen "up" vector
      // (0,-r) expressed in the rotated world frame is (r·sinθ, −r·cosθ).
      const lx = o[0] + Math.sin(rot) * r, ly = o[1] - Math.cos(rot) * r;
      this._label(fmtDist(ringM * i), lx, ly, rot, 'rgba(110,231,183,0.95)');
    }
    ctx.setLineDash([]);
  },

  _polyline(pts, c, color, width, dash) {
    const { ctx } = this;
    if (pts.length < 2) return;
    ctx.strokeStyle = color; ctx.lineWidth = width; ctx.lineJoin = 'round'; ctx.lineCap = 'round';
    ctx.setLineDash(dash || []);
    ctx.beginPath();
    let lx = null, ly = null;
    for (let i = 0; i < pts.length; i++) {
      const [x, y] = this.project(pts[i][0], pts[i][1], c);
      if (i === 0) ctx.moveTo(x, y);
      else if (Math.abs(x - lx) + Math.abs(y - ly) < 1.5 && i < pts.length - 1) continue; // skip sub-pixel points
      else ctx.lineTo(x, y);
      lx = x; ly = y;
    }
    ctx.stroke();
    ctx.setLineDash([]);
  },

  _dot(lat, lon, c, color, r) {
    const [x, y] = this.project(lat, lon, c);
    const { ctx } = this;
    ctx.fillStyle = color; ctx.strokeStyle = '#fff'; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
  },

  _regions(c) {
    const { ctx } = this;
    ctx.strokeStyle = 'rgba(16,185,129,0.55)'; ctx.lineWidth = 1; ctx.setLineDash([6, 6]);
    for (const r of S.regions) {
      const [x1, y1] = this.project(r.b.n, r.b.w, c);
      const [x2, y2] = this.project(r.b.s, r.b.e, c);
      ctx.strokeRect(x1, y1, x2 - x1, y2 - y1);
    }
    ctx.setLineDash([]);
  },

  _tracks(c) {
    for (const t of S.tracks) {
      if (!t.visible) continue;
      const color = t.imported ? LINE.imported.color : LINE.saved.color;
      for (const seg of t.segments) this._polyline(seg, c, color, 3);
      const f = t.segments[0][0];
      const ls = t.segments[t.segments.length - 1], l = ls[ls.length - 1];
      this._dot(f[0], f[1], c, '#10b981', 5);
      this._dot(l[0], l[1], c, '#ef4444', 5);
    }
  },

  _recTrack(c) {
    if (!S.rec || S.rec.status === 'idle') return;
    for (const seg of S.rec.segments) this._polyline(seg, c, LINE.rec.color, 4);
    const f = S.rec.segments.find(s => s.length);
    if (f) this._dot(f[0][0], f[0][1], c, '#10b981', 6);
  },

  _guide(c) {
    const t = S.target;
    if (!t) return;
    const { ctx } = this;
    if (t.parts) {
      for (const part of t.parts) { const st = LINE[part.kind]; this._polyline(part.pts, c, st.color, st.weight - 1, st.dash); }
    } else if (t.mode === 'track') this._polyline(t.pts, c, 'rgba(255,213,79,0.35)', 6);
    const [tx, ty] = this.project(t.lat, t.lon, c);
    if (S.pos) {
      const [ux, uy] = this.project(S.pos.lat, S.pos.lon, c);
      ctx.strokeStyle = '#ffd54f'; ctx.lineWidth = 2.5; ctx.setLineDash([10, 8]);
      ctx.beginPath(); ctx.moveTo(ux, uy); ctx.lineTo(tx, ty); ctx.stroke(); ctx.setLineDash([]);
    }
    // Crosshair target.
    ctx.strokeStyle = '#ffb300'; ctx.lineWidth = 3;
    ctx.beginPath(); ctx.arc(tx, ty, 12, 0, Math.PI * 2); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(tx - 20, ty); ctx.lineTo(tx + 20, ty); ctx.moveTo(tx, ty - 20); ctx.lineTo(tx, ty + 20); ctx.stroke();
  },

  _waypoints(c, rot) {
    const { ctx } = this;
    for (const w of S.waypoints) {
      const [x, y] = this.project(w.lat, w.lon, c);
      if (Math.abs(x) > this.W || Math.abs(y) > this.H) continue;   // off-screen
      const cat = CATS[w.cat] || CATS.other;
      ctx.save();
      ctx.translate(x, y); ctx.rotate(rot);                          // keep upright
      ctx.fillStyle = 'rgba(7,10,14,0.85)'; ctx.strokeStyle = '#ffb300'; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.arc(0, 0, 15, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      ctx.font = '17px "Apple Color Emoji","Segoe UI Emoji","Noto Color Emoji",sans-serif';
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText(cat.icon, 0, 1);
      if (w.verified === false) {          // small amber dot = unverified
        ctx.fillStyle = '#f29900'; ctx.beginPath(); ctx.arc(11, -11, 4.5, 0, Math.PI * 2); ctx.fill();
      }
      if (this.mpp < 400) {                // names only when zoomed in enough (avoid clutter)
        ctx.font = '700 12px -apple-system, Segoe UI, sans-serif';
        const tw = ctx.measureText(w.name).width + 10;
        ctx.fillStyle = 'rgba(0,0,0,0.75)'; ctx.fillRect(-tw / 2, 18, tw, 17);
        ctx.fillStyle = '#fff'; ctx.fillText(w.name, 0, 27);
      }
      ctx.restore();
    }
    if (S.pin) {                           // dropped pin
      const [x, y] = this.project(S.pin.lat, S.pin.lon, c);
      ctx.save(); ctx.translate(x, y); ctx.rotate(rot);
      ctx.fillStyle = '#d93025'; ctx.strokeStyle = '#fff'; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.moveTo(0, 0); ctx.arc(0, -22, 11, Math.PI * 0.8, Math.PI * 0.2); ctx.closePath(); ctx.fill(); ctx.stroke();
      ctx.fillStyle = '#fff'; ctx.beginPath(); ctx.arc(0, -22, 4, 0, Math.PI * 2); ctx.fill();
      ctx.restore();
    }
  },

  /** User position: accuracy disc, heading cone, centre dot. */
  _user(c) {
    if (!S.pos) return;
    const { ctx } = this;
    const [x, y] = this.project(S.pos.lat, S.pos.lon, c);
    const accR = S.pos.acc / this.mpp;
    if (accR > 6) {
      ctx.fillStyle = 'rgba(34,211,238,0.08)'; ctx.strokeStyle = 'rgba(34,211,238,0.4)'; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.arc(x, y, accR, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
    }
    if (S.heading != null) {
      const a = toRad(S.heading - 90);          // canvas 0 rad = east; north = -90°
      const len = 90;
      const cone = ctx.createRadialGradient(x, y, 4, x, y, len);
      cone.addColorStop(0, 'rgba(34,211,238,0.75)'); cone.addColorStop(1, 'rgba(34,211,238,0)');
      ctx.fillStyle = cone;
      ctx.beginPath(); ctx.moveTo(x, y); ctx.arc(x, y, len, a - 0.42, a + 0.42); ctx.closePath(); ctx.fill();
      // Heading line.
      ctx.strokeStyle = 'rgba(255,255,255,0.8)'; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x + Math.cos(a) * len, y + Math.sin(a) * len); ctx.stroke();
    }
    ctx.fillStyle = '#22d3ee'; ctx.strokeStyle = '#fff'; ctx.lineWidth = 3;
    ctx.beginPath(); ctx.arc(x, y, 8, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
  },

  /** Screen-fixed overlay: north indicator, scale bar, centre coordinates. */
  _hud(c, rot) {
    const { ctx, W, H } = this;
    // North indicator (left side, below the zoom buttons — clear of the guide panel).
    const nx = W - 34, ny = 232;
    ctx.save();
    ctx.translate(nx, ny); ctx.rotate(-rot);
    ctx.fillStyle = 'rgba(3,5,7,0.8)'; ctx.strokeStyle = '#ffb300'; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.arc(0, 0, 18, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
    ctx.fillStyle = '#ef4444';
    ctx.beginPath(); ctx.moveTo(0, -14); ctx.lineTo(6, 2); ctx.lineTo(-6, 2); ctx.closePath(); ctx.fill();
    ctx.fillStyle = '#fff'; ctx.font = '800 10px sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillText('N', 0, 9);
    ctx.restore();

    // Scale bar (left, under the north indicator): nice length ≥ 70 px.
    const nice = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000, 50000, 100000];
    const m = nice.find(v => v / this.mpp >= 70) || 100000;
    const px = m / this.mpp;
    const bx = W - 14 - px, by = 284;    // right side, under the north indicator
    ctx.strokeStyle = '#fff'; ctx.lineWidth = 3;
    ctx.beginPath(); ctx.moveTo(bx, by - 6); ctx.lineTo(bx, by); ctx.lineTo(bx + px, by); ctx.lineTo(bx + px, by - 6); ctx.stroke();
    ctx.fillStyle = '#fff'; ctx.font = '700 12px -apple-system, Segoe UI, sans-serif';
    ctx.textAlign = 'center'; ctx.textBaseline = 'bottom';
    ctx.fillText(fmtDist(m), bx + px / 2, by - 6);

    // Centre coordinates (bottom-left) when not following the user.
    if (!S.follow || !S.pos) {
      ctx.textAlign = 'left';
      ctx.fillStyle = 'rgba(103,232,249,0.95)';
      ctx.fillText(`${c.lat.toFixed(5)}, ${c.lon.toFixed(5)}`, 12, H - 12);
      // Centre crosshair.
      ctx.strokeStyle = 'rgba(255,255,255,0.6)'; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(W / 2 - 10, H / 2); ctx.lineTo(W / 2 + 10, H / 2);
      ctx.moveTo(W / 2, H / 2 - 10); ctx.lineTo(W / 2, H / 2 + 10); ctx.stroke();
    }
    if (!S.pos) {
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillStyle = 'rgba(255,179,0,0.9)'; ctx.font = '700 14px -apple-system, Segoe UI, sans-serif';
      ctx.fillText('بانتظار إشارة GPS…', W / 2, H / 2 + 40);
    }
  },

  /* ---------- gestures: pan / pinch / wheel ---------- */
  bindGestures() {
    const cv = this.canvas;
    const dist = () => { const p = [...this.pointers.values()]; return Math.hypot(p[0].x - p[1].x, p[0].y - p[1].y); };

    const local = e => { const r = cv.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
    let press = null;   // tap / long-press tracking for a single finger

    cv.addEventListener('pointerdown', e => {
      cv.setPointerCapture(e.pointerId);
      this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, sx: e.clientX, sy: e.clientY });
      if (this.pointers.size === 2) { this.pinch = { d: dist(), mpp: this.mpp }; if (press) clearTimeout(press.timer); press = null; return; }
      const [lx, ly] = local(e);
      press = { t: Date.now(), lx, ly, long: false, moved: false };
      // Long-press on the radar: drop a pin there (like Google Maps).
      press.timer = setTimeout(() => {
        if (!press || press.moved) return;
        press.long = true;
        const p = this.worldAt(press.lx, press.ly);
        navigator.vibrate && navigator.vibrate(30);
        Place.openPin(p.lat, p.lon);
      }, 600);
    });

    cv.addEventListener('pointermove', e => {
      const p = this.pointers.get(e.pointerId);
      if (!p) return;
      const dx = e.clientX - p.x, dy = e.clientY - p.y;
      p.x = e.clientX; p.y = e.clientY;
      if (press && Math.hypot(e.clientX - p.sx, e.clientY - p.sy) > 8) { press.moved = true; clearTimeout(press.timer); }
      if (this.pointers.size === 1) {
        if (S.follow && Math.hypot(e.clientX - p.sx, e.clientY - p.sy) < 6) return; // ignore tiny moves
        if (S.follow || !this.center) { this.center = this.getCenter(); setFollow(false); }
        // Screen delta → world delta (undo the view rotation).
        const r = toRad(this.rotation());
        const wx = dx * Math.cos(r) - dy * Math.sin(r);
        const wy = dx * Math.sin(r) + dy * Math.cos(r);
        this.center = this.unproject(-wx, -wy, this.center);
        this.draw();
      } else if (this.pointers.size === 2 && this.pinch) {
        this.mpp = Math.min(3000, Math.max(0.25, this.pinch.mpp * this.pinch.d / Math.max(1, dist())));
        this.draw();
      }
    });

    const end = e => {
      this.pointers.delete(e.pointerId);
      if (this.pointers.size < 2) this.pinch = null;
      if (press) {
        clearTimeout(press.timer);
        // Short tap without moving: open the info card of the tapped point.
        if (e.type === 'pointerup' && !press.moved && !press.long && Date.now() - press.t < 500) {
          const w = this.hitWaypoint(press.lx, press.ly);
          if (w) Place.openWp(w);
        }
        press = null;
      }
    };
    cv.addEventListener('pointerup', end);
    cv.addEventListener('pointercancel', end);
    cv.addEventListener('wheel', e => { e.preventDefault(); this.zoom(e.deltaY > 0 ? 1.2 : 1 / 1.2); }, { passive: false });
  }
};

/* =====================================================================
 * §12b PLACE CARD — tap a point (or long-press anywhere) to see its info
 * and pick it as the destination, like Google Maps.
 * ===================================================================== */
/* =========================================================================
 * Favourites (like Google Maps): 🏠 Home, 💼 Work and ⭐ starred places.
 * They are ordinary saved places with a `fav` mark ('home' | 'work' | 'star'),
 * so they work offline, show on the map and travel with backups.
 * ========================================================================= */
const FAV_KINDS = { home: { icon: '🏠', label: 'المنزل', cat: 'home' }, work: { icon: '💼', label: 'العمل', cat: 'work' }, star: { icon: '⭐', label: 'المفضلة' } };
const Fav = {
  get(kind) { return S.waypoints.find(w => w.fav === kind); },
  stars() { return S.waypoints.filter(w => w.fav === 'star').sort((a, b) => (b.favAt || 0) - (a.favAt || 0)); },
  all() { return ['home', 'work'].map(k => this.get(k)).filter(Boolean).concat(this.stars()); },

  async mark(w, kind) {
    if (kind === 'home' || kind === 'work') {
      const old = this.get(kind);
      if (old && old !== w) { delete old.fav; await Store.put('waypoints', old); }
    }
    if (kind) { w.fav = kind; w.favAt = Date.now(); } else { delete w.fav; delete w.favAt; }
    await Store.put('waypoints', w);
    MapView.renderWaypoints();
  },

  /** From the place card: set the shown place as home / work, or star / unstar it. */
  async fromPlace(kind) {
    const i = Place.info();
    let w = i.w;
    if (w && kind === 'star' && w.fav === 'star') { await this.mark(w, null); UI.toast('أُزيل من المفضلة'); Place.openWp(w); return; }
    if (w && (kind === 'home' || kind === 'work') && w.fav === kind) { await this.mark(w, null); UI.toast(`أُلغي تعيينه ${FAV_KINDS[kind].label}`); Place.openWp(w); return; }
    if (!w) {
      const K = FAV_KINDS[kind];
      w = { id: uid(), name: kind === 'star' ? (i.name && i.name !== 'نقطة محددة' ? i.name : 'مكان مفضل') : K.label,
            cat: K.cat || Place.guessCat(i) || 'other', lat: i.lat, lon: i.lon, alt: null, created: Date.now() };
      await Waypoints.add(w);
    }
    await this.mark(w, kind);
    navigator.vibrate && navigator.vibrate(40);
    UI.toast(kind === 'star' ? `⭐ أُضيف «${w.name}» إلى المفضلة` : `${FAV_KINDS[kind].icon} تم تعيين ${FAV_KINDS[kind].label}`);
    Place.openWp(w);
  },

  /** Tap on 🏠 / 💼: route there, or ask where it is the first time. */
  go(kind) {
    const w = this.get(kind);
    if (w) { UI.closeSheet(); PlanUI.open('wp:' + w.id, true); return; }
    this.askSet(kind);
  },
  askSet(kind) {
    const K = FAV_KINDS[kind];
    $('#fs-title').textContent = `${K.icon} تعيين ${K.label}`;
    const list = S.waypoints.filter(w => w.region !== REGION_REF).slice().sort((a, b) => (b.created || 0) - (a.created || 0)).slice(0, 30);
    $('#fs-body').innerHTML =
      `<button class="btn btn-block btn-primary" data-act="fav-here" data-k="${kind}"${S.pos ? '' : ' disabled'}>📡 موقعي الحالي${S.pos ? '' : ' (بانتظار GPS)'}</button>
       <button class="btn btn-block" style="margin-top:8px" data-act="fav-map" data-k="${kind}">🗺️ أختاره من الخريطة</button>` +
      (list.length ? `<p class="srch-h">أو من أماكنك المحفوظة</p>` + list.map(w => {
        const c = CATS[w.cat] || CATS.other;
        return `<button class="srch-item" data-act="fav-pickwp" data-k="${kind}" data-id="${w.id}"><span class="srch-ico">${c.icon}</span><span class="srch-txt"><b>${escapeHtml(w.name)}</b><br><small>${escapeHtml(c.label)}</small></span></button>`;
      }).join('') : '');
    UI.openSheet('sheet-favset');
  },
  async setHere(kind) {
    if (!S.pos) return;
    const K = FAV_KINDS[kind];
    const w = { id: uid(), name: K.label, cat: K.cat, lat: S.pos.lat, lon: S.pos.lon, alt: S.pos.alt != null ? Math.round(S.pos.alt) : null, created: Date.now() };
    await Waypoints.add(w); await this.mark(w, kind);
    UI.closeSheet(); UI.toast(`${K.icon} تم تعيين ${K.label} على موقعك الحالي`);
  },
  async setWp(kind, id) {
    const w = S.waypoints.find(x => x.id === id); if (!w) return;
    await this.mark(w, kind);
    UI.closeSheet(); UI.toast(`${FAV_KINDS[kind].icon} «${w.name}» صار ${FAV_KINDS[kind].label}`);
  },

  /** Shortcut tiles (🏠 · 💼 · starred) for the top of search and «إلى أين؟». */
  rowHtml() {
    const here = S.pos;
    const tile = (kind) => {
      const w = this.get(kind), K = FAV_KINDS[kind];
      const sub = w ? (here ? fmtDist(haversine(here.lat, here.lon, w.lat, w.lon)) : escapeHtml(w.name)) : 'اضغط للتعيين';
      return `<button type="button" class="fav-tile${w ? '' : ' unset'}" data-act="fav-go" data-k="${kind}"><i>${K.icon}</i><b>${K.label}</b><small class="ltr">${sub}</small></button>`;
    };
    const stars = this.stars().slice(0, 8).map(w => {
      const c = CATS[w.cat] || CATS.other;
      const sub = here ? fmtDist(haversine(here.lat, here.lon, w.lat, w.lon)) : '';
      return `<button type="button" class="fav-tile" data-act="fav-open" data-id="${w.id}"><i>${c.icon}<em>⭐</em></i><b>${escapeHtml(w.name)}</b><small class="ltr">${sub}</small></button>`;
    }).join('');
    return `<div class="fav-row">${tile('home')}${tile('work')}${stars}<button type="button" class="fav-tile more" data-act="fav-list"><i>⭐</i><b>المفضلة</b><small>${this.stars().length}</small></button></div>`;
  },

  /** Place-card chooser: 🏠 / 💼 / ⭐ with the current state ticked. */
  openChooser() {
    const w = Place.info().w, f = w && w.fav;
    $('#fc-home').classList.toggle('on', f === 'home');
    $('#fc-work').classList.toggle('on', f === 'work');
    $('#fc-star').classList.toggle('on', f === 'star');
    $('#fc-home b').textContent = f === 'home' ? 'إلغاء المنزل' : 'تعيين كمنزل';
    $('#fc-work b').textContent = f === 'work' ? 'إلغاء العمل' : 'تعيين كعمل';
    $('#fc-star b').textContent = f === 'star' ? 'إزالة من المفضلة' : 'إضافة إلى المفضلة';
    UI._keepPin = true;
    UI.openSheet('sheet-favpick');
  }
};

/** One line of weather on a place card (long-press anywhere): sky, temperature, wind and
 *  rain in the next hours — tap it for that place's full forecast. Online only. */
/** 🌍 Crossing a border: «🇧🇭 أهلاً بك في مملكة البحرين» in the middle of the screen + voice,
 *  and the offer of that country's offline pack. Offline outlines (Natural Earth 10 m). A new
 *  country counts after 3 fixes in a row inside it (no false alarms along the line). */
const Borders = {
  data: null, cur: null, cand: null, n: 0, loading: null,
  flag(cc) { return cc.toUpperCase().replace(/./g, ch => String.fromCodePoint(127397 + ch.charCodeAt(0))); },
  load() {
    if (this.data || this.loading) return this.loading;
    this.loading = fetch('./vector/borders.json').then(r => r.json()).then(d => { this.data = d; }).catch(() => { this.loading = null; });
    return this.loading;
  },
  inRing(r, x, y) {
    let c = false;
    for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
      const xi = r[i][0], yi = r[i][1], xj = r[j][0], yj = r[j][1];
      if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) c = !c;
    }
    return c;
  },
  at(lat, lon) {
    for (const c of this.data || []) {
      const b = c.bb; if (lon < b[0] || lon > b[2] || lat < b[1] || lat > b[3]) continue;
      if (c.r.some(r => this.inRing(r, lon, lat))) return c;
    }
    return null;
  },
  onPos(p) {
    if (!p || (p.acc || 0) > 100) return;
    if (!this.data) { this.load(); return; }
    if (Date.now() - (this._t || 0) < 3000) return; this._t = Date.now();
    const c = this.at(p.lat, p.lon); if (!c) return;                 // over the sea / causeway: wait
    if (!this.cur) { this.cur = c.cc; try { this.cur = localStorage.getItem('dkCountry') || c.cc; } catch (e) {} if (this.cur === c.cc) return; }
    if (c.cc === this.cur) { this.n = 0; return; }
    if (this.cand !== c.cc) { this.cand = c.cc; this.n = 0; }
    if (++this.n < 3) return;
    this.cur = c.cc; this.n = 0; try { localStorage.setItem('dkCountry', c.cc); } catch (e) {}
    this.announce(c);
  },
  announce(c) {
    const en = S.settings.voiceLang === 'en';
    let el = $('#border-card');
    if (!el) { el = document.createElement('div'); el.id = 'border-card'; el.className = 'border-card'; document.body.appendChild(el); }
    el.innerHTML = `<div class="bc-flag">${this.flag(c.cc)}</div><div class="bc-t">${en ? 'Welcome to' : 'أهلاً بك في'}</div><div class="bc-n">${escapeHtml(en ? c.en : c.ar)}</div>`;
    el.classList.remove('show'); void el.offsetWidth; el.classList.add('show');
    clearTimeout(this._h); this._h = setTimeout(() => el.classList.remove('show'), 6000);
    navigator.vibrate && navigator.vibrate([120, 60, 120]);
    Voice.say(en ? `You have entered ${c.en}.` : `دخلت ${c.ar}.`, { urgent: true, alert: true });
    try { Packs._offT = 0; Packs.offerHere(S.pos); } catch (e) {}
  }
};

/** ➤ One-way arrows on the map (zoom ≥ 16), drawn from the offline road graph's directions —
 *  the map tiles themselves don't know which way a street runs. Small grey chevrons along
 *  each one-way street, like Google Maps. */
const OneWayArrows = {
  cv: null,
  init() {
    const m = MapView.map; if (!m || this.cv) return;
    this.cv = document.createElement('canvas'); this.cv.className = 'ow-canvas';
    m.getContainer().appendChild(this.cv);
    const go = () => this.draw();
    m.on('moveend zoomend resize', go); m.on('movestart zoomstart', () => { if (this.cv) this.cv.style.opacity = 0; });
    setTimeout(go, 1500);
  },
  async draw() {
    const m = MapView.map, cv = this.cv; if (!m || !cv) return;
    const z = m.getZoom(), ctx = cv.getContext('2d'), sz = m.getSize(), dpr = Math.min(window.devicePixelRatio || 1, 2);
    if (cv.width !== sz.x * dpr || cv.height !== sz.y * dpr) { cv.width = sz.x * dpr; cv.height = sz.y * dpr; cv.style.width = sz.x + 'px'; cv.style.height = sz.y + 'px'; }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, sz.x, sz.y);
    if (z < 16 || S.view !== 'map' || S.settings.layer !== 'vec' || S.settings.owArrows === false) return;
    const R = OfflineRouter;
    if (!R.graphs.ksa) { if (!(window.AndroidApp || R._saved || await R.saved())) return; try { await R.load(); } catch (e) { return; } if (m.getZoom() < 16) return; }
    const g = R.graphs.ksa; if (!g || !g.dir) return;
    const bnd = m.getBounds(), [x0, y0] = R.toXY(bnd.getNorth(), bnd.getWest()), [x1, y1] = R.toXY(bnd.getSouth(), bnd.getEast());
    const C = R.CELL, seen = new Set(), lower = k => { let lo = 0, hi = g.idx.length; const v = k * 2097152; while (lo < hi) { const mid = (lo + hi) >> 1; if (g.idx[mid] < v) lo = mid + 1; else hi = mid; } return lo; };
    for (let cx = (x0 / C) | 0; cx <= ((x1 / C) | 0); cx++) for (let cy = (y0 / C) | 0; cy <= ((y1 / C) | 0); cy++) {
      const k = cx * 16384 + cy;
      for (let q = lower(k); q < g.idx.length && Math.floor(g.idx[q] / 2097152) === k; q++) { const e = g.idx[q] % 2097152; if (g.dir[e]) seen.add(e); }
    }
    const night = document.documentElement.classList.contains('night');
    ctx.fillStyle = night ? 'rgba(220,220,220,.75)' : 'rgba(90,96,104,.7)';
    const step = 90, s = z >= 18 ? 6 : 5;
    for (const e of seen) {
      let P = R.edgePts(e).map(q => { const ll = R.toLL(q[0], q[1]); return m.latLngToContainerPoint([ll[0], ll[1]]); });
      if (g.dir[e] === 2) P = P.reverse();
      let acc = step / 2;
      for (let i = 0; i < P.length - 1; i++) {
        const ax = P[i].x, ay = P[i].y, dx = P[i + 1].x - ax, dy = P[i + 1].y - ay, L = Math.hypot(dx, dy);
        if (!L) continue;
        const ux = dx / L, uy = dy / L;
        while (acc <= L) {
          const px = ax + ux * acc, py = ay + uy * acc;
          if (px > -10 && py > -10 && px < sz.x + 10 && py < sz.y + 10) {
            ctx.beginPath(); ctx.moveTo(px + ux * s, py + uy * s); ctx.lineTo(px - ux * s - uy * s * 0.8, py - uy * s + ux * s * 0.8);
            ctx.lineTo(px - ux * s * 0.35, py - uy * s * 0.35); ctx.lineTo(px - ux * s + uy * s * 0.8, py - uy * s - ux * s * 0.8); ctx.closePath(); ctx.fill();
          }
          acc += step;
        }
        acc -= L;
      }
    }
    cv.style.opacity = 1;
  }
};

/** Phone upright while guiding: the left side holds the guide card (taller with a junction
 *  view), the map buttons (layers, 3D, compass), the speed-limit sign and the speedometer.
 *  Nothing may overlap: the limit sign goes beside the speedometer, and the map buttons that
 *  don't fit are hidden until there is room again (compass first to stay, then 3D, then layers). */
const LeftFit = {
  run() {
    const b = document.body, col = document.querySelector('.fab-right'), sl = $('#sl-sign'), sp = $('#nav-spd'), g = $('#guide');
    const portrait = window.innerHeight > window.innerWidth || window.innerWidth < 640;
    const btns = col ? [...col.children] : [];
    if (!b.classList.contains('guiding') || !portrait || !sp || !g) {
      btns.forEach(x => x.classList.remove('fit-hide')); if (sl) { sl.style.left = sl.style.top = sl.style.right = sl.style.bottom = ''; } b.classList.remove('sl-side');
      return;
    }
    const sr = sp.getBoundingClientRect(); if (!sr.height) return;
    // the limit sign beside the speedometer (towards the middle of the screen), not above it
    if (sl && !sl.hidden) {
      b.classList.add('sl-side');
      const pr = (sl.offsetParent || document.body).getBoundingClientRect(), w = sl.offsetWidth || 58, h = sl.offsetHeight || 58;
      const onLeft = sr.left < window.innerWidth / 2;
      sl.style.right = sl.style.bottom = 'auto';
      sl.style.left = Math.round((onLeft ? sr.right + 10 : sr.left - 10 - w) - pr.left) + 'px';
      sl.style.top = Math.round(sr.top + (sr.height - h) / 2 - pr.top) + 'px';
    }
    // how many map buttons fit between the card and the speedometer
    btns.forEach(x => x.classList.remove('fit-hide'));
    if (!col) return;
    const cr = col.getBoundingClientRect(), one = btns.length ? (cr.height / btns.length) : 56;
    const room = sr.top - 10 - cr.top, fit = Math.max(0, Math.floor((room + 4) / one));
    const order = ['.fab-compass', '.fab-3d', '[data-act="open-layers"]'];       // kept in this order
    order.slice(fit).forEach(q => { const e = col.querySelector(q); if (e) e.classList.add('fit-hide'); });
  }
};
window.addEventListener('resize', () => setTimeout(() => LeftFit.run(), 120));

/** 🚦📷 Traffic lights and enforcement cameras (vector/cams.json, built from OpenStreetMap by the
 *  GitHub workflow; works offline). Icons on the map from zoom 14, and while driving a chime +
 *  voice for a camera ahead: «كاميرا ساهر للسرعة بعد 400 متر — السرعة المحددة 80».
 *  Only cameras mapped in OSM are known — mobile cameras and new ones are not. */
/** A driving alert sits right above the speed + road-limit widgets, on the same side — never in the middle of the map. */
function placeAlert(el) {
  if (!el) return;
  const clear = () => { el.style.top = el.style.left = el.style.right = el.style.bottom = el.style.transform = el.style.maxWidth = el.style.width = ''; };
  if (document.body.classList.contains('guiding')) {
    const g = document.getElementById('guide'), gb = g && !g.hidden ? g.getBoundingClientRect() : null, W = innerWidth, w = Math.min(340, W - 20);
    el.style.transform = 'none'; el.style.width = w + 'px'; el.style.maxWidth = 'none'; el.style.right = 'auto'; el.style.bottom = 'auto';
    el.style.left = Math.round((W - w) / 2) + 'px'; el.style.top = Math.round((gb ? gb.bottom : 90) + 8) + 'px';
    return;
  }
  el.style.top = '';
  const rs = ['tele', 'sl-sign'].map(i => document.getElementById(i)).filter(e => e && !e.hidden && getComputedStyle(e).display !== 'none').map(e => e.getBoundingClientRect()).filter(r => r.width > 0);
  if (!rs.length) { clear(); return; }
  const top = Math.min(...rs.map(r => r.top)), l = Math.min(...rs.map(r => r.left)), r = Math.max(...rs.map(r => r.right)), W = innerWidth, left = (l + r) / 2 < W / 2;
  const w = Math.min(300, W - 20);
  el.style.transform = 'none'; el.style.width = w + 'px'; el.style.maxWidth = 'none'; el.style.bottom = Math.round(innerHeight - top + 10) + 'px';
  if (left) { el.style.right = 'auto'; el.style.left = Math.max(8, Math.min(l, W - w - 8)) + 'px'; }
  else { el.style.left = 'auto'; el.style.right = Math.max(8, Math.min(W - r, W - w - 8)) + 'px'; }
}
addEventListener('resize', () => { const e = document.getElementById('cam-banner'); if (e && !e.hidden) placeAlert(e); });
const Cams = {
  d: null, loading: null, layer: null, said: new Map(),
  TYPE: { 1: ['كاميرا سرعة', 'Speed camera'], 2: ['كاميرا إشارة', 'Red-light camera'], 3: ['كاميرا حزام الأمان والجوال', 'Seat-belt camera'],
          4: ['كاميرا الجوال والحزام', 'Phone camera'], 5: ['كاميرا متوسط السرعة', 'Average-speed camera'], 9: ['كاميرا مراقبة', 'Traffic camera'] },
  load() {
    if (this.d || this.loading) return this.loading;
    this.loading = fetch('./vector/cams.json').then(r => r.ok ? r.json() : null).then(d => { this.d = d; this.draw(); }).catch(() => { this.loading = null; });
    return this.loading;
  },
  init() {
    const m = MapView.map; if (!m) return;
    this.layer = L.layerGroup().addTo(m);
    m.on('moveend zoomend', () => this.draw());
    setTimeout(() => this.load(), 2500);
  },
  icon(c) {
    const t = c[2], ms = c[3];
    const lab = t === 1 || t === 5 ? (ms ? ms : '📷') : t === 2 ? '🚦' : t === 3 || t === 4 ? (LG.ui === 'en' ? 'belt' : 'حزام') : '📷';
    const sm = MapView.map && MapView.map.getZoom() < 16;          // zoomed out: small, so they never bury the road or you
    return L.divIcon({ className: 'cam-ic cam-t' + t + (sm ? ' cam-sm' : ''), html: `<b>${lab}</b><i>📷</i>`, iconSize: sm ? [20, 20] : [30, 30], iconAnchor: sm ? [10, 10] : [15, 15] });
  },
  draw() {
    const m = MapView.map, d = this.d; if (!m || !this.layer) return;
    this.layer.clearLayers();
    if (!d || S.settings.camShow === false || m.getZoom() < 14 || S.view !== 'map') return;
    const b = m.getBounds().pad(0.1), s = b.getSouth(), n = b.getNorth(), w = b.getWest(), e = b.getEast();
    let k = 0;
    if (m.getZoom() >= 15) for (const p of d.s) {
      if (p[0] < s || p[0] > n || p[1] < w || p[1] > e) continue;
      L.marker(p, { icon: L.divIcon({ className: 'sig-ic', html: '<i></i><i></i><i></i>', iconSize: [10, 22], iconAnchor: [5, 11] }), interactive: false, keyboard: false }).addTo(this.layer);
      if (++k > 500) break;
    }
    for (const c of d.c) {
      if (c[0] < s || c[0] > n || c[1] < w || c[1] > e) continue;
      L.marker([c[0], c[1]], { icon: this.icon(c), interactive: false, keyboard: false, zIndexOffset: 500 }).addTo(this.layer);
    }
  },
  /** Elegant banner above the guidance bar: 📷 type · limit · distance counting down (yellow → orange → red). */
  banner(best, p) {
    let el = document.getElementById('cam-banner');
    if (!best) { if (el) el.hidden = true; return; }
    if (!el) {
      el = document.createElement('div'); el.id = 'cam-banner'; el.className = 'cam-banner'; el.setAttribute('role', 'alert');
      el.innerHTML = '<i>📷</i><div><b></b><small></small></div><strong class="ltr"></strong>';
      (document.getElementById('stage') || document.body).appendChild(el);
    }
    const en = S.settings.voiceLang === 'en', t = this.TYPE[best.c[2]] || this.TYPE[9], ms = best.c[3];
    const d = Math.max(0, Math.round(best.dist / 10) * 10), kmh = (p.speed || 0) * 3.6, over = ms && Math.round(kmh) > ms;
    el.querySelector('b').textContent = en ? `${t[1]} ahead` : `${t[0]} أمامك — نراقبك`;
    el.querySelector('small').textContent = over ? (en ? `Slow down — limit ${ms}` : `خفّف السرعة — المسموح ${ms}`) : (ms ? (en ? `Limit ${ms}` : `السرعة المحددة ${ms}`) : (en ? 'Watch your speed' : 'انتبه لسرعتك'));
    el.querySelector('strong').textContent = d + (en ? ' m' : ' م');
    el.className = 'cam-banner ' + (over || d <= 150 ? 'red' : d <= 300 ? 'orange' : 'yellow');
    el.hidden = false;
    placeAlert(el);
  },
  onPos(p) {
    if (!this.d) { this.load(); return; }
    if (S.settings.camAlert === false || !p || (p.speed || 0) < 5 || p.course == null) { this.banner(null); return; }
    const now = Date.now(); if (now - (this._t || 0) < 700) return; this._t = now;
    const cosLat = Math.cos(p.lat * Math.PI / 180), win = 0.006;
    let best = null;
    for (const c of this.d.c) {
      if (Math.abs(c[0] - p.lat) > win || Math.abs(c[1] - p.lon) > win / cosLat) continue;
      const dist = haversine(p.lat, p.lon, c[0], c[1]); if (dist > 600 || dist < 15) continue;
      let dh = Math.abs(((bearing(p.lat, p.lon, c[0], c[1]) - p.course) + 540) % 360 - 180);
      if (dh > 30) continue;                                       // ahead of you only
      if (c[4] >= 0) { const dd = Math.abs(((c[4] - p.course) + 540) % 360 - 180); if (dd > 60 && dd < 120) continue; }   // facing across the road
      if (!best || dist < best.dist) best = { c, dist };
    }
    if (!best || best.dist > 400) { this.banner(null); return; }   // the alert starts 400 m before the camera
    this.banner(best, p);
    const id = best.c[0] + ',' + best.c[1], last = this.said.get(id);
    if (last && now - last < 5 * 60e3) return;
    this.said.set(id, now);
    const en = S.settings.voiceLang === 'en', t = this.TYPE[best.c[2]] || this.TYPE[9], ms = best.c[3];
    const dist = Math.round(best.dist / 50) * 50;
    const txt = en ? `${t[1]} in ${Voice.dist(dist, 'en')}${ms ? `. Limit ${ms}` : ''}.` : `${t[0]} بعد ${Voice.dist(dist, 'ar')}${ms ? `، السرعة المحددة ${ms}` : ''}.`;
    try { SpeedLimit.beep(); } catch (e) {}
    Voice.say(txt, { urgent: true, alert: true });
  }
};

/** The private camp route (start at النجبية + «مدخل المخيم») used to come with the app (until
 *  v3.1.3) and stays on every device that loaded it. Removed once from every device except the
 *  owner's: a device whose radio name is هشام / Hisham, or one opened once with #dk-owner (that
 *  link also puts the route back if it was removed). */
const CampClean = {
  W: [['بداية الطريق (النجبية)', 25.9790278, 48.7985, 'meet'], ['مدخل المخيم', 26.0010556, 48.5308889, 'camp']],
  T: 'طريق المخيم (النجبية ← المخيم)',
  owner() {
    let o = false; try { o = localStorage.getItem('dkOwner') === '1'; } catch (e) {}
    return o || /هشام|hisham/i.test(S.settings.radioName || '');
  },
  isCamp(w) { return this.W.some(c => (w.name === c[0] || (w.name || '').includes('النجبية') || w.name === 'مدخل المخيم') && haversine(w.lat, w.lon, c[1], c[2]) < 2000); },
  async run() {
    if (/dk-owner/.test(location.hash)) { try { localStorage.setItem('dkOwner', '1'); } catch (e) {} history.replaceState(null, '', location.pathname); await this.restore(); return; }
    let done = null; try { done = localStorage.getItem('dkCampClean'); } catch (e) {}
    if (done) return;
    if (this.owner()) { try { localStorage.setItem('dkCampClean', 'owner'); } catch (e) {} return; }
    let n = 0;
    for (const w of S.waypoints.filter(w => this.isCamp(w))) { await Store.del('waypoints', w.id).catch(() => {}); n++; }
    S.waypoints = S.waypoints.filter(w => !this.isCamp(w));
    for (const t of S.tracks.filter(t => t.name === this.T || /طريق المخيم/.test(t.name || ''))) { await Store.del('tracks', t.id).catch(() => {}); n++; }
    S.tracks = S.tracks.filter(t => !(t.name === this.T || /طريق المخيم/.test(t.name || '')));
    try { localStorage.setItem('dkCampClean', 'done'); } catch (e) {}
    if (n) try { scheduleWpBackup(); } catch (e) {}
  },
  async restore() {
    let n = 0;
    for (const c of this.W) {
      if (S.waypoints.some(w => w.name === c[0])) continue;
      const w = { id: uid(), name: c[0], cat: c[3], lat: c[1], lon: c[2], alt: null, created: Date.now() };
      await Store.put('waypoints', w); S.waypoints.push(w); n++;
    }
    if (n) { try { MapView.renderWaypoints(); Lists.render(); } catch (e) {} setTimeout(() => UI.toast('✔ أُعيدت نقاط المخيم إلى هذا الجهاز'), 1500); }
  }
};

/** 🎬 Trip simulation: drives the chosen route with a pretend GPS so you can see and hear
 *  the whole guidance before the trip — at real road speeds ×1 … ×16, pause, stop. The real
 *  GPS is set aside meanwhile and nothing is recorded. */
const Sim = {
  on: false, paused: false, x: 4, s: 0, timer: null, plan: null, lastT: 0,
  start(plan) {
    if (!plan || !plan.pts || plan.pts.length < 2) return;
    this.end(true);
    this.plan = plan; this.on = true; this.paused = false; this.s = 0; S.sim = true;
    const pts = plan.pts, cum = [0];
    for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + haversine(pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1]));
    this.cum = cum;
    // speed of each piece: the router's typical time if known, else by surface
    this.v = pts.slice(1).map((p, i) => {
      const len = cum[i + 1] - cum[i], tt = plan.segT && plan.segT[i];
      let v = tt > 0 ? len / tt : ((plan.segKind && plan.segKind[i] && plan.segKind[i] !== 'road') ? 30 / 3.6 : 60 / 3.6);
      return Math.max(15 / 3.6, Math.min(v, 130 / 3.6));
    });
    this.emit(0);                                       // stand at the start, then start guidance
    Guide.setPlan(plan); setFollow(true);
    $('#sim-bar').hidden = false; document.body.classList.add('simulating'); this.paint();
    this.lastT = performance.now();
    this.timer = setInterval(() => this.tick(), 250);
    UI.toast('🎬 بدأت المحاكاة — اختر السرعة من الشريط في الأعلى', 4000);
  },
  at(s) {
    const cum = this.cum, pts = this.plan.pts;
    let i = 1; while (i < cum.length - 1 && cum[i] < s) i++;
    const seg = cum[i] - cum[i - 1] || 1, f = Math.max(0, Math.min(1, (s - cum[i - 1]) / seg));
    const a = pts[i - 1], b = pts[i];
    return { lat: a[0] + (b[0] - a[0]) * f, lon: a[1] + (b[1] - a[1]) * f, hd: bearing(a[0], a[1], b[0], b[1]), v: this.v[i - 1] };
  },
  emit(dt) {
    const p = this.at(this.s);
    GPS.onPos({ _sim: true, timestamp: Date.now(), coords: { latitude: p.lat, longitude: p.lon, accuracy: 5, altitude: null, speed: this.paused ? 0 : p.v, heading: p.hd } });
  },
  tick() {
    const now = performance.now(), dt = Math.min((now - this.lastT) / 1000, 1); this.lastT = now;
    if (!this.on || this.paused) return;
    const total = this.cum[this.cum.length - 1];
    this.s = Math.min(total, this.s + this.at(this.s).v * this.x * dt);
    this.emit(dt);
    if (this.s >= total) { this.paused = true; this.paint(); }        // at the end: arrival card takes over
  },
  paint() {
    setTxt($('#sim-pp'), this.paused ? '▶' : '⏸');
    document.querySelectorAll('#sim-sp button').forEach(b => b.classList.toggle('on', +b.dataset.x === this.x));
  },
  end(quiet) {
    if (!this.on) return;
    this.ending = true;
    clearInterval(this.timer); this.timer = null; this.on = false; S.sim = false;
    $('#sim-bar').hidden = true; document.body.classList.remove('simulating');
    if (S.target) Guide.stop();
    this.ending = false;
    S.pos = null;
    if (S.realPos) GPS.onPos(S.realPos);                // back to where you really are
    if (!quiet) UI.toast('⏹ انتهت المحاكاة');
  }
};

/** Arrival: a card in the middle of the screen, then guidance ends by itself after 10 s
 *  («متابعة التوجيه» keeps it on — e.g. to look for parking). */
const Arrive = {
  timer: null, kept: false,
  show(t) {
    if (this.kept) return;
    const el = $('#arrive-dlg'); if (!el) return;
    const mins = t.t0 ? Math.max(1, Math.round((Date.now() - t.t0) / 60000)) : 0;
    const km = t.cum && t.cum.length ? t.cum[t.cum.length - 1] : 0;
    setTxt($('#ad-name'), t.name || '');
    setTxt($('#ad-sum'), [mins ? '⏱ ' + (mins >= 60 ? Math.floor(mins / 60) + ' س ' + (mins % 60) + ' د' : mins + ' دقيقة') : '', km ? '🛣️ ' + fmtDist(km) : '',
      '🕐 ' + new Date().toLocaleTimeString('ar-SA-u-nu-latn', { hour: 'numeric', minute: '2-digit' })].filter(Boolean).join('   ·   '));
    el.hidden = false;
    let n = 10; setTxt($('#ad-count'), String(n));
    clearInterval(this.timer);
    this.timer = setInterval(() => {
      n--; setTxt($('#ad-count'), String(Math.max(0, n)));
      if (n <= 0) { this.hide(); Guide.stop(); UI.toast('🎯 انتهى التوجيه — وصلت', 4000); }
    }, 1000);
  },
  hide() { clearInterval(this.timer); this.timer = null; const el = $('#arrive-dlg'); if (el) el.hidden = true; }
};

const PlaceWx = {
  cache: new Map(),
  dir(deg) { return deg == null ? '' : ['شمالية', 'شمالية شرقية', 'شرقية', 'جنوبية شرقية', 'جنوبية', 'جنوبية غربية', 'غربية', 'شمالية غربية'][Math.round(((deg % 360) + 360) % 360 / 45) % 8]; },
  async load(lat, lon) {
    const el = $('#pl-wx'); if (!el) return;
    if (navigator.onLine === false) { el.hidden = true; return; }
    const key = lat.toFixed(2) + ',' + lon.toFixed(2);
    this.at = { lat, lon };
    let d = this.cache.get(key);
    if (!d || Date.now() - d._t > 15 * 60e3) {
      el.hidden = false; el.innerHTML = '<span class="pw-ic">⏳</span><span class="pw-t">جارٍ تحميل الطقس هنا…</span>';
      try {
        const u = `https://api.open-meteo.com/v1/forecast?latitude=${lat.toFixed(3)}&longitude=${lon.toFixed(3)}` +
          '&current=temperature_2m,weather_code,wind_speed_10m,wind_direction_10m,wind_gusts_10m,precipitation' +
          '&hourly=precipitation_probability,precipitation&forecast_hours=6' +
          '&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,wind_speed_10m_max&forecast_days=7&timezone=auto&wind_speed_unit=kmh';
        const ctl = new AbortController(), to = setTimeout(() => ctl.abort(), 10000);
        d = await (await fetch(u, { signal: ctl.signal })).json(); clearTimeout(to);
        if (!d.current) throw new Error('bad');
        d._t = Date.now(); this.cache.set(key, d);
      } catch (e) { if (this.at.lat === lat && this.at.lon === lon) el.hidden = true; return; }
    }
    if (this.at.lat !== lat || this.at.lon !== lon) return;       // another place was opened meanwhile
    const c = d.current, w = Overlays.wmo(c.weather_code), r = v => v == null ? '–' : Math.round(v);
    const h = d.hourly || {}, pp = Math.max(0, ...(h.precipitation_probability || []).filter(v => v != null));
    const mm = (h.precipitation || []).reduce((a, v) => a + (v || 0), 0);
    const wind = c.wind_speed_10m;
    const windTxt = wind == null ? '' : wind < 2 ? 'هادئ' : `${r(wind)} كم/س ${this.dir(c.wind_direction_10m)}`.trim() + (c.wind_gusts_10m > wind + 15 ? ` (هبّات ${r(c.wind_gusts_10m)})` : '');
    const rain = c.precipitation > 0 ? `🌧️ ${c.precipitation} مم الآن` : pp >= 20 ? `💧 مطر محتمل ${pp}%${mm >= 0.1 ? ' · ' + mm.toFixed(1) + ' مم' : ''} خلال 6 س` : '';
    const warn = wind >= 40 || c.wind_gusts_10m >= 55 ? ' pw-warn' : '';
    el.hidden = false;
    el.className = 'pl-wx' + warn;
    el.innerHTML = `<span class="pw-ic">${w[0]}</span><span class="pw-t"><b class="ltr">${r(c.temperature_2m)}°</b> ${w[1]}</span>` +
      (windTxt ? `<span class="pw-x">💨 ${windTxt}</span>` : '') + (rain ? `<span class="pw-x">${rain}</span>` : '') + '<span class="pw-go">›</span>';
    const dl = d.daily;                                      // the next 7 days, small
    if (dl && dl.time) el.innerHTML += '<span class="pw-days">' + dl.time.map((t, k) => {
      const dn = k === 0 ? 'اليوم' : new Date(t + 'T12:00').toLocaleDateString('ar-SA', { weekday: 'short' });
      const p = dl.precipitation_probability_max ? dl.precipitation_probability_max[k] : 0, wd = dl.wind_speed_10m_max ? dl.wind_speed_10m_max[k] : 0;
      return `<i><small>${dn}</small><em>${Overlays.wmo(dl.weather_code[k])[0]}</em><b class="ltr">${r(dl.temperature_2m_max[k])}°</b><small class="ltr">${r(dl.temperature_2m_min[k])}°</small>${p >= 20 ? `<small class="pw-p">💧${p}%</small>` : wd >= 35 ? `<small class="pw-p">💨${r(wd)}</small>` : '<small>&nbsp;</small>'}</i>`;
    }).join('') + '</span>';
  }
};

/** Height above sea level of any point: Terrarium tile (z12 ≈ 38 m/pixel), served from the offline pack when saved. */
const Elev = {
  _c: {},
  async at(lat, lon) {
    for (const z of [12, 10, 8]) {
      const n = 2 ** z, fx = (lon + 180) / 360 * n, r = toRad(lat), fy = (1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * n;
      const x = Math.floor(fx), y = Math.floor(fy), key = z + '/' + x + '/' + y;
      try {
        let cv = this._c[key];
        if (!cv) {
          const img = await new Promise((res, rej) => { const im = new Image(); im.crossOrigin = 'anonymous'; im.onload = () => res(im); im.onerror = rej; im.src = `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${key}.png`; });
          cv = document.createElement('canvas'); cv.width = cv.height = 256; cv.getContext('2d', { willReadFrequently: true }).drawImage(img, 0, 0);
          const ks = Object.keys(this._c); if (ks.length > 20) delete this._c[ks[0]];
          this._c[key] = cv;
        }
        const d = cv.getContext('2d').getImageData(Math.min(255, Math.floor((fx - x) * 256)), Math.min(255, Math.floor((fy - y) * 256)), 1, 1).data;
        return Math.round(d[0] * 256 + d[1] + d[2] / 256 - 32768);
      } catch (e) {}
    }
    return null;
  }
};

const Place = {
  cur: null,

  openWp(w) { this.cur = { type: 'wp', w }; S.pin = null; this.redrawPin(); this.render(); },
  openPin(lat, lon) { this.cur = { type: 'pin', lat, lon }; S.pin = { lat, lon }; this.redrawPin(); this.render(); },

  /** Long-press: a saved place right there → its card; a named place nearby (map label,
   *  fuel station) → card with its name; otherwise an unnamed dropped pin. */
  async openAt(lat, lon) {
    const near = (a, b) => haversine(lat, lon, a, b);
    const wp = S.waypoints.filter(w => near(w.lat, w.lon) < 35).sort((a, b) => near(a.lat, a.lon) - near(b.lat, b.lon))[0];
    if (wp) { this.openWp(wp); return; }
    this.openPin(lat, lon);                                   // show at once; name it if we find one
    let best = null, bd = 60;
    if (typeof Poi !== 'undefined') { const h = Poi.near(lat, lon, bd, Object.keys(POI_KINDS).filter(k => Poi.on(k)))[0]; if (h) { bd = h.d; best = { name: Poi.title(h.k, h.p), icon: POI_KINDS[h.k].icon, label: Poi.sub(h.k, h.p), lat: h.p[0], lon: h.p[1] }; } }
    try {
      const j = await Search.load();
      if (j) {
        const dLat = 0.0006, dLon = 0.0007;
        for (let i = 0; i < j.d.length; i++) {
          const r = j.d[i];
          if (Math.abs(r[2] - lat) > dLat || Math.abs(r[3] - lon) > dLon) continue;
          const d = near(r[2], r[3]);
          if (d < bd) { const [lbl, ico] = Search.label(j.kindKey[r[4]], j.kindLayer[r[4]]); bd = d; best = { name: r[0], icon: ico, label: lbl, lat, lon }; }
        }
      }
    } catch (e) {}
    if (best && this.cur && this.cur.type === 'pin' && this.cur.lat === lat && this.cur.lon === lon) {
      this.cur = { type: 'pin', lat, lon, name: best.name, icon: best.icon, label: best.label };
      this.render();
    }
  },
  /** A named place from the offline search (not saved yet). */
  openNamed(r) { this.cur = { type: 'pin', lat: r.lat, lon: r.lon, name: r.name, icon: r.icon, label: r.label }; S.pin = { lat: r.lat, lon: r.lon }; this.redrawPin(); this.render(); },

  redrawPin() { MapView.showPin(); Radar.draw(); },
  clearPin() { if (S.pin) { S.pin = null; this.redrawPin(); } },

  /** Coordinates, name and icon of the current place. */
  info() {
    const c = this.cur;
    if (c.type === 'wp') {
      const cat = CATS[c.w.cat] || CATS.other;
      return { lat: c.w.lat, lon: c.w.lon, name: c.w.name, icon: cat.icon, label: c.w.fav ? `${FAV_KINDS[c.w.fav].icon} ${FAV_KINDS[c.w.fav].label} · ${cat.label}` : cat.label, w: c.w };
    }
    return { lat: c.lat, lon: c.lon, name: c.name || 'نقطة محددة', icon: c.icon || '📌', label: c.label || 'دبوس من الخريطة' };
  },

  render() {
    const i = this.info();
    $('#pl-title').textContent = `${i.icon} ${i.name}`;
    const w = i.w;
    let meta = `<div class="pl-row">${escapeHtml(i.label)}${w && w.region ? ' · ' + escapeHtml(w.region) : ''} ${w ? verifyBadge(w) : ''}</div>`;
    if (S.pos) {
      const d = haversine(S.pos.lat, S.pos.lon, i.lat, i.lon), b = bearing(S.pos.lat, S.pos.lon, i.lat, i.lon);
      meta += `<div class="pl-dist"><b class="ltr">${fmtDist(d)}</b> · <span class="ltr">${Math.round(b)}°</span> ${cardinal(b)} <small>(خط مستقيم)</small></div>`;
    }
    meta += `<div class="pl-coords ltr">${i.lat.toFixed(6)}, ${i.lon.toFixed(6)}<br>${toDMS(i.lat, true)}  ${toDMS(i.lon, false)}</div>`;
    if (w && w.photo) meta += `<img class="pl-photo" src="${w.photo}" data-act="photo-zoom" alt="">`;
    if (w && w.note) meta += `<div class="pl-note">${escapeHtml(w.note)}</div>`;
    if (w && Router.findApproachTrack(w)) meta += '<div class="pl-note">〰 لها مسار غير معبّد محفوظ — «الاتجاهات» تستخدمه تلقائياً</div>';
    $('#pl-meta').innerHTML = meta;
    PlaceWx.load(i.lat, i.lon);
    this.eta(i);
    { const k = i.lat.toFixed(5) + ',' + i.lon.toFixed(5); this._elK = k;
      Elev.at(i.lat, i.lon).then(m => { if (m == null || this._elK !== k) return; const box = $('#pl-meta'); if (box) box.insertAdjacentHTML('beforeend', `<div class="pl-row">⛰️ الارتفاع عن سطح البحر: <b class="ltr">${m} م</b></div>`); }); }
    $('#pl-save').hidden = !!w;
    { const f = w && w.fav, b = $('#pl-fav'); if (b) { b.querySelector('i').textContent = f === 'home' ? '🏠' : f === 'work' ? '💼' : f === 'star' ? '⭐' : '☆'; b.querySelector('span').textContent = f ? FAV_KINDS[f].label : 'مفضلة'; b.classList.toggle('on', !!f); } }
    $('#pl-photo').hidden = !w;
    $('#pl-photo span').textContent = w && w.photo ? 'تغيير الصورة' : 'صورة';
    $('#pl-photo-del').hidden = !(w && w.photo);
    UI._keepPin = true;                  // re-opening the card must not drop the new pin
    UI.openSheet('sheet-place');
  },

  /** «🚗 12 د · 8.4 كم» under the title, like Google: by road if it can be worked out quickly
   *  (offline graph already loaded, or the online router), else an estimate from the distance. */
  async eta(i) {
    const el = $('#pl-eta'); if (!el) return;
    if (!S.pos) { el.hidden = true; return; }
    const key = i.lat.toFixed(5) + ',' + i.lon.toFixed(5); this._etaK = key;
    const show = (sec, m, approx) => {
      if (this._etaK !== key) return;
      const mins = Math.max(1, Math.round(sec / 60));
      el.innerHTML = `🚗 <b>${approx ? '≈ ' : ''}${mins >= 60 ? Math.floor(mins / 60) + ' س ' + (mins % 60) + ' د' : mins + ' د'}</b> · <span class="ltr">${fmtDist(m)}</span>`;
      el.hidden = false;
    };
    const d = haversine(S.pos.lat, S.pos.lon, i.lat, i.lon);
    show(d * 1.35 / (d > 30000 ? 25 : 12), d * 1.35, true);                 // first a quick guess…
    if (d > 400000) return;
    try {                                                                     // …then the road one
      const a = { lat: S.pos.lat, lon: S.pos.lon }, b = { lat: i.lat, lon: i.lon };
      let r = null;
      if (OfflineRouter.g) r = await OfflineRouter.route(a, b, 'fastest');
      else if (navigator.onLine !== false && !(Date.now() - (Router._netFail || 0) < 120000)) r = await Router.osrm(a, b);
      if (r && r.duration) show(r.duration, r.distance, false);
    } catch (e) {}
  },
  /** «البدء»: work out the route and start guidance straight away. */
  start() { PlanUI._autoGo = true; this.route(); },
  route() {
    UI._keepPin = true;
    const i = this.info();
    if (i.w) PlanUI.open('wp:' + i.w.id, true);
    else PlanUI.open('coord', true, `${i.lat.toFixed(6)}, ${i.lon.toFixed(6)}`);
  },
  direct() {
    const i = this.info();
    Guide.setPoint(`${i.icon} ${i.name}`, i.lat, i.lon, i.w ? { wpId: i.w.id } : {});
    this.clearPin();
  },
  save() {
    UI._keepPin = true; const i = this.info(); Waypoints.openForm(i.lat, i.lon);
    const g = this.guessCat(i);
    if (g) Waypoints.selectCat(g);
    if (this.cur && this.cur.name) $('#wp-name').value = this.cur.name.slice(0, 40);
    const sel = $('#wp-cats .cat.sel'); if (sel && sel.scrollIntoView) try { sel.scrollIntoView({ block: 'nearest' }); } catch (e) {}
  },
  /** Pick the closest save-category from the place's type/name (mosque, museum, fuel …). */
  guessCat(i) {
    if (!i || i.w) return null;
    const t = `${i.label || ''} ${i.name || ''} ${i.icon || ''}`;
    const rules = [['mosque', /مسجد|جامع|mosque|🕌/i], ['museum', /متحف|museum|🏛/i], ['fuel', /وقود|بنزين|محطة|fuel|⛽/i],
      ['hospital', /مستشفى|طوارئ|hospital|🏥/i], ['pharmacy', /صيدلي|pharmacy|💊/i], ['school', /مدرس|جامعة|كلية|school|🏫|🎓/i],
      ['restaurant', /مطعم|restaurant|🍽/i], ['cafe', /مقهى|كوفي|قهوة|cafe|☕/i], ['hotel', /فندق|شقق|نزل|hotel|🏨/i],
      ['shop', /سوق|متجر|بقال|مركز تسوق|shop|mall|🛒|🛍/i], ['bank', /بنك|مصرف|صراف|bank|atm|🏦/i], ['police', /شرطة|أمن|police|🚓/i],
      ['airport', /مطار|airport|✈/i], ['park', /حديقة|منتزه|park|🌳/i], ['heritage', /أثر|قلعة|قصر|تراث|حصن|heritage|🏰/i],
      ['mountain', /جبل|mountain|⛰/i], ['valley', /وادي|شعيب|valley/i], ['rawdah', /روضة|رياض/i], ['well', /بئر|عين|well/i],
      ['village', /قرية|هجرة|حي |مدينة|village|town|🏘/i], ['farm', /مزرعة|farm/i], ['repair', /ورشة|تشليح|إطارات|repair/i]];
    const byType = `${i.label || ''} ${i.icon || ''}`;          // the place's type wins over words in its name
    for (const [k, re] of rules) if (CATS[k] && re.test(byType)) return k;
    for (const [k, re] of rules) if (CATS[k] && re.test(t)) return k;
    return null;
  },
  whatsapp() {
    const i = this.info();
    const text = `${i.name || 'موقع'}\n${Share.gmaps(i.lat, i.lon)}`;
    window.open('https://wa.me/?text=' + encodeURIComponent(text), '_blank');
  },
  sendMine() { const i = this.info(); Share.send({ name: i.name || 'موقع', lat: i.lat, lon: i.lon }); },
  share() {
    const i = this.info(), url = Share.gmaps(i.lat, i.lon);
    const text = `${i.name || 'موقع'}\n${url}`;
    if (navigator.share) navigator.share({ title: i.name || 'موقع', text, url }).catch(() => {});
    else if (navigator.clipboard) navigator.clipboard.writeText(text).then(() => UI.toast('تم نسخ رابط الموقع'), () => UI.toast(url));
    else UI.toast(url);
  },
  copy() {
    const i = this.info(), txt = `${i.lat.toFixed(6)}, ${i.lon.toFixed(6)}`;
    if (navigator.clipboard) navigator.clipboard.writeText(txt).then(() => UI.toast('تم نسخ الإحداثيات: ' + txt), () => UI.toast(txt));
    else UI.toast(txt);
  }
};

/* =====================================================================
 * §13 OFFLINE TILES — «حفظ المنطقة للعمل بدون إنترنت»
 * ---------------------------------------------------------------------
 * Enumerates every XYZ tile covering the visible bounds for zoom levels
 * zMin…zMax, downloads them 6 at a time and stores them in the same
 * Cache Storage bucket the Service Worker reads from. Tiles already
 * cached are skipped, so re-running a download only fetches gaps.
 * ===================================================================== */
const Offline = {
  running: false,
  abort: false,

  lon2x(lon, z) { return Math.floor((lon + 180) / 360 * 2 ** z); },
  lat2y(lat, z) {
    const r = toRad(Math.max(-85.0511, Math.min(85.0511, lat)));
    return Math.floor((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * 2 ** z);
  },

  currentBounds() {
    if (S.view === 'map' && MapView.map) {
      const st = $('#stage');
      if (st && st.classList.contains('v3d')) {        // 3D: the visible screen, not the enlarged tilted map
        const r = st.getBoundingClientRect(), pts = [[r.left, r.top + r.height * 0.2], [r.right, r.top + r.height * 0.2], [r.left, r.bottom], [r.right, r.bottom]].map(p => MapView.screenToLatLng(p[0], p[1]));
        return { n: Math.max(...pts.map(p => p.lat)), s: Math.min(...pts.map(p => p.lat)), w: Math.min(...pts.map(p => p.lng)), e: Math.max(...pts.map(p => p.lng)) };
      }
      const b = MapView.map.getBounds();
      return { n: b.getNorth(), s: b.getSouth(), w: b.getWest(), e: b.getEast() };
    }
    return Radar.getBounds();
  },

  count(b, zmin, zmax) {
    let n = 0;
    for (let z = zmin; z <= zmax; z++) {
      const nx = this.lon2x(b.e, z) - this.lon2x(b.w, z) + 1;
      const ny = this.lat2y(b.s, z) - this.lat2y(b.n, z) + 1;
      n += nx * ny;
    }
    return n;
  },

  *tiles(b, zmin, zmax) {
    for (let z = zmin; z <= zmax; z++) {
      const x0 = this.lon2x(b.w, z), x1 = this.lon2x(b.e, z);
      const y0 = this.lat2y(b.n, z), y1 = this.lat2y(b.s, z);
      for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) yield { z, x, y };
    }
  },

  tileUrl(layerKey, t) {
    const def = LAYERS[layerKey];
    return tileKey(def.url
      .replace('{s}', def.subs ? def.subs[0] : '')
      .replace('{z}', t.z).replace('{x}', t.x).replace('{y}', t.y));
  },

  /** Whole-country download: the highest zoom whose estimated size stays reasonable (the person sees the MB before starting). */
  presetCountry() {
    const c = COUNTRIES.find(x => x.iso === $('#dl-country').value); if (!c) return;
    const lay = $('#dl-cmap').value, kb = LAYERS[lay].kbPerTile, zmin = lay === 'elev' ? 6 : 5, cap = lay === 'elev' ? 13 : 17, budget = Math.min(MAX_DOWNLOAD_MB, lay === 'elev' ? 150 : 400);
    this.bounds = { s: c.s, n: c.n, w: c.w, e: c.e };
    let z = zmin; for (let t = zmin; t <= cap; t++) { if (this.count(this.bounds, zmin, t) * kb / 1024 <= budget) z = t; else break; }
    $('#dl-layer').value = lay; $('#dl-zmin').value = zmin; $('#dl-zmax').value = Math.max(zmin, z);
    this.estimate();
    $('#dl-status').textContent = `${c.name} كاملة — ${LAYERS[lay].name} · تكبير ${zmin}–${Math.max(zmin, z)} — اضغط «ابدأ التنزيل»`;
    try { $('#dl-foot') || document.querySelector('.dl-foot').scrollIntoView({ block: 'nearest', behavior: 'smooth' }); } catch (e) {}
  },

  /** Fill the download sheet selects and show the estimate. */
  openSheet() {
    const cs = $('#dl-country');
    if (cs && !cs.options.length) { let g = '', o = ''; COUNTRIES.forEach(c => { if (c.grp !== g) { if (g) o += '</optgroup>'; g = c.grp; o += `<optgroup label="${g}">`; } o += `<option value="${c.iso}">${c.name}</option>`; }); cs.innerHTML = o + '</optgroup>'; cs.value = 'SA'; }
    if (!('caches' in window)) { UI.toast('التخزين غير متاح — افتح التطبيق عبر HTTPS'); return; }
    $('#dl-layer').innerHTML = LAYER_ORDER.concat(['elev']).map(k =>
      `<option value="${k}" ${k === S.settings.layer ? 'selected' : ''}>${LAYERS[k].name}</option>`).join('');
    const zOpts = sel => Array.from({ length: 13 }, (_, i) => i + 5)
      .map(z => `<option value="${z}" ${z === sel ? 'selected' : ''}>${z}</option>`).join('');
    $('#dl-zmin').innerHTML = zOpts(12);
    $('#dl-zmax').innerHTML = zOpts(16);
    $('#dl-status').textContent = '';
    $('#dl-progress').hidden = true;
    this.bounds = this.currentBounds();
    this.estimate();
    UI.openSheet('sheet-dl');
  },

  /** «حفظ المعروض على الشاشة فقط»: exactly the area on screen, the current map type,
   *  from the current zoom to two levels closer — and start right away. */
  presetScreen() {
    this.bounds = this.currentBounds();
    const z = MapView.map ? Math.floor(MapView.map.getZoom()) : 13;
    const lay = LAYER_ORDER.includes(S.settings.layer) ? S.settings.layer : 'sat';
    $('#dl-layer').value = lay;
    $('#dl-zmin').value = Math.min(17, Math.max(5, z));
    $('#dl-zmax').value = Math.min(17, Math.max(5, z + 2));
    const { tooMany } = this.estimate();
    $('#dl-status').textContent = `المنطقة: المعروض على الشاشة فقط (${LAYERS[lay].name} · تكبير ${$('#dl-zmin').value}–${$('#dl-zmax').value})`;
    if (!tooMany) this.start();
  },

  /** Preset: coarse terrain for the whole Kingdom (background layer). */
  presetKSA() {
    this.bounds = { ...KSA_BOUNDS };
    $('#dl-layer').value = BG_LAYER;
    $('#dl-zmin').value = 5;
    $('#dl-zmax').value = BG_MAX_ZOOM;
    this.estimate();
    $('#dl-status').textContent = 'المنطقة: المملكة كاملة — اضغط «ابدأ التنزيل»';
  },

  /** Preset: elevations (metres above sea level) for the whole Kingdom → contour lines offline. */
  presetKSAElev() {
    this.bounds = { ...KSA_BOUNDS };
    $('#dl-layer').value = 'elev';
    $('#dl-zmin').value = 6;
    $('#dl-zmax').value = 10;
    this.estimate();
    $('#dl-status').textContent = 'المنطقة: المملكة كاملة (ارتفاعات عن سطح البحر) — يُفضّل واي فاي — اضغط «ابدأ التنزيل»';
  },

  /** Preset: elevations → offline contour lines for one Gulf country. Smaller countries get more
   *  detail (higher zoom) for about the same size; the estimate below the buttons shows the MB. */
  presetGccElev(cc) {
    const C = { KW: ['الكويت', 28.5, 30.12, 46.5, 48.5, 12], BH: ['البحرين', 25.75, 26.35, 50.35, 50.85, 14],
      QA: ['قطر', 24.45, 26.2, 50.7, 51.7, 13], AE: ['الإمارات', 22.6, 26.1, 51.5, 56.4, 12], OM: ['عُمان', 16.6, 26.45, 51.9, 59.9, 11] }[cc];
    if (!C) return;
    this.bounds = { s: C[1], n: C[2], w: C[3], e: C[4] };
    $('#dl-layer').value = 'elev';
    $('#dl-zmin').value = 6;
    $('#dl-zmax').value = C[5];
    this.estimate();
    $('#dl-status').textContent = `المنطقة: ${C[0]} كاملة (ارتفاعات للكنتور، تكبير 6–${C[5]}) — يُفضّل واي فاي — اضغط «ابدأ التنزيل»`;
  },

  /** Preset: satellite imagery for the whole Kingdom up to zoom 11 (smallest useful full map). */
  presetKSASat() {
    this.bounds = { ...KSA_BOUNDS };
    $('#dl-layer').value = 'sat';
    $('#dl-zmin').value = 5;
    $('#dl-zmax').value = BG_SAT_MAX_ZOOM;
    this.estimate();
    $('#dl-status').textContent = 'المنطقة: المملكة كاملة (قمر صناعي) — يُفضّل واي فاي — اضغط «ابدأ التنزيل»';
  },

  estimate() {
    let zmin = +$('#dl-zmin').value, zmax = +$('#dl-zmax').value;
    if (zmin > zmax) [zmin, zmax] = [zmax, zmin];
    const n = this.count(this.bounds, zmin, zmax);
    const mb = n * LAYERS[$('#dl-layer').value].kbPerTile / 1024;
    const tooMany = mb > MAX_DOWNLOAD_MB;
    $('#dl-est').textContent = `${n.toLocaleString('en')} مربع ≈ ${mb.toFixed(mb < 10 ? 1 : 0)} ميجابايت` +
      (tooMany ? ` — أكثر من الحد (${MAX_DOWNLOAD_MB} ميجابايت): قرّب الخريطة أو قلّل مستوى التكبير` : '');
    $('#dl-start').disabled = tooMany || this.running;
    return { n, zmin, zmax, tooMany };
  },

  async start() {
    if (this.running) return;
    const { n, zmin, zmax, tooMany } = this.estimate();
    if (tooMany) return;
    const layer = $('#dl-layer').value;
    if (navigator.onLine === false) { UI.toast('لا يوجد اتصال بالإنترنت'); return; }

    this.running = true; this.abort = false;
    $('#dl-start').disabled = true;
    $('#dl-cancel').hidden = false;
    $('#dl-progress').hidden = false;
    const bar = $('#dl-bar'), status = $('#dl-status');

    const cache = await caches.open(TILE_CACHE);
    const iter = this.tiles(this.bounds, zmin, zmax);
    let done = 0, ok = 0, skipped = 0, failed = 0;

    const fetchTile = async url => {
      try { return await fetch(url, { mode: 'cors', credentials: 'omit' }); }
      catch (e) { return await fetch(url, { mode: 'no-cors' }); }   // provider without CORS
    };

    // 6 parallel workers pulling from one shared generator.
    const worker = async () => {
      for (let n2 = iter.next(); !n2.done && !this.abort; n2 = iter.next()) {
        const url = this.tileUrl(layer, n2.value);
        try {
          if (await cache.match(url)) skipped++;
          else {
            const r = await fetchTile(url);
            if (r.ok || r.type === 'opaque') { await cache.put(url, r); ok++; }
            else failed++;
          }
        } catch (e) {
          failed++;
          if (e && e.name === 'QuotaExceededError') { this.abort = true; UI.toast('⚠️ امتلأت مساحة التخزين', 5000); }
        }
        done++;
        if (done % 5 === 0 || done === n) {
          bar.style.width = `${(done / n * 100).toFixed(1)}%`;
          status.textContent = `${done}/${n}  ✓${ok}  ↷${skipped}  ✗${failed}`;
        }
      }
    };
    await Promise.all(Array.from({ length: 6 }, worker));

    const aborted = this.abort;
    this.running = false;
    $('#dl-cancel').hidden = true;
    $('#dl-start').disabled = false;
    status.textContent = `${done}/${n}  ✓${ok}  ↷${skipped}  ✗${failed}`;

    if (ok + skipped > 0) {
      const region = { id: uid(), layer, b: this.bounds, zmin, zmax, tiles: ok + skipped, created: Date.now() };
      S.regions.push(region);
      await Store.kvSet('regions', S.regions);
      MapView.renderRegions();
    }
    UI.toast(aborted ? 'تم إيقاف التنزيل' : (failed ? `اكتمل مع ${failed} مربع فاشل — أعد المحاولة لاستكمالها` : '✅ تم حفظ المنطقة للعمل بدون إنترنت'), 4500);
    updateStorageInfo();
  },

  async clearAll() {
    if (!confirm('مسح كل مربعات الخرائط المحفوظة؟ (المسارات والنقاط لن تُحذف)')) return;
    if ('caches' in window) await caches.delete(TILE_CACHE);
    S.regions = [];
    await Store.kvSet('regions', []);
    MapView.renderRegions();
    updateStorageInfo();
    UI.toast('تم مسح الخرائط المحفوظة');
  },

  async removeRegion(id) {
    // Tiles can be shared between overlapping regions, so only the outline is removed.
    S.regions = S.regions.filter(r => r.id !== id);
    await Store.kvSet('regions', S.regions);
    MapView.renderRegions();
  }
};

/** Show used / available storage in the settings sheet. */
async function updateStorageInfo() {
  const el = $('#storage-info');
  try {
    if (navigator.storage && navigator.storage.estimate) {
      const { usage, quota } = await navigator.storage.estimate();
      const persisted = navigator.storage.persisted ? await navigator.storage.persisted() : false;
      el.textContent = `المستخدم: ${(usage / 1048576).toFixed(1)} م.ب من ${(quota / 1048576).toFixed(0)} م.ب` +
        (persisted ? ' · التخزين دائم ✓' : '');
    } else el.textContent = '';
  } catch (e) { el.textContent = ''; }
}

/* =====================================================================
 * §14 GPX — export & import (GPX 1.1, Garmin/Google Earth compatible)
 * ===================================================================== */
const GPX = {
  build({ tracks = [], waypoints = [], name = 'DesertNav' }) {
    const iso = ts => new Date(ts).toISOString();
    const out = [];
    out.push('<?xml version="1.0" encoding="UTF-8"?>');
    out.push('<gpx version="1.1" creator="DesertNav PWA" xmlns="http://www.topografix.com/GPX/1/1" ' +
             'xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" ' +
             'xsi:schemaLocation="http://www.topografix.com/GPX/1/1 http://www.topografix.com/GPX/1/1/gpx.xsd">');
    out.push(`  <metadata><name>${escapeXml(name)}</name><time>${iso(Date.now())}</time></metadata>`);

    for (const w of waypoints) {
      const c = CATS[w.cat] || CATS.other;
      out.push(`  <wpt lat="${w.lat.toFixed(7)}" lon="${w.lon.toFixed(7)}">`);
      if (w.alt != null) out.push(`    <ele>${w.alt}</ele>`);
      out.push(`    <time>${iso(w.created)}</time>`);
      out.push(`    <name>${escapeXml(w.name)}</name>`);
      if (w.region) out.push(`    <cmt>${escapeXml(w.region)}</cmt>`);
      const mark = w.verified === true ? VERIFY_OK + ' ' : w.verified === false ? VERIFY_NO + ' ' : '';
      out.push(`    <desc>${escapeXml(mark + (w.note || c.label))}</desc>`);
      out.push(`    <sym>${escapeXml(c.sym)}</sym>`);
      out.push(`    <type>${escapeXml(w.cat)}</type>`);
      out.push('  </wpt>');
    }

    for (const t of tracks) {
      out.push('  <trk>');
      out.push(`    <name>${escapeXml(t.name)}</name>`);
      for (const seg of t.segments) {
        out.push('    <trkseg>');
        for (const p of seg) {
          let line = `      <trkpt lat="${p[0].toFixed(7)}" lon="${p[1].toFixed(7)}">`;
          if (p[2] != null) line += `<ele>${p[2]}</ele>`;
          if (p[3]) line += `<time>${iso(p[3])}</time>`;
          out.push(line + '</trkpt>');
        }
        out.push('    </trkseg>');
      }
      out.push('  </trk>');
    }
    out.push('</gpx>');
    return out.join('\n');
  },

  /**
   * Deliver a file to the user. On iOS the Web Share sheet ("Save to Files",
   * AirDrop, WhatsApp…) is the reliable path; elsewhere a normal download.
   */
  async saveFile(filename, text) {
    if (window.AndroidApp && AndroidApp.saveFile) { AndroidApp.saveFile(filename, text); return; }
    const blob = new Blob([text], { type: 'application/gpx+xml' });
    try {
      const file = new File([blob], filename, { type: 'application/gpx+xml' });
      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        await navigator.share({ files: [file], title: filename });
        return;
      }
    } catch (e) {
      if (e && e.name === 'AbortError') return;     // user closed the share sheet
    }
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = filename;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  },

  safeName(s) { return String(s).replace(/[\\/:*?"<>|]+/g, '_').replace(/\s+/g, '_').slice(0, 60) || 'track'; },

  exportTrack(t) {
    this.saveFile(`${this.safeName(t.name)}.gpx`, this.build({ tracks: [t], name: t.name }));
  },

  exportAll() {
    if (!S.tracks.length && !S.waypoints.length) { UI.toast('لا توجد بيانات للتصدير'); return; }
    this.saveFile(`desertnav_${fmtDate(Date.now()).replace(/[: ]/g, '-')}.gpx`,
      this.build({ tracks: S.tracks, waypoints: S.waypoints, name: 'DesertNav export' }));
  },

  /** Map a GPX <type>/<sym> back to one of our categories. */
  catFrom(type, sym) {
    if (type && CATS[type]) return type;
    const s = (sym || '').toLowerCase();
    if (s.includes('camp')) return 'camp';
    if (s.includes('water') || s.includes('well')) return 'well';
    if (s.includes('skull') || s.includes('danger') || s.includes('hazard')) return 'danger';
    if (s.includes('car') || s.includes('vehicle')) return 'car';
    if (s.includes('flag')) return 'meet';
    if (s.includes('residence') || s.includes('house') || s.includes('home')) return 'home';
    if (s.includes('farm')) return 'farm';
    const bySym = Object.keys(CATS).find(k => CATS[k].sym.toLowerCase() === s);
    if (bySym) return bySym;
    if (s.includes('gas') || s.includes('fuel')) return 'fuel';
    if (s.includes('restaurant')) return 'restaurant';
    if (s.includes('lodging') || s.includes('hotel')) return 'hotel';
    if (s.includes('medical') || s.includes('hospital')) return 'hospital';
    if (s.includes('church') || s.includes('mosque')) return 'mosque';
    if (s.includes('park')) return 'park';
    return 'other';
  },

  /** Parse GPX text → { tracks, waypoints } (tracks, routes and waypoints). */
  parse(text, fileName) {
    const doc = new DOMParser().parseFromString(text, 'application/xml');
    if (!doc.getElementsByTagName('parsererror').length && doc.getElementsByTagName('Placemark').length && !doc.getElementsByTagName('gpx').length) return this.parseKml(doc, fileName);
    if (doc.getElementsByTagName('parsererror').length || !doc.getElementsByTagName('gpx').length) {
      throw new Error('ملف GPX غير صالح');
    }
    const childText = (el, tag) => { const c = el.getElementsByTagName(tag)[0]; return c ? c.textContent.trim() : ''; };
    const readPt = el => {
      const lat = parseFloat(el.getAttribute('lat')), lon = parseFloat(el.getAttribute('lon'));
      if (isNaN(lat) || isNaN(lon)) return null;
      const ele = parseFloat(childText(el, 'ele'));
      const time = Date.parse(childText(el, 'time'));
      return [lat, lon, isNaN(ele) ? null : ele, isNaN(time) ? null : time];
    };
    const base = fileName.replace(/\.gpx$/i, '');
    const tracks = [];

    const mkTrack = (name, segments) => {
      segments = segments.filter(s => s.length > 0);
      if (!segments.length) return;
      const times = segments.flat().map(p => p[3]).filter(Boolean);
      tracks.push({
        id: uid(), name: name || base, created: times[0] || Date.now(), segments,
        distance: segments.reduce((d, s) => d + pathLength(s), 0),
        durationMs: times.length > 1 ? times[times.length - 1] - times[0] : 0,
        imported: true, visible: true
      });
    };

    for (const trk of doc.getElementsByTagName('trk')) {
      const segs = [];
      for (const seg of trk.getElementsByTagName('trkseg')) {
        segs.push(Array.from(seg.getElementsByTagName('trkpt')).map(readPt).filter(Boolean));
      }
      mkTrack(childText(trk, 'name'), segs);
    }
    for (const rte of doc.getElementsByTagName('rte')) {
      mkTrack(childText(rte, 'name') || base + ' (route)',
        [Array.from(rte.getElementsByTagName('rtept')).map(readPt).filter(Boolean)]);
    }
    const waypoints = [];
    for (const w of doc.getElementsByTagName('wpt')) {
      const p = readPt(w);
      if (!p) continue;
      const type = childText(w, 'type');
      let desc = childText(w, 'desc');
      // Points from other people's files are "unverified" unless marked otherwise.
      const verified = desc.startsWith(VERIFY_OK) ? true : false;
      desc = desc.replace(VERIFY_OK, '').replace(VERIFY_NO, '').trim();
      waypoints.push({
        id: uid(), name: childText(w, 'name') || 'نقطة مستوردة',
        cat: this.catFrom(type, childText(w, 'sym')),
        region: childText(w, 'cmt') || (type && !CATS[type] ? type : ''),
        verified, note: desc,
        lat: p[0], lon: p[1], alt: p[2] != null ? Math.round(p[2]) : null, created: p[3] || Date.now()
      });
    }
    return { tracks, waypoints };
  },

  /** KML (Google Earth / My Maps): Placemark+Point → waypoint, Placemark+LineString → track. */
  parseKml(doc, fileName) {
    const txt = (el, tag) => { const c = Array.from(el.children).find(x => x.localName === tag); return c ? c.textContent.trim() : ''; };
    const coords = s => s.trim().split(/\s+/).map(t => t.split(',').map(Number)).filter(c => c.length >= 2 && !isNaN(c[0]) && !isNaN(c[1])).map(c => [c[1], c[0], isNaN(c[2]) ? null : c[2], null]);
    const base = fileName.replace(/\.kml$/i, '');
    const tracks = [], waypoints = [];
    for (const pm of doc.getElementsByTagName('Placemark')) {
      const name = txt(pm, 'name'), desc = txt(pm, 'description').replace(/<[^>]*>/g, ' ').trim();
      for (const pt of pm.getElementsByTagName('Point')) {
        const c = coords(pt.getElementsByTagName('coordinates')[0] ? pt.getElementsByTagName('coordinates')[0].textContent : '')[0];
        if (c) waypoints.push({ id: uid(), name: name || 'نقطة مستوردة', cat: this.catFrom('', ''), region: '', verified: false, note: desc, lat: c[0], lon: c[1], alt: c[2] != null ? Math.round(c[2]) : null, created: Date.now() });
      }
      const segs = Array.from(pm.getElementsByTagName('LineString')).map(ls => coords(ls.getElementsByTagName('coordinates')[0] ? ls.getElementsByTagName('coordinates')[0].textContent : '')).filter(s => s.length > 1);
      if (segs.length) tracks.push({ id: uid(), name: name || base, created: Date.now(), segments: segs, distance: segs.reduce((d, s) => d + pathLength(s), 0), durationMs: 0, imported: true, visible: true });
    }
    return { tracks, waypoints };
  },

  async importFiles(files) {
    let nt = 0, nw = 0;
    const all = [];
    for (const f of files) {
      try {
        const text = await f.text();
        const { tracks, waypoints } = this.parse(text, f.name);
        for (const t of tracks) { await Store.put('tracks', t); S.tracks.push(t); nt++; all.push(...t.segments.flat()); }
        for (const w of waypoints) { await Store.put('waypoints', w); S.waypoints.push(w); nw++; all.push([w.lat, w.lon]); }
      } catch (e) {
        UI.toast(`تعذر قراءة ${f.name}: ${e.message}`, 5000);
      }
    }
    if (nt || nw) {
      MapView.renderTracks();
      MapView.renderWaypoints();
      if (all.length) {
        if (S.view === 'map') MapView.fitPoints(all.map(p => [p[0], p[1]]));
        else { setFollow(false); Radar.center = { lat: all[0][0], lon: all[0][1] }; Radar.draw(); }
      }
      Lists.render();
      UI.toast(`✅ تم استيراد ${nt} مسار و ${nw} نقطة`);
    }
  },

  /* «تحميل مواقع الكشتات» — fetch the GPX files bundled with the site
   * (also pre-cached by the service worker, so it works offline after
   * the first visit). Items already present (same name + within 50 m,
   * or a track with the same name) are skipped, so pressing twice is safe. */
  BUNDLED: ['./كشتات-حسب-المنطقة.gpx'],

  async loadBundled(silent) {
    let nt = 0, nw = 0, skipped = 0;
    const all = [];
    if (!silent) UI.toast('⏳ جارٍ تحميل مواقع الكشتات…');
    for (const url of this.BUNDLED) {
      try {
        const res = await fetch(encodeURI(url));
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const { tracks, waypoints } = this.parse(await res.text(), url.slice(2));
        for (const t of tracks) {
          if (S.tracks.some(x => x.name === t.name)) { skipped++; continue; }
          await Store.put('tracks', t); S.tracks.push(t); nt++; all.push(...t.segments.flat());
        }
        for (const w of waypoints) {
          if (S.waypoints.some(x => x.name === w.name && haversine(x.lat, x.lon, w.lat, w.lon) < 50)) { skipped++; continue; }
          await Store.put('waypoints', w); S.waypoints.push(w); nw++; all.push([w.lat, w.lon]);
        }
      } catch (e) {
        if (!silent) UI.toast('تعذر تحميل المواقع — تأكد من الاتصال بالإنترنت أول مرة', 5000);
        return false;
      }
    }
    if (nt || nw) {
      MapView.renderTracks();
      MapView.renderWaypoints();
      if (all.length && !silent) {
        if (S.view === 'map') MapView.fitPoints(all.map(p => [p[0], p[1]]));
        else { setFollow(false); Radar.center = { lat: all[0][0], lon: all[0][1] }; Radar.draw(); }
      }
      Radar.draw();
      Lists.render();
      if (!silent) UI.toast(`✅ تمت إضافة ${nw} موقع و ${nt} مسار`);
    } else if (!silent) {
      UI.toast(skipped ? '✔ مواقع الكشتات موجودة مسبقاً' : 'لا توجد مواقع جديدة');
    }
    return true;
  }
};

/* =====================================================================
 * §14b VECTOR — offline vector map of the whole Kingdom («الخريطة الرسومية»)
 * ---------------------------------------------------------------------
 * A PMTiles archive (Protomaps basemap, OpenStreetMap data) built by the
 * GitHub Action in .github/workflows/build-vector.yml and served from
 * ./vector/ in parts of 90 MB (GitHub's file limit). The parts are kept as
 * Blobs in their own IndexedDB database; reading a tile slices the Blob, so
 * the ~250 MB file is never loaded into memory. Rendering: protomaps-leaflet.
 * ===================================================================== */
/* =========================================================================
 * Optional country packs («خرائط الدول»): for each country a vector map (stored on
 * GitHub in ≤90 MB parts, joined again here), place names for search, places (fuel,
 * health, shops, cafes, hotels, malls, tourism) and a road graph for offline routes.
 * Nothing is downloaded unless you ask. Android: files on the device (native
 * download, map parts joined into one file). Browser / iPhone: IndexedDB.
 * ========================================================================= */
const Packs = {
  CAT: './vector/countries/index.json',
  /** You are in a Gulf country whose pack isn't on this device: offer it once (online only). */
  async offerHere(p) {
    if (!p || navigator.onLine === false || S.sim || Date.now() - (this._offT || 0) < 60000) return;
    this._offT = Date.now();
    const cat = await this.catalog(); if (!cat) return;
    const k = cat.find(c => c.bbox && p.lon >= c.bbox[0] && p.lon <= c.bbox[2] && p.lat >= c.bbox[1] && p.lat <= c.bbox[3] && !this.installed[c.cc] && !this.busy[c.cc]);
    if (!k) return;
    let asked = {}; try { asked = JSON.parse(localStorage.getItem('packAsked') || '{}'); } catch (e) {}
    if (asked[k.cc]) return;
    asked[k.cc] = Date.now(); try { localStorage.setItem('packAsked', JSON.stringify(asked)); } catch (e) {}
    const mb = Math.max(1, Math.round((k.size || 0) / 1048576));
    if (confirm(`🌍 أنت الآن في ${k.name}.\nتنزيل خريطتها الرسومية وأسماء الشوارع والأماكن (مستشفيات، صيدليات، فنادق، مقاهٍ، مجمعات، وقود) والمسارات بدون إنترنت؟\nالحجم نحو ${mb} ميجا.`)) this.download(k.cc);
    else UI.toast('يمكنك تنزيلها لاحقاً من ⚙️ الإعدادات ← 🌍 خرائط الدول', 5000);
  },
  installed: {},          // cc → catalog entry it was downloaded from (+ t)
  cat: null, busy: {}, prog: {},
  apk() { return !!(window.AndroidApp && AndroidApp.packDownload); },
  async init() {
    try { const r = await Vector.get('__packs'); if (r && r.list) this.installed = r.list; } catch (e) {}
    if (this.apk() && AndroidApp.packList) {
      const on = String(AndroidApp.packList() || '').split(',').filter(Boolean);
      for (const cc of Object.keys(this.installed)) if (!on.includes(cc)) delete this.installed[cc];
    }
  },
  save() { return Vector.put({ name: '__packs', list: this.installed }).catch(() => {}); },
  async catalog() {
    if (this.cat) return this.cat;
    try {
      const r = await (this.apk() && Search.natGet ? Search.natGet('https://hishamads.github.io/desert-king/vector/countries/index.json?u=' + Date.now(), '').then(x => ({ ok: !!x.json, json: async () => x.json }))
                                                    : fetch(this.CAT + '?u=' + Date.now(), { cache: 'no-store' }));
      if (!r.ok) return null;
      const j = await r.json(); this.cat = (j && j.packs) || [];
      return this.cat;
    } catch (e) { return null; }
  },
  key(cc, name) { return 'pk:' + cc + ':' + name; },
  async blob(cc, name) {
    if (this.apk()) { const r = await fetch(`./packs/${cc}/${name}`); if (!r.ok) throw new Error('HTTP ' + r.status); return r.blob(); }
    const rec = await Vector.get(this.key(cc, name)); if (!rec || !rec.blob) throw new Error('missing'); return rec.blob;
  },
  async arrayBuffer(cc, name) { return (await this.blob(cc, name)).arrayBuffer(); },
  async text(cc, name) { return (await this.blob(cc, name)).text(); },

  async download(cc) {
    if (this.busy[cc]) return;
    if (navigator.onLine === false) { UI.toast('التنزيل يحتاج إنترنت'); return; }
    const cat = await this.catalog(); const P = cat && cat.find(p => p.cc === cc);
    if (!P) { UI.toast('تعذّر الوصول إلى قائمة الدول — حاول لاحقاً'); return; }
    if (!confirm(`تنزيل ${P.name}: ${P.mapDefault ? '' : 'الخريطة الرسومية، '}أسماء الأماكن للبحث، الأماكن (وقود، صحية، فنادق، مجمعات، أماكن سياحية…) وطرق حساب المسار.${P.mapDefault ? '\n(خريطتها الرسومية مضمّنة في التطبيق دائماً.)' : ''}\nالحجم نحو ${Math.max(1, Math.round(P.size / 1048576))} ميجا.`)) return;
    this.busy[cc] = true; this.prog[cc] = { i: 0, n: P.files.length, mb: 0, tot: Math.round(P.size / 1048576) }; this.renderUI();
    try {
      if (this.apk()) {
        await new Promise((res, rej) => {
          window.__packProgress = (c, i, n, mb) => { this.prog[c] = Object.assign(this.prog[c] || {}, { i, n, mb }); this.renderUI(); };
          window.__packDone = (c, ok, msg) => ok ? res() : rej(new Error(msg || 'failed'));
          AndroidApp.packDownload(cc, P.files.map(f => f.p + (f.parts ? '\t' + f.parts.join('|') : '')).join('\n'));
        });
      } else {
        if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
        let mb = 0, i = 0;
        for (const f of P.files) {
          const srcs = f.parts || [f.p];
          for (let k = 0; k < srcs.length; k++) {
            const name = f.parts ? `map.part${k}` : f.p;
            const r = await fetch(`./vector/countries/${cc}/${srcs[k]}`, { cache: 'no-store' });
            if (!r.ok) throw new Error('HTTP ' + r.status);
            const blob = await r.blob(); mb += blob.size / 1048576;
            await Vector.put({ name: this.key(cc, name), blob });
            this.prog[cc] = Object.assign(this.prog[cc], { mb: Math.round(mb) }); this.renderUI();
          }
          this.prog[cc].i = ++i; this.renderUI();
        }
      }
      this.installed[cc] = Object.assign({}, P, { t: Date.now() }); await this.save();
      await this.afterChange(cc, true);
      UI.toast(`✓ ${P.name} جاهزة — تعمل بدون إنترنت`, 4500);
    } catch (e) {
      UI.toast(`تعذّر تنزيل ${P.name} — ${e && e.name === 'QuotaExceededError' ? 'امتلأت مساحة التخزين' : 'حاول لاحقاً'}`, 5000);
    } finally { this.busy[cc] = false; delete this.prog[cc]; this.renderUI(); }
  },
  async remove(cc) {
    const P = this.installed[cc]; if (!P) return;
    if (!confirm(`حذف ${P.name} من الجهاز؟`)) return;
    if (this.apk()) { try { AndroidApp.packDelete(cc); } catch (e) {} }
    else {
      const names = [];
      (P.files || []).forEach(f => { if (f.parts) f.parts.forEach((x, k) => names.push(`map.part${k}`)); else names.push(f.p); });
      for (const n of names) { try { await Vector._req('readwrite', st => st.delete(this.key(cc, n))); } catch (e) {} }
    }
    delete this.installed[cc]; await this.save();
    await this.afterChange(cc, false);
    UI.toast(`تم حذف ${P.name}`);
  },
  /** Plug a pack in / out: places, search, map layer, road graph. */
  async afterChange(cc, added) {
    try {
      if (added) {
        const j = JSON.parse(await this.text(cc, 'pois.json')); const data = {};
        j.kinds.forEach(k => { data[k] = []; });
        for (const r of j.d) data[j.kinds[r[2]]].push([r[0], r[1], r[3] || '', r[4] || '']);
        await Poi.store('pk:' + cc, data, Date.now());
      } else await Poi.dropSet('pk:' + cc);
    } catch (e) {}
    Search.idx = null; Search.loading = null;
    delete OfflineRouter.graphs[cc]; delete OfflineRouter.gLoading[cc];
    if (S.settings.layer === 'vec' && MapView.map) MapView.setVectorLayer(true);
    this.renderUI();
  },
  /** Map layers of the installed packs. */
  async layers() {
    const out = [];
    if (typeof protomapsL === 'undefined' || typeof pmtiles === 'undefined') return out;
    for (const cc of Object.keys(this.installed)) {
      const P = this.installed[cc]; let source;
      if (!(P.files || []).some(f => f.p === 'map.pmtiles')) continue;      // map already in the bundled KSA map
      if (this.apk()) {
        source = { getKey: () => 'pk-' + cc + '-' + (P.v || ''), async getBytes(o, n) { const r = await fetch(`./vector/range?f=${cc}&o=${o}&n=${n}`); if (!r.ok) throw new Error('HTTP ' + r.status); return { data: await r.arrayBuffer() }; } };
      } else {
        const mf = (P.files || []).find(f => f.p === 'map.pmtiles'); if (!mf) continue;
        const blobs = [];
        try { for (let k = 0; k < mf.parts.length; k++) blobs.push(await this.blob(cc, `map.part${k}`)); } catch (e) { continue; }
        const starts = []; let acc = 0; for (const b of blobs) { starts.push(acc); acc += b.size; }
        source = { getKey: () => 'pk-' + cc + '-' + (P.v || ''), async getBytes(offset, length) {
          const end = Math.min(offset + length, acc), pieces = [];
          for (let i = 0; i < blobs.length; i++) { const a = starts[i], b = a + blobs[i].size; if (b <= offset || a >= end) continue; pieces.push(blobs[i].slice(Math.max(offset, a) - a, Math.min(end, b) - a)); }
          return { data: await new Blob(pieces).arrayBuffer() };
        } };
      }
      const lay = protomapsL.leafletLayer({ url: new pmtiles.PMTiles(source), flavor: (typeof Night !== 'undefined' && Night.dark()) ? 'dark' : 'light', lang: LG.ui === 'en' ? 'en' : 'ar', maxDataZoom: 13,
        attribution: '© OpenStreetMap · Protomaps', updateWhenZooming: false, keepBuffer: TILE_BUF, devicePixelRatio: TILE_DPR });
      if (lay.setZIndex) lay.setZIndex(5);
      out.push(lay);
    }
    return out;
  },
  async renderUI() {
    const box = document.getElementById('packs-list'); if (!box) return;
    const cat = this.cat || (navigator.onLine === false ? null : await this.catalog());
    const list = (cat || []).slice();
    for (const cc of Object.keys(this.installed)) if (!list.find(p => p.cc === cc)) list.push(this.installed[cc]);
    if (!list.length) { box.innerHTML = `<p class="hint">${navigator.onLine === false ? 'قائمة الدول تحتاج إنترنت.' : 'جارٍ تجهيز قائمة الدول…'}</p>`; return; }
    box.innerHTML = list.map(P => {
      const have = this.installed[P.cc], pr = this.prog[P.cc];
      const newer = have && cat && cat.find(x => x.cc === P.cc && x.v !== have.v);
      const note = P.mapDefault ? ' · الخريطة الرسومية مضمّنة دائماً' : '';
      const st = (pr ? `⏳ ${pr.i}/${pr.n} ملف · ${pr.mb || 0}/${pr.tot || '?'} ميجا`
        : have ? `✓ محفوظة (${Math.max(1, Math.round(have.size / 1048576))} ميجا)${newer ? ' — يوجد تحديث' : ''}` : `${Math.max(1, Math.round(P.size / 1048576))} ميجا${P.mapDefault ? ' (الأماكن والبحث والطرق)' : ''}`) + note;
      const btn = pr ? '' : have
        ? (newer ? `<button class="btn" type="button" data-act="pack-dl" data-cc="${P.cc}">🔄 تحديث</button>` : '') + `<button class="btn" type="button" data-act="pack-rm" data-cc="${P.cc}">🗑️</button>`
        : `<button class="btn" type="button" data-act="pack-dl" data-cc="${P.cc}">⬇ تنزيل</button>`;
      return `<div class="pack-row"><span><b>${escapeHtml(P.name)}</b><small>${st}</small></span><span class="pack-btns">${btn}</span></div>`;
    }).join('');
  }
};

const Vector = {
  DB: 'desertnav-vector',
  db: null,
  running: false,

  open() {
    if (this.db) return Promise.resolve(this.db);
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(this.DB, 1);
      req.onupgradeneeded = () => req.result.createObjectStore('parts', { keyPath: 'name' });
      req.onsuccess = () => { this.db = req.result; resolve(this.db); };
      req.onerror = () => reject(req.error);
    });
  },
  async _req(mode, fn) {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('parts', mode);
      const r = fn(tx.objectStore('parts'));
      tx.oncomplete = () => resolve(r ? r.result : undefined);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  },
  get(name) { return this._req('readonly', st => st.get(name)); },
  put(obj) { return this._req('readwrite', st => st.put(obj)); },
  clear() { return this._req('readwrite', st => st.clear()); },

  /** Saved archive description, or null. */
  async meta() {
    if (window.AndroidApp && AndroidApp.vectorSize) {           // APK: map bundled inside the app
      const sz = +AndroidApp.vectorSize();
      if (sz > 0) return { parts: ['apk'], size: sz, maxzoom: 13, saved: 'apk', apk: true };
    }
    try { return (await this.get('__meta')) || null; } catch (e) { return null; }
  },

  /** Download every part (skips parts already stored) — resumable. */
  async download() {
    if (this.running) return;
    const am = await this.meta();
    if (am && am.apk) { UI.toast('✅ الخريطة الرسومية مضمّنة في التطبيق — لا تحتاج تنزيل'); return; }
    if (navigator.onLine === false) { UI.toast('لا يوجد اتصال بالإنترنت'); return; }
    this.running = true;
    // progress shows both in «حفظ المنطقة» and in ⚙️ settings
    const bar = { style: { set width(v) { for (const id of ['#dl-bar', '#vs-bar']) { const e = $(id); if (e) e.style.width = v; } } } };
    const status = { set textContent(v) { for (const id of ['#dl-status', '#vs-status']) { const e = $(id); if (e) e.textContent = v; } } };
    { const p = $('#vs-progress'); if (p) p.hidden = false; }
    $('#dl-progress').hidden = false;
    try {
      if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
      const idx = await (await fetch('./vector/index.json', { cache: 'no-store' })).json();
      const old = await this.meta();
      if (old && old.size !== idx.size) { await this.clear(); }    // new build on the server
      let done = 0;
      for (let i = 0; i < idx.parts.length; i++) {
        const name = idx.parts[i];
        const have = await this.get(name);
        let readable = false;                                      // a stored part iOS emptied must be fetched again
        if (have && have.blob && have.blob.size > 0) { try { await have.blob.slice(0, 16).arrayBuffer(); await have.blob.slice(have.blob.size - 16).arrayBuffer(); readable = true; } catch (e) {} }
        if (readable) { done += have.blob.size; continue; }
        status.textContent = `جارٍ تنزيل الجزء ${i + 1} من ${idx.parts.length}…`;
        const resp = await fetch('./vector/' + name, { cache: 'no-store' });
        if (!resp.ok) throw new Error('HTTP ' + resp.status);
        // Stream for progress, then store as one Blob.
        const total = +resp.headers.get('Content-Length') || 0;
        const reader = resp.body.getReader(), chunks = [];
        let got = 0;
        for (;;) {
          const { done: end, value } = await reader.read();
          if (end) break;
          chunks.push(value); got += value.length;
          const pct = ((done + got) / idx.size) * 100;
          bar.style.width = pct.toFixed(1) + '%';
          status.textContent = `الخريطة الرسومية: ${pct.toFixed(0)}% (${Math.round((done + got) / 1048576)} من ${Math.round(idx.size / 1048576)} م.ب)`;
        }
        if (total && got !== total) throw new Error('انقطع التنزيل');
        const blob = new Blob(chunks);
        chunks.length = 0;
        await this.put({ name, blob });
        done += blob.size;
      }
      await this.put({ name: '__meta', parts: idx.parts, size: idx.size, maxzoom: idx.maxzoom, saved: Date.now() });
      this.broken = false;
      try {
        status.textContent = 'جارٍ تنزيل فهرس البحث…';
        const sr = await fetch('./vector/search.json', { cache: 'no-store' });
        if (sr.ok) { await this.put({ name: '__search', blob: await sr.blob() }); Search.idx = null; Search.loading = null; }
      } catch (e) { /* search index is optional; fetched later on first search */ }
      bar.style.width = '100%';
      status.textContent = '✅ تم حفظ الخريطة الرسومية للمملكة كاملة';
      UI.toast('✅ الخريطة الرسومية جاهزة — اخترها من زر الطبقات', 4500);
      this.refreshUI();
    } catch (e) {
      const full = e && e.name === 'QuotaExceededError';
      status.textContent = full ? '⚠️ امتلأت مساحة التخزين' : `توقف التنزيل (${e.message}) — اضغط الزر مرة أخرى لاستكمال ما تبقى`;
    } finally {
      this.running = false;
    }
  },

  async remove() {
    const am = await this.meta();
    if (am && am.apk) { UI.toast('الخريطة مضمّنة في التطبيق'); return; }
    if (!confirm('حذف الخريطة الرسومية من الجهاز؟')) return;
    await this.clear();
    if (S.settings.layer === 'vec') MapView.setLayer('sat', true);
    this.refreshUI();
    UI.toast('تم حذف الخريطة الرسومية');
  },

  /** The vector map: the Kingdom plus any country packs you downloaded. */
  async makeLayer() {
    const ksa = await this.makeKsaLayer();
    let packs = [];
    try { packs = await Packs.layers(); } catch (e) {}
    if (!packs.length) return ksa;
    return L.featureGroup([ksa].concat(packs).filter(Boolean));
  },
  /** Build the Leaflet layer from the stored parts, or null if not downloaded. */
  /** The map read straight from the website (byte ranges of the parts) — shown while online
   *  when it isn't saved on this device, or when the saved copy can't be read. */
  remoteLayer() {
    const PS = 94371840, base = './vector/';
    let idx = null;
    const src = {
      getKey: () => 'ksa-vector-web',
      async getBytes(offset, length) {
        if (!idx) idx = await (await fetch(base + 'index.json', { cache: 'no-cache' })).json();
        // Everything already seen is kept on the device (cap ~150 MB): opening the app again costs no data.
        const ckey = `https://vec.local/${idx.size}/${offset}-${length}`;
        let vc = null; try { vc = await caches.open('dk-vec-web-v1'); const hit = await vc.match(ckey); if (hit) return { data: await hit.arrayBuffer() }; } catch (e) { vc = null; }
        const pieces = []; let o = offset, left = length;
        while (left > 0) {
          const p = Math.floor(o / PS), po = o - p * PS, n = Math.min(left, PS - po);
          const r = await fetch(base + idx.parts[p], { headers: { Range: `bytes=${po}-${po + n - 1}` } });
          if (r.status !== 206) throw new Error('no range ' + r.status);
          pieces.push(await r.arrayBuffer()); o += n; left -= n;
        }
        const data = pieces.length === 1 ? pieces[0] : await new Blob(pieces).arrayBuffer();
        if (vc) try {
          await vc.put(ckey, new Response(data.slice(0)));
          let tot = (+localStorage.getItem('dk_vcb') || 0) + data.byteLength;
          if (tot > 150 * 1048576) {                                   // over the cap: drop the oldest half
            const ks = await vc.keys(); await Promise.all(ks.slice(0, Math.ceil(ks.length / 2)).map(k => vc.delete(k))); tot = Math.round(tot / 2);
          }
          localStorage.setItem('dk_vcb', String(tot));
        } catch (e) {}
        return { data };
      }
    };
    const layer = protomapsL.leafletLayer({
      url: new pmtiles.PMTiles(src), flavor: (typeof Night !== 'undefined' && Night.dark()) ? 'dark' : 'light', lang: LG.ui === 'en' ? 'en' : 'ar', maxDataZoom: 13,
      attribution: '© OpenStreetMap · Protomaps', updateWhenZooming: false, keepBuffer: TILE_BUF, devicePixelRatio: TILE_DPR
    });
    if (layer.setZIndex) layer.setZIndex(4);
    return layer;
  },
  async makeKsaLayer() {
    if (typeof protomapsL === 'undefined' || typeof pmtiles === 'undefined') return null;
    const meta = await this.meta();
    const online = navigator.onLine !== false;
    if (!meta) {
      if (!online) return null;
      try {   // it is the default map now, so remind only once every three days, not at every start
        const last = +localStorage.getItem('dk_vecweb') || 0;
        if (Date.now() - last > 3 * 86400000) { localStorage.setItem('dk_vecweb', String(Date.now())); UI.toast('🌐 الخريطة الرسومية تُعرض من الإنترنت — نزّلها من «حفظ المنطقة» لتعمل بدونه', 5000); }
      } catch (e) {}
      return this.remoteLayer();
    }
    if (meta.apk) {
      const apkSource = {
        getKey: () => 'ksa-vector-apk',
        async getBytes(offset, length) {
          const r = await fetch(`./vector/range?o=${offset}&n=${length}`);
          if (!r.ok) throw new Error('HTTP ' + r.status);
          return { data: await r.arrayBuffer() };
        }
      };
      const apkLayer = protomapsL.leafletLayer({
        url: new pmtiles.PMTiles(apkSource), flavor: (typeof Night !== 'undefined' && Night.dark()) ? 'dark' : 'light', lang: LG.ui === 'en' ? 'en' : 'ar', maxDataZoom: 13,
        attribution: '© OpenStreetMap · Protomaps', updateWhenZooming: false, keepBuffer: TILE_BUF, devicePixelRatio: TILE_DPR
      });
      if (apkLayer.setZIndex) apkLayer.setZIndex(4);
      return apkLayer;
    }
    const blobs = [];
    for (const n of meta.parts) {
      const r = await this.get(n);
      if (!r || !r.blob) return null;
      blobs.push(r.blob);
    }
    const starts = [];
    let acc = 0;
    for (const b of blobs) { starts.push(acc); acc += b.size; }
    // PMTiles "Source" that reads byte ranges across the stored parts.
    const source = {
      getKey: () => 'ksa-vector-' + meta.saved,
      async getBytes(offset, length) {
        const end = Math.min(offset + length, acc);
        const pieces = [];
        for (let i = 0; i < blobs.length; i++) {
          const a = starts[i], b = a + blobs[i].size;
          if (b <= offset || a >= end) continue;
          pieces.push(blobs[i].slice(Math.max(offset, a) - a, Math.min(end, b) - a));
        }
        return { data: await new Blob(pieces).arrayBuffer() };
      }
    };
    // the saved copy must still be readable (iOS can drop stored data of web apps)
    let okRead = false;
    try { const h = new Uint8Array((await source.getBytes(0, 7)).data); okRead = String.fromCharCode(...h) === 'PMTiles'; } catch (e) {}
    if (!okRead) {
      this.broken = true; setTimeout(() => this.refreshUI(), 0);
      UI.toast(online ? '⚠️ نسخة الخريطة الرسومية المحفوظة لا تُقرأ — تُعرض الآن من الإنترنت. أعد تنزيلها من «حفظ المنطقة»'
                      : '⚠️ نسخة الخريطة الرسومية المحفوظة لا تُقرأ (ربما حذفها النظام) — أعد تنزيلها عند توفر الإنترنت', 7000);
      return online ? this.remoteLayer() : null;
    }
    const archive = new pmtiles.PMTiles(source);
    const layer = protomapsL.leafletLayer({
      url: archive, flavor: (typeof Night !== 'undefined' && Night.dark()) ? 'dark' : 'light', lang: LG.ui === 'en' ? 'en' : 'ar', maxDataZoom: meta.maxzoom || 13,
      attribution: '© OpenStreetMap · Protomaps', updateWhenZooming: false, keepBuffer: TILE_BUF, devicePixelRatio: TILE_DPR
    });
    if (layer.setZIndex) layer.setZIndex(4);
    return layer;
  },

  async refreshUI() {
    const m = await this.meta();
    this.hasData = !!m;
    if (m && !this._vcClean) { this._vcClean = 1; try { caches.delete('dk-vec-web-v1'); localStorage.removeItem('dk_vcb'); } catch (e) {} }   // the full map is saved: the web copy is no longer needed
    const b = $('#vec-dl'), r = $('#vec-rm');
    const st = $('#vs-state'), vb = $('#vs-dl'), vr = $('#vs-rm');
    if (st) {
      st.textContent = m && m.apk ? '✅ مضمّنة في تطبيق السيارة — لا تحتاج تنزيل'
        : this.broken ? '⚠️ النسخة المحفوظة لا تُقرأ (ربما حذف النظام جزءاً منها) — أعد تنزيلها'
        : m ? `✅ محفوظة على هذا الجهاز (${Math.round((m.size || 0) / 1048576)} م.ب) — تعمل بدون إنترنت`
        : '⚠️ غير محفوظة على هذا الجهاز — تُعرض من الإنترنت فقط';
      if (vb) { vb.hidden = !!(m && m.apk); vb.textContent = this.broken ? '🔄 إعادة تنزيل الخريطة الرسومية' : m ? '🔄 تحديث الخريطة الرسومية' : '⬇️ تنزيل الخريطة الرسومية (≈255 م.ب)'; }
      if (vr) vr.hidden = !m || !!m.apk;
    }
    const ds = $('#vec-dl-st');
    if (ds) ds.textContent = m && m.apk ? '✅ مضمّنة في التطبيق' : this.broken ? '⚠️ النسخة المحفوظة لا تُقرأ — أعد التنزيل' : m ? `✅ محفوظة على الجهاز (${Math.round((m.size || 0) / 1048576)} م.ب)` : '⚠️ غير محفوظة — تُعرض من الإنترنت فقط';
    if (m && m.apk) { if (b) { b.textContent = '✓ مضمّنة'; b.disabled = true; } if (r) r.hidden = true; return; }
    if (b) { b.disabled = false; b.textContent = this.broken ? '🔄 إعادة تنزيل' : m ? '🔄 تحديث' : '⬇️ تنزيل'; }
    if (r) r.hidden = !m;
  }
};

/* =====================================================================
 * §14c SEARCH — «إلى أين؟» offline place search
 * ---------------------------------------------------------------------
 * Sources, in this order: coordinates / Google-Maps links, saved places,
 * and the offline index vector/search.json (every named feature of the
 * vector map: cities, villages, districts, roads, valleys, mountains,
 * fuel, mosques, wells…), built by tools/build_search.py. The index is
 * stored with the vector map in IndexedDB, so search works offline.
 * Arabic is normalised (أ/إ/آ→ا, ة→ه, ى→ي, no diacritics or tatweel).
 * ===================================================================== */
const KIND_AR = {
  city: ['مدينة', '🏙️'], town: ['بلدة', '🏘️'], village: ['قرية', '🏡'], hamlet: ['هجرة', '🏡'],
  locality: ['موقع', '📍'], neighbourhood: ['حي', '🏘️'], suburb: ['حي', '🏘️'], macrohood: ['حي', '🏘️'],
  isolated_dwelling: ['مسكن', '🏠'], farm: ['مزرعة', '🌴'], region: ['منطقة', '🗺️'], country: ['دولة', '🗺️'],
  fuel: ['محطة وقود', '⛽'], place_of_worship: ['مسجد', '🕌'], hospital: ['مستشفى', '🏥'], clinic: ['مستوصف', '🏥'],
  pharmacy: ['صيدلية', '💊'], school: ['مدرسة', '🏫'], university: ['جامعة', '🎓'], college: ['كلية', '🎓'],
  police: ['شرطة', '🚓'], restaurant: ['مطعم', '🍽️'], cafe: ['مقهى', '☕'], fast_food: ['مطعم', '🍽️'],
  supermarket: ['تموينات', '🛒'], convenience: ['بقالة', '🛒'], marketplace: ['سوق', '🛒'], hotel: ['فندق', '🏨'],
  bank: ['بنك', '🏦'], atm: ['صراف', '🏧'], car_repair: ['ورشة', '🔧'], park: ['حديقة', '🌳'],
  peak: ['جبل', '⛰️'], volcano: ['بركان', '⛰️'], hill: ['تل', '⛰️'], valley: ['وادي', '🏜️'], wadi: ['وادي', '🏜️'],
  sand: ['رمال', '🏜️'], desert: ['صحراء', '🏜️'], dune: ['كثبان', '🏜️'], beach: ['شاطئ', '🏖️'],
  water: ['ماء', '💧'], lake: ['بحيرة', '💧'], reservoir: ['خزان', '💧'], spring: ['عين', '💧'], well: ['بئر', '💧'],
  water_well: ['بئر', '💧'], river: ['وادي / شعيب', '🏜️'], stream: ['شعيب', '🏜️'], canal: ['قناة', '💧'], wetland: ['سبخة', '💧'],
  administrative: ['منطقة إدارية', '🗺️'], place: ['مكان', '📍'], scrub: ['شجيرات', '🌿'], rail: ['سكة حديد', '🚆'], ferry: ['عبّارة', '⛴️'],
  mall: ['مجمع تجاري', '🛍️'], townhall: ['بلدية', '🏛️'], post_office: ['بريد', '📮'], library: ['مكتبة', '📚'], stadium: ['ملعب', '🏟️'], bare_rock: ['صخور', '🪨'], ocean: ['بحر', '🌊'], sea: ['بحر', '🌊'], bay: ['خليج', '🌊'],
  aerodrome: ['مطار', '✈️'], airport: ['مطار', '✈️'], station: ['محطة', '🚉'], bus_stop: ['موقف', '🚌'],
  highway: ['طريق سريع', '🛣️'], major_road: ['طريق', '🛣️'], minor_road: ['شارع', '🛣️'], other: ['طريق', '🛣️'], path: ['ممر', '🥾'],
  military: ['منطقة عسكرية', '⚠️'], nature_reserve: ['محمية', '🌿'], national_park: ['متنزه', '🌿'], protected_area: ['محمية', '🌿'],
  attraction: ['معلم', '⭐'], museum: ['متحف', '🏛️'], archaeological_site: ['موقع أثري', '🏛️'], ruins: ['آثار', '🏛️'], viewpoint: ['مطل', '👁️'],
  camp_site: ['مخيم', '⛺'], industrial: ['منطقة صناعية', '🏭'], residential: ['سكني', '🏘️'], cemetery: ['مقبرة', '🪦'],
  // «معالم البر» (vector/landmarks.json)
  pool: ['غدير / خبرا', '💧'], sabkha: ['سبخة', '⚪'], mountain: ['جبل', '⛰️'], ridge: ['حافة / طويق', '⛰️'], erg: ['عرق / نفود', '🏜️'],
  plain: ['سهل / صمان', '🟫'], harra: ['حرة', '🌋'], depression: ['قاع / فيضة', '🟤'], cave: ['غار / دحل', '🕳️'], pass: ['ثنية / نقب', '⛰️'],
  oasis: ['واحة', '🌴'], raudha: ['روضة', '🌿'], tree: ['شجرة معروفة', '🌳'], ruin: ['أثر', '🏛️']
};
const PLACE_RANK = { country: 0, region: 1, city: 2, town: 3, village: 4, suburb: 5, neighbourhood: 5, hamlet: 6, locality: 6 };

function normAr(t) {
  return String(t || '').toLowerCase()
    .replace(/[ً-ٰٟـ]/g, '')       // diacritics, tatweel
    .replace(/[أإآٱ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي').replace(/ؤ/g, 'و').replace(/ئ/g, 'ي')
    .replace(/[٠-٩]/g, d => '٠١٢٣٤٥٦٧٨٩'.indexOf(d))
    .replace(/\s+/g, ' ').trim();
}

/** 🎤 Search by voice (where the browser can listen: Safari on iPhone, Chrome): say the place,
 *  the search page opens with it. The 🎤 buttons are hidden where it isn't available. */
const VoiceSearch = {
  ok() { return !!(window.SpeechRecognition || window.webkitSpeechRecognition); },
  init() { document.body.classList.toggle('has-mic', this.ok()); },
  start() {
    const R = window.SpeechRecognition || window.webkitSpeechRecognition; if (!R) return;
    if (this.rec) { try { this.rec.abort(); } catch (e) {} this.rec = null; }
    const rec = new R(); this.rec = rec;
    rec.lang = LG.ui === 'en' ? 'en-US' : 'ar-SA'; rec.interimResults = true; rec.maxAlternatives = 1;
    const sheetOpen = document.querySelector('#sheet-search.open');
    if (!sheetOpen) Search.open(true);
    const q = $('#srch-q'); q.value = ''; q.placeholder = '🎤 تكلّم الآن…'; document.body.classList.add('listening');
    let final = '';
    rec.onresult = e => {
      let t = ''; for (let k = 0; k < e.results.length; k++) { t += e.results[k][0].transcript; if (e.results[k].isFinal) final = t; }
      q.value = t; Search.render();
    };
    const end = () => {
      document.body.classList.remove('listening'); q.placeholder = 'البحث هنا'; this.rec = null;
      const v = (final || q.value).trim();
      if (v) { q.value = v; Search.render(); try { Search.fetchOnline(v); } catch (e) {} }
    };
    rec.onend = end;
    rec.onerror = e => { if (e.error === 'not-allowed' || e.error === 'service-not-allowed') UI.toast('اسمح باستخدام الميكروفون للبحث بالصوت', 4000); };
    try { rec.start(); navigator.vibrate && navigator.vibrate(30); } catch (e) { end(); }
  }
};

const Search = {
  idx: null,          // { kinds, d, norm[] }
  loading: null,

  async load() {
    if (this.idx) return this.idx;
    if (this.loading) return this.loading;
    this.loading = (async () => {
      let text = null;
      try { const r = await Vector.get('__search'); if (r && r.blob) text = await r.blob.text(); } catch (e) {}
      if (!text && (navigator.onLine !== false || window.AndroidApp)) {
        try {
          const resp = await fetch('./vector/search.json', { cache: 'no-store' });
          if (resp.ok) { const blob = await resp.blob(); text = await blob.text(); Vector.put({ name: '__search', blob }).catch(() => {}); }
        } catch (e) {}
      }
      const packs = Object.keys((typeof Packs !== 'undefined' && Packs.installed) || {});
      if (!text && !packs.length) { this.loading = null; return null; }
      const j = text ? JSON.parse(text) : { kinds: [], d: [] };
      for (const cc of packs) {                       // country packs: append their names
        try {
          const pj = JSON.parse(await Packs.text(cc, 'search.json'));
          const map = pj.kinds.map(k => { let i = j.kinds.indexOf(k); if (i < 0) { i = j.kinds.length; j.kinds.push(k); } return i; });
          for (const r of pj.d) j.d.push([r[0], r[1], r[2], r[3], map[r[4]]]);
        } catch (e) {}
      }
      // «معالم البر»: wells, wadis, mountains, raudhas… (GeoNames + OpenStreetMap)
      try {
        const lm = await Landmarks.load();
        if (lm) {
          const map = lm.kinds.map(k => { let i = j.kinds.indexOf(k); if (i < 0) { i = j.kinds.length; j.kinds.push(k); } return i; });
          for (const r of lm.d) j.d.push([r[0], r[1], r[2], r[3], map[r[4]]]);
        }
      } catch (e) {}
      // names in Persian or Hebrew script (from neighbouring countries) only clutter Arabic search
      const FOREIGN = /[\u067E\u0686\u0698\u06AF\u06A9\u06CC\u0590-\u05FF]/;
      j.d = j.d.filter(r => !FOREIGN.test(r[0]));
      j.norm = j.d.map(r => normAr(r[0]) + (r[1] ? ' ' + normAr(r[1]) : ''));
      j.kindKey = j.kinds.map(k => k.split(':')[1] || k.split(':')[0]);
      j.kindLayer = j.kinds.map(k => k.split(':')[0]);
      this.idx = j;
      return j;
    })();
    return this.loading;
  },

  label(kindKey, layer) {
    const k = KIND_AR[kindKey] || (layer === 'roads' ? KIND_AR.major_road : layer === 'water' ? KIND_AR.water : null);
    return k || ['مكان', '📍'];
  },

  /** Returns up to `max` results for the query. */
  query(q, max = 40) {
    const out = [];
    const qn = normAr(q);
    if (!qn) return out;
    const here = S.pos || (MapView.map ? (c => ({ lat: c.lat, lon: c.lng }))(MapView.map.getCenter()) : null);
    const dist = (la, lo) => here ? haversine(here.lat, here.lon, la, lo) : 0;

    // 1. Coordinates or a Google-Maps link.
    const pair = parsePair(q);
    if (pair) {
      let pn = ''; try { const m = q.match(/\/maps\/place\/([^/@?]+)/); if (m) pn = decodeURIComponent(m[1]).replace(/\+/g, ' '); } catch (e) {}
      if (!pn && pair.name) pn = pair.name;
      const isG = /google\.[a-z.]+\/maps|maps\.google\./i.test(q), isLink = isG || /https?:\/\/|geo:/i.test(q);
      out.push(Search.linkItem(pair, pn, isG ? 'رابط جوجل ماب' : isLink ? 'رابط موقع' : 'إحداثيات'));
    }

    // «بير»، «غدير»، «روضة قريبة»، «جبال»… alone → the nearest desert landmarks of that kind
    const LMG = [[/^(بير|بئر|ابار|آبار|بيار|ابيار)$/, ['well']], [/^(عين|عيون)$/, ['spring']], [/^(غدير|غدران|خبرا|خبراء|خبره|مستنقع)$/, ['pool']],
      [/^(وادي|اوديه|أودية|شعيب|شعاب|شعبان|تلعه|تلعة)$/, ['wadi']], [/^(جبل|جبال|قمه|قمة|تل|تلال|طويق|حافه)$/, ['mountain', 'peak', 'hill', 'ridge']],
      [/^(نفود|عرق|عروق|رمال|طعس|كثبان)$/, ['erg', 'dune']], [/^(روضه|روضة|رياض|فيضه|فيضة|فياض|قاع|قيعان)$/, ['raudha', 'depression', 'plain']],
      [/^(غار|دحل|دحول|كهف)$/, ['cave']], [/^(ثنيه|ثنية|نقب|عقبه|عقبة)$/, ['pass']], [/^(حره|حرة)$/, ['harra']], [/^(سبخه|سبخة)$/, ['sabkha']], [/^(واحه|واحة)$/, ['oasis']]];
    const qw = qn.split(' ').filter(w => !['قريب', 'قريبه', 'اقرب', 'حولي', 'مني', 'القريب', 'القريبه', 'هنا'].includes(w));
    const lmg = qw.length === 1 && LMG.find(x => x[0].test(qw[0]));
    if (lmg && Landmarks.data) {
      const j = Landmarks.data, want = new Set(lmg[1]), hits = [];
      for (const r of j.d) if (want.has(j.key[r[4]])) hits.push({ r, d: dist(r[2], r[3]) });
      hits.sort((a, b) => a.d - b.d);
      return out.concat(hits.slice(0, max).map(h => { const kk = j.key[h.r[4]], k = KIND_AR[kk] || ['معلم', '📍'];
        return { name: h.r[0], en: h.r[1], lat: h.r[2], lon: h.r[3], icon: k[1], label: k[0], type: 'idx', d: h.d, kk }; }));
    }

    const toks = qn.split(' ');
    const match = n => toks.every(t => n.includes(t));

    // 2. Saved places.
    for (const w of S.waypoints) {
      const n = normAr(w.name + ' ' + (w.region || '') + ' ' + (w.note || ''));
      if (match(n)) { const c = CATS[w.cat] || CATS.other; out.push({ name: w.name, lat: w.lat, lon: w.lon, icon: c.icon, label: 'محفوظ · ' + c.label, type: 'wp', w, d: dist(w.lat, w.lon) }); }
    }
    for (const t of S.tracks) {
      if (!match(normAr(t.name))) continue;
      const segs = t.segments.filter(sg => sg.length);
      if (!segs.length) continue;
      const last = segs[segs.length - 1][segs[segs.length - 1].length - 1];
      out.push({ name: t.name, lat: last[0], lon: last[1], icon: '〰', label: 'مسار محفوظ · ' + fmtDist(t.distance), type: 'trk', t, d: dist(last[0], last[1]) });
    }
    out.sort((a, b) => (a.d || 0) - (b.d || 0));

    // 3. Offline index.
    const j = this.idx;
    if (j) {
      const hits = [];
      for (let i = 0; i < j.d.length; i++) {
        const n = j.norm[i];
        if (!match(n)) continue;
        const r = j.d[i], kk = j.kindKey[r[4]], layer = j.kindLayer[r[4]];
        const d = dist(r[2], r[3]);
        hits.push({ i, score: d, d, kk, layer });                  // nearest first
        if (hits.length > 30000) break;
      }
      hits.sort((a, b) => a.score - b.score);
      const shown = [];
      for (const h of hits) {
        if (shown.length >= max) break;
        const r = j.d[h.i];
        // Long valleys/roads are stored in pieces: show one per name within 25 km.
        if (shown.some(x => x.name === r[0] && x.kk === h.kk && haversine(x.lat, x.lon, r[2], r[3]) < 25000)) continue;
        const [lbl, ico] = this.label(h.kk, h.layer);
        shown.push({ name: r[0], en: r[1], lat: r[2], lon: r[3], icon: ico, label: lbl, type: 'idx', d: h.d, kk: h.kk });
      }
      out.push(...shown);
    }
    // 3b. Place layers (fuel, health, pharmacies, shops, cafes): a generic word lists the nearest
    //     of that kind ("صيدلية", "مستشفى", "بنزين" …); a name or brand matches directly.
    {
      const GEN = { fuel: /وقود|بنزين|ديزل|محط|fuel|petrol|gas/i, hospital: /مستشف|hospital/i, hc: /مركز صحي|صحي|رعاي|health/i,
        clinic: /عياد|مستوصف|طبيب|اسنان|أسنان|clinic|doctor|dent/i, pharmacy: /صيدل|pharm/i,
        supermarket: /سوبر|ماركت|هايبر|تموين|supermarket|market/i, grocery: /بقال|تموين|grocery|mini/i, cafe: /قهو|مقهى|كوفي|كافي|cafe|coffee/i,
        hotel: /فندق|فنادق|شقق|نزل|سكن|hotel|resort/i, mall: /مول|مجمع تجاري|مركز تسوق|mall/i, tour: /سياح|معلم|متحف|قلعه|قلعة|اثري|أثري|مطل|tourist|museum/i };
      for (const k of Object.keys(POI_KINDS)) {
        const arr = Poi.data[k]; if (!arr || !arr.length) continue;
        const generic = GEN[k].test(q), fh = [];
        for (const p of arr) {
          if (!generic && !(p[2] && match(normAr(p[2]))) && !(p[3] && match(normAr(p[3])))) continue;
          fh.push({ p, d: dist(p[0], p[1]) });
          if (fh.length > 20000) break;
        }
        fh.sort((a, b) => a.d - b.d);
        for (const h of fh.slice(0, generic ? 12 : 6)) out.push({ name: Poi.title(k, h.p), lat: h.p[0], lon: h.p[1], icon: POI_KINDS[k].icon, label: Poi.sub(k, h.p), type: 'idx', d: h.d });
      }
    }
    // Everything (saved places, saved tracks, index) nearest first; a typed coordinate stays on top.
    out.sort((a, b) => (a.type === 'coord' ? -1 : 0) - (b.type === 'coord' ? -1 : 0) || (a.d || 0) - (b.d || 0));
    return out.slice(0, max + 10);
  },

  online: [], onlineQ: '', onlineBusy: false,

  /** «➕ محطة» mode: put the places that lie ON the route ahead first (then the ones with the smallest detour),
   *  and say how far off the route each one is. */
  routeRank(list) {
    const t = S.target;
    if (!(this.stopUntil && Date.now() < this.stopUntil && t && t.pts && t.cum && list && list.length)) return;
    const pts = t.pts, from = Math.max(0, (t.near || 0) - 1), cl = Math.cos((S.pos ? S.pos.lat : pts[0][0]) * Math.PI / 180), k = 111320;
    const step = Math.max(1, Math.floor((pts.length - from) / 1500));
    for (const r of list) {
      if (r.lat == null || r.lon == null || !(r.lat || r.lon)) { r._off = 1e9; continue; }
      let best = 1e12, bi = from;
      for (let i = from; i < pts.length; i += step) { const dy = (pts[i][0] - r.lat) * k, dx = (pts[i][1] - r.lon) * k * cl, d = dx * dx + dy * dy; if (d < best) { best = d; bi = i; } }
      r._off = Math.sqrt(best); r._along = t.cum[bi] - (t.along || 0);
      if (!r._tag) { r._tag = true; const w = r._off < 400 ? '🛣️ على مسارك' : '↔ ' + fmtDist(r._off) + ' عن المسار'; r.sub = w + (r.sub ? ' · ' + r.sub : ''); }
    }
    const bk = r => r._along < -150 ? 2 : r._off > 400 ? 1 : 0;      // 0 on the route ahead · 1 a detour · 2 behind you
    list.sort((a, b) => (bk(a) - bk(b)) || (bk(a) === 0 ? a._along - b._along : a._off - b._off));
  },

  /** Online lookup (OpenStreetMap Nominatim) for any place in the world — only when connected.
   *  Rate-limited by the caller (≥ 900 ms after typing stops, min 3 chars). */
  /** Saudi short address (4 letters + 4 digits, e.g. EMMA4120) via the official SPL API (needs a free key). */
  /** GET JSON — through the Android app's native HTTP when available (no CORS limits),
   *  otherwise the browser's fetch. Returns { status, json }. */
  natGet(url, key) {
    if (window.AndroidApp && AndroidApp.httpGet) return new Promise(res => {
      const id = 'h' + Date.now() + Math.random().toString(36).slice(2, 6);
      const map = window.__httpWait || (window.__httpWait = {});
      window.__nativeHttp = window.__nativeHttp || ((i, st, body) => { const f = map[i]; delete map[i]; if (f) f(st, body); });
      const to = setTimeout(() => { delete map[id]; res({ status: 0, json: null }); }, 20000);
      map[id] = (st, body) => { clearTimeout(to); let j = null; try { j = JSON.parse(body); } catch (e) {} res({ status: st, json: j }); };
      try { AndroidApp.httpGet(id, url, key || ''); } catch (e) { clearTimeout(to); delete map[id]; res({ status: 0, json: null }); }
    });
    const ctl = new AbortController(); const to = setTimeout(() => ctl.abort(), 12000);
    return fetch(url, { signal: ctl.signal }).then(async r => { clearTimeout(to); return { status: r.status, json: await r.json().catch(() => null) }; })
      .catch(() => { clearTimeout(to); return { status: 0, json: null }; });
  },

  async fetchShort(code) {
    const key = (S.settings.natKey || DEFAULT_NAT_KEY || '').trim();
    this.onlineQ = code;
    if (!key) { this.online = [{ name: code, sub: X('أضف مفتاح العنوان الوطني في الإعدادات', 'Add your National Address key in Settings'), lat: 0, lon: 0, icon: '🔑', label: X('العنوان الوطني', 'National Address'), type: 'nokey', d: 0 }]; this.render(); return; }
    if (navigator.onLine === false) { this.online = []; this.render(); return; }
    this.onlineBusy = true; this.render();
    try {
      // Two official SPL endpoints can resolve a short code; try both (which one your key covers varies).
      // One call per search (the free plan allows 100/month, 1 per 5 s); results are cached.
      const urls = [
        'https://apina.address.gov.sa/NationalAddress/NationalAddressByShortAddress/NationalAddressByShortAddress?format=json&encode=utf8&language=' + (LG.ui === 'en' ? 'E' : 'A') + '&page=1&shortaddress=' + encodeURIComponent(code) + '&api_key=' + encodeURIComponent(key)
      ];
      const cache = this._natCache || (this._natCache = JSON.parse(localStorage.getItem('natCache') || '{}'));
      if (cache[code]) { this.online = cache[code]; this.onlineBusy = false; this.render(); return; }
      if (Date.now() - (this._natLast || 0) < 5200) await new Promise(r => setTimeout(r, 5200 - (Date.now() - this._natLast)));
      this._natLast = Date.now();
      let r = null, j = null, hasPts = false;
      for (const u of urls) {
        const res = await this.natGet(u, key);
        if (!r || res.status) { r = res; j = res.json; }
        hasPts = /"(lat|latitude|y)"\s*:\s*"?-?\d/i.test(JSON.stringify(res.json || {}));
        if (hasPts) { r = res; j = res.json; break; }
      }
      if (r && r.status === 0) throw new Error('net');
      if (!r) throw new Error('net');
      const pts = [];
      const walk = o => {                                  // find {lat, lon} pairs whatever the field names
        if (!o || typeof o !== 'object') return;
        const ks = Object.keys(o);
        const la = ks.find(k => /^(lat|latitude|y)$/i.test(k)), lo = ks.find(k => /^(lon|lng|long|longitude|x)$/i.test(k));
        if (la && lo && isFinite(+o[la]) && isFinite(+o[lo]) && (+o[la]) !== 0) { pts.push({ lat: +o[la], lon: +o[lo], o }); return; }
        ks.forEach(k => walk(o[k]));
      };
      walk(j);
      const txt = o => [o.BuildingNumber, o.StreetName, o.District, o.City].filter(Boolean).join('، ');
      this.online = pts.slice(0, 5).map(x => ({ name: code, sub: txt(x.o), lat: x.lat, lon: x.lon, icon: '🏠', label: X('العنوان الوطني', 'National Address'), type: 'net', d: 0 }));
      if (this.online.length) { try { cache[code] = this.online; localStorage.setItem('natCache', JSON.stringify(cache)); } catch (e) {} }
      if (!this.online.length) this.online = [{ name: code, sub: r.status === 429 ? X('تجاوزت حد الطلبات — حاول بعد قليل', 'Rate limit — try again shortly') : r.status === 401 || r.status === 403 ? X('المفتاح غير صالح', 'Invalid key') : X('لم يُعثر على العنوان', 'Address not found'), lat: 0, lon: 0, icon: '⚠️', label: X('العنوان الوطني', 'National Address'), type: 'nokey', d: 0 }];
    } catch (e) {
      this.online = [{ name: code, sub: X('تعذّر الاتصال بخدمة العنوان الوطني', 'Could not reach the National Address service'), lat: 0, lon: 0, icon: '⚠️', label: X('العنوان الوطني', 'National Address'), type: 'nokey', d: 0 }];
    }
    this.onlineBusy = false; this.render();
  },

  /** Category words → OpenStreetMap tags, for «nearest first» online search (مطعم، مسجد، بنك …). */
  CATS_ONLINE: [
    [/مطعم|مطاعم|اكل|أكل|وجبات|بروست|شاورما|restaurant|food/i, ['amenity~"^(restaurant|fast_food|food_court)$"'], '🍽️', 'مطعم'],
    [/مقهى|مقاهي|كوفي|كافيه|قهوه|قهوة|cafe|coffee/i, ['amenity=cafe', 'shop=coffee'], '☕', 'مقهى'],
    [/مسجد|مساجد|جامع|صلاه|صلاة|mosque/i, ['amenity=place_of_worship'], '🕌', 'مسجد'],
    [/صيدلي|pharm/i, ['amenity=pharmacy'], '💊', 'صيدلية'],
    [/مستشفى|مستشفيات|طوارئ|hospital/i, ['amenity=hospital'], '🏥', 'مستشفى'],
    [/عياده|عيادة|مستوصف|مجمع طبي|اسنان|أسنان|clinic|dentist/i, ['amenity~"^(clinic|doctors|dentist)$"'], '🩺', 'عيادة'],
    [/بقاله|بقالة|بقالات|تموينات|grocery/i, ['shop~"^(convenience|grocery|general)$"'], '🏪', 'بقالة'],
    [/سوبر ?ماركت|هايبر|supermarket/i, ['shop~"^(supermarket|hypermarket)$"'], '🛒', 'سوبرماركت'],
    [/محطه|محطة|بنزين|وقود|ديزل|fuel|petrol/i, ['amenity=fuel'], '⛽', 'محطة وقود'],
    [/بنك|مصرف|صراف|bank|atm/i, ['amenity~"^(bank|atm)$"'], '🏦', 'بنك / صراف'],
    [/فندق|فنادق|شقق|hotel/i, ['tourism~"^(hotel|motel|guest_house|apartment)$"'], '🏨', 'سكن'],
    [/مخبز|مخابز|bakery/i, ['shop=bakery'], '🥖', 'مخبز'],
    [/ورشه|ورشة|بنشر|كفرات|اطارات|إطارات|repair|tyre/i, ['shop~"^(car_repair|tyres)$"'], '🔧', 'ورشة / بنشر'],
    [/مغسله|مغسلة|car ?wash/i, ['amenity=car_wash'], '🚿', 'مغسلة سيارات'],
    [/سيارات|معرض سيار|معارض|وكاله|وكالة|car ?dealer|showroom/i, ['shop~"^(car|car_parts)$"'], '🚗', 'سيارات'],
    [/حديقه|حديقة|منتزه|park/i, ['leisure=park'], '🌳', 'حديقة'],
    [/مول|مجمع تجاري|mall/i, ['shop~"^(mall|department_store)$"'], '🛍️', 'مركز تسوق'],
    [/حلاق|صالون|barber/i, ['shop=hairdresser'], '💈', 'حلاق'],
    [/دوره مياه|دورة مياه|حمام|toilet/i, ['amenity=toilets'], '🚻', 'دورة مياه']
  ],

  /** «مطعم» etc.: the nearest ones around you from OpenStreetMap (online), nearest first. */
  /** Nearest places of a kind around you (OpenStreetMap / Overpass). Both servers are asked
   *  at once (first answer wins, 9 s each), the circle widens 5 → 25 → 80 km only when too
   *  few are found, every step shows its results at once, and answers are kept 15 min. */
  async fetchNearbyCat(q, cat, here, onPart) {
    const [, tags, icon, label] = cat;
    this._catCache = this._catCache || {};
    const ck = label + '|' + here.lat.toFixed(2) + ',' + here.lon.toFixed(2), hit = this._catCache[ck];
    if (hit && Date.now() - hit.t < 900000) return hit.res.map(x => Object.assign({}, x, { d: haversine(here.lat, here.lon, x.lat, x.lon) })).sort((a, b) => a.d - b.d);
    const sel = tags.map(t => `nwr[${t}](around:R,${here.lat.toFixed(5)},${here.lon.toFixed(5)});`).join('');
    const ask = async (ep, query) => {
      const ctl = new AbortController(); const to = setTimeout(() => ctl.abort(), 9000);
      try {
        const r = await fetch(ep, { method: 'POST', body: 'data=' + encodeURIComponent(query), headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, signal: ctl.signal });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return await r.json();
      } finally { clearTimeout(to); }
    };
    const first = ps => new Promise((ok, no) => { let n = ps.length; ps.forEach(p => p.then(ok, () => { if (--n === 0) no(new Error('none')); })); });
    let best = [];
    for (const R of [5000, 25000, 80000]) {
      const query = `[out:json][timeout:20];(${sel.replace(/R/g, R)});out center tags 80;`;
      let j = null;
      try { j = await first(['https://overpass-api.de/api/interpreter', 'https://overpass.kumi.systems/api/interpreter', 'https://maps.mail.ru/osm/tools/overpass/api/interpreter'].map(ep => ask(ep, query))); } catch (e) { break; }
      const res = (j.elements || []).map(e => {
        const c = e.lat != null ? e : (e.center || {}); const t = e.tags || {};
        return { name: t['name:ar'] || t.name || t['name:en'] || label, en: t['name:ar'] && t.name !== t['name:ar'] ? (t['name:en'] || '') : '', lat: c.lat, lon: c.lon,
                 icon, label: label + (t.brand && t.brand !== t.name ? ' · ' + t.brand : ''), type: 'net', d: haversine(here.lat, here.lon, c.lat, c.lon) };
      }).filter(x => x.lat != null).sort((a, b) => a.d - b.d).slice(0, 40);
      if (res.length > best.length) { best = res; if (onPart) onPart(best); }
      if (res.length >= 8) break;                 // enough near you; otherwise widen the circle
    }
    if (best.length) this._catCache[ck] = { t: Date.now(), res: best };
    return best;
  },

  /** Online search, Google-style: suggestions while you type, typo-tolerant, places near
   *  you first but anywhere found; a bare kind of place («مطعم», «صيدلية قريبة») lists the
   *  nearest ones around you. Photon (OpenStreetMap) first, Nominatim as a fallback. */
  async fetchOnline(q) {
    q = (q || '').trim();
    if (/^[A-Za-z]{4}\s?\d{4}$/.test(q) && (S.settings.natKey || DEFAULT_NAT_KEY)) return this.fetchShort(q.replace(/\s/g, '').toUpperCase());
    if (/(maps\.app\.goo\.gl|goo\.gl\/maps|g\.co\/kgs)\/\S+/i.test(q) && navigator.onLine !== false) {     // short Google Maps link
      const url = (q.match(/https?:\/\/\S+/) || ['https://' + q])[0];
      this.onlineBusy = true; this.render();
      const p = await Share.resolveShort(url);
      if ($('#srch-q').value.trim() !== q) return;
      this.online = p ? [Search.linkItem(p, p.name || 'موقع من رابط جوجل ماب', 'رابط جوجل ماب')]
                      : [{ name: 'تعذّر قراءة الرابط المختصر هنا', sub: 'افتحه في جوجل ماب واضغط على الدبوس وانسخ الإحداثيات (مثل 24.7136, 46.6753) والصقها هنا', lat: 0, lon: 0, icon: '⚠️', label: '', type: 'msg' }]
                        .concat(Share.chan() ? [{ name: '📤 أرسل الرابط كما هو لأجهزتي', sub: 'تطبيق السيارة يقرأ الرابط بنفسه ويعرض الموقع', lat: 0, lon: 0, icon: '🚗', label: '', type: 'sendlink', url }] : []);
      this.onlineQ = q; this.onlineBusy = false; this.render(); return;
    }
    if (q.length < 2 || navigator.onLine === false || parsePair(q)) { this.online = []; this.onlineQ = q; this.onlineBusy = false; this.render(); return; }
    if (q === this.onlineQ && this.online.length && !this.onlineBusy) { this.render(); return; }
    const seq = (this._seq = (this._seq || 0) + 1);
    this.onlineBusy = true; this.render();
    try {
      const c = MapView.map ? MapView.map.getCenter() : null;
      const here = S.pos || (c ? { lat: c.lat, lon: c.lng } : null);
      // «مطعم»، «صيدلية قريبة»، «محطات وقود»: only the kind (plus words like قريب/حولي) → nearest around you
      const cat = here && this.CATS_ONLINE.find(x => x[0].test(q));
      const STOP = ['قريب', 'قريبه', 'اقرب', 'حولي', 'بالقرب', 'مني', 'القريب', 'القريبه', 'هنا', 'near', 'me', 'nearby', 'around'];
      const rest = cat ? normAr(q.replace(new RegExp(cat[0].source, 'gi'), ' ')).split(/\s+/).filter(w => w && !STOP.includes(w) && w.length > 1).join('') : '';
      if (cat && rest.length <= 2) {
        // results show as soon as each step answers (re-sorted nearest first), the search goes on
        const res = await this.fetchNearbyCat(q, cat, here, part => { if (seq === this._seq) { this.online = part; this.onlineQ = q; this.render(); } });
        if (seq !== this._seq) return;
        if (res.length) { this.online = res; this.onlineQ = q; this.onlineBusy = false; this.render(); return; }
      }
      // several channels at once, each answer shown as it comes, then merged and ranked
      const res = await this.channels(q, here, cat, part => { if (seq === this._seq) { this.online = part; this.onlineQ = q; this.render(); } });
      if (seq !== this._seq) return;                                     // user kept typing
      this.online = res;
      this.onlineQ = q;
    } catch (e) { if (seq === this._seq) this.online = []; }
    if (seq === this._seq) { this.onlineBusy = false; this.render(); }
  },
  /* ---- Search channels (OpenStreetMap) ----------------------------------------
   *  1 Photon with what you typed   2 Photon with likely variants (without «ال/لل»,
   *  without the kind word)   3 Nominatim   4 Overpass: the core name, spelling-tolerant
   *  (ا/أ/إ، ه/ة، ي/ى…), in name / Arabic name / English name / brand, around you —
   *  catches shops the other services miss. Results are merged (same place once),
   *  then ranked by how well the name matches (typo-tolerant) and how near it is. */
  variants(q, cat) {
    const STOP = ['قريب', 'قريبه', 'اقرب', 'حولي', 'بالقرب', 'مني', 'القريب', 'القريبه', 'هنا', 'في', 'near', 'me', 'nearby'];
    const strip = w => w.length > 4 ? w.replace(/^(وال|بال|كال|فال|لل|ال)/, '') : w;
    const words = normAr(q).split(' ').filter(Boolean);
    const isCat = w => cat && cat[0].test(w);
    const nameW = words.filter(w => !isCat(w) && !STOP.includes(w));
    const alt = [nameW.join(' '), words.map(strip).join(' '), nameW.map(strip).join(' ')]
      .map(v => v.trim()).filter((v, i, a) => v && v.length > 1 && v !== normAr(q) && a.indexOf(v) === i);
    const core = nameW.map(strip).sort((a, b) => b.length - a.length)[0] || '';
    return { alt, core, nameW };
  },
  arRx(w) {                                                    // spelling-tolerant pattern for Overpass
    const m = { 'ا': '[اأإآ]', 'ه': '[هة]', 'ي': '[يىئ]', 'و': '[وؤ]' };
    return w.split('').map(c => m[c] || c.replace(/[.*+?^${}()|[\]\\"]/g, '')).join('');
  },
  async overName(core, here, cat) {
    const rx = this.arRx(core), R = 60000, at = `(around:${R},${here.lat.toFixed(4)},${here.lon.toFixed(4)})`;
    const keys = ['name', 'name:ar', 'name:en', 'brand', 'brand:ar', 'operator'];
    const query = `[out:json][timeout:9];(${keys.map(k => `nwr["${k}"~"${rx}",i]${at};`).join('')});out center tags 60;`;
    const ask = async ep => {
      const ctl = new AbortController(); const to = setTimeout(() => ctl.abort(), 9000);
      try { const r = await fetch(ep, { method: 'POST', body: 'data=' + encodeURIComponent(query), headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, signal: ctl.signal }); if (!r.ok) throw new Error(); return await r.json(); }
      finally { clearTimeout(to); }
    };
    const eps = ['https://overpass-api.de/api/interpreter', 'https://overpass.kumi.systems/api/interpreter', 'https://maps.mail.ru/osm/tools/overpass/api/interpreter'];
    let j;
    try { j = await new Promise((ok, no) => { let n = eps.length; eps.forEach(e => ask(e).then(ok, () => { if (--n === 0) no(); })); }); } catch (e) { return []; }
    return (j.elements || []).map(e => {
      const c = e.lat != null ? e : (e.center || {}), t = e.tags || {};
      const k = Object.keys(t).map(x => KIND_AR[t[x]]).find(Boolean);
      const name = t['name:ar'] || t.name || t['name:en'] || t.brand || core;
      const where = [t['addr:district'] || t['addr:suburb'], t['addr:city']].filter(Boolean).join('، ');
      return { name, en: t['name:en'] && t['name:en'] !== name ? t['name:en'] : '', sub: where, lat: c.lat, lon: c.lon,
               icon: k ? k[1] : (cat ? cat[2] : '📍'), label: k ? k[0] : (cat ? cat[3] : 'مكان'), type: 'net', via: 'ovp',
               catHit: !!(cat && cat[1].some(tag => { const m = tag.match(/^(\w+)[=~]"?\^?\(?([^"$)]*)/); return m && t[m[1]] && new RegExp('^(' + m[2] + ')$').test(t[m[1]]); })),
               d: haversine(here.lat, here.lon, c.lat, c.lon) };
    }).filter(x => x.lat != null);
  },
  async channels(q, here, cat, onPart) {
    const v = this.variants(q, cat);
    const jobs = [this.photon(q, here), this.nominatim(q, here)].concat(v.alt.slice(0, 2).map(a => this.photon(a, here)));
    if (here && v.core.length >= 3) jobs.push(this.overName(v.core, here, cat));
    let all = [];
    const merge = list => {
      (list || []).forEach((x, i) => {
        if (x.rank == null) x.rank = i;
        const dup = all.find(y => haversine(x.lat, x.lon, y.lat, y.lon) < (normAr(x.name) === normAr(y.name) ? 250 : 25));
        if (dup) { dup.rank = Math.min(dup.rank, x.rank); dup.hits = (dup.hits || 1) + 1; if (!dup.sub && x.sub) dup.sub = x.sub; if (x.catHit) dup.catHit = true; }
        else all.push(Object.assign({ hits: 1 }, x));
      });
      onPart && onPart(all.slice());
    };
    await Promise.all(jobs.map(p => Promise.resolve(p).then(merge, () => {})));
    this.lastCore = v.core;
    return all;
  },
  lev(x, y) {
    const d = Array.from({ length: y.length + 1 }, (_, i) => i);
    for (let i = 1; i <= x.length; i++) { let p = d[0]; d[0] = i; for (let k = 1; k <= y.length; k++) { const t = d[k]; d[k] = Math.min(d[k] + 1, d[k - 1] + 1, p + (x[i - 1] === y[k - 1] ? 0 : 1)); p = t; } }
    return d[y.length];
  },
  /** Typo-tolerant likeness of two names, 0..1 (word by word). */
  like(a, b) {
    const lev = (x, y) => {
      if (Math.abs(x.length - y.length) > 3) return 9;
      const d = Array.from({ length: y.length + 1 }, (_, i) => i);
      for (let i = 1; i <= x.length; i++) { let p = d[0]; d[0] = i; for (let k = 1; k <= y.length; k++) { const t = d[k]; d[k] = Math.min(d[k] + 1, d[k - 1] + 1, p + (x[i - 1] === y[k - 1] ? 0 : 1)); p = t; } }
      return d[y.length];
    };
    const st = w => w.length > 4 ? w.replace(/^(وال|بال|لل|ال)/, '') : w;
    const A = normAr(a).split(' ').map(st), B = normAr(b).split(' ').map(st);
    if (!A.length || !B.length) return 0;
    let tot = 0;
    A.forEach(w => { let best = 0; B.forEach(u => { const m = Math.max(w.length, u.length); best = Math.max(best, u.includes(w) || w.includes(u) ? 0.9 : m ? 1 - lev(w, u) / m : 0); }); tot += best; });
    return tot / A.length;
  },
  /** «هل تقصد…؟»: close spellings from the offline index when little was found. */
  didYouMean(q) {
    if (!this.idx || !this.idx.d) return [];
    const qn = normAr(q); if (qn.length < 3) return [];
    const seen = new Set(), out = [];
    const j = this.idx, q0 = qn.replace(/^ال/, '');
    for (let i = 0; i < j.d.length; i++) {
      const n = j.norm[i]; if (!n || Math.abs(n.length - qn.length) > 3) continue;
      const n0 = n.replace(/^ال/, ''); if (n0[0] !== q0[0] && n0[1] !== q0[1]) continue;
      const nm = j.d[i][0]; if (seen.has(nm) || n0.length < q0.length - 1) continue;
      const L = Math.max(n0.length, q0.length), l = 1 - this.lev(q0, n0) / L;
      if (l >= 0.7 && n0 !== q0) {
        seen.add(nm);
        const big = /city|town/.test(j.kindKey[j.d[i][4]] || '') ? 0.15 : /village|suburb|quarter/.test(j.kindKey[j.d[i][4]] || '') ? 0.05 : 0;   // towns first
        out.push([l + big, nm]);
      }
    }
    return out.sort((a, b) => b[0] - a[0]).slice(0, 3).map(x => x[1]);
  },
  async photon(q, here) {
    try {
      const url = 'https://photon.komoot.io/api/?limit=15&q=' + encodeURIComponent(q) + (LG.ui === 'en' ? '&lang=en' : '')
        + (here ? `&lat=${here.lat.toFixed(4)}&lon=${here.lon.toFixed(4)}&location_bias_scale=0.4&zoom=11` : '');
      const ctl = new AbortController(); const to = setTimeout(() => ctl.abort(), 7000);
      const r = await fetch(url, { signal: ctl.signal }); clearTimeout(to);
      if (!r.ok) return null;
      const j = await r.json();
      return (j.features || []).map(f => {
        const p = f.properties || {}, [lo, la] = f.geometry.coordinates;
        const kind = KIND_AR[p.osm_value] || (p.osm_key === 'highway' ? KIND_AR.major_road : p.osm_key === 'place' ? ['مكان', '📍'] : null);
        const name = p.name || [p.street, p.housenumber].filter(Boolean).join(' ') || q;
        const where = [p.district || p.locality, p.city || p.county, p.state, p.country && !/السعودية|Saudi/.test(p.country) ? p.country : ''].filter(Boolean)
          .filter((v, i, a) => a.indexOf(v) === i && v !== name).slice(0, 3).join('، ');
        return { name, sub: where, lat: la, lon: lo, icon: kind ? kind[1] : '📍', label: kind ? kind[0] : 'مكان', type: 'net', place: p.osm_key === 'place' ? p.osm_value : '',
                 d: here ? haversine(here.lat, here.lon, la, lo) : 0 };
      });
    } catch (e) { return null; }
  },
  async nominatim(q, here) {
    try {
      const vb = here ? `&viewbox=${(here.lon - 1).toFixed(3)},${(here.lat + 1).toFixed(3)},${(here.lon + 1).toFixed(3)},${(here.lat - 1).toFixed(3)}` : '';
      const url = 'https://nominatim.openstreetmap.org/search?format=jsonv2&limit=15&addressdetails=1&accept-language=' + (LG.ui === 'en' ? 'en' : 'ar,en') + vb + '&q=' + encodeURIComponent(q);
      const ctl = new AbortController(); const to = setTimeout(() => ctl.abort(), 8000);
      const r = await fetch(url, { signal: ctl.signal }); clearTimeout(to);
      const j = r.ok ? await r.json() : [];
      return j.map(x => {
        const la = +x.lat, lo = +x.lon, kind = KIND_AR[x.type] || null, a = x.address || {};
        const where = [a.suburb || a.neighbourhood || a.village, a.city || a.town || a.county, a.state].filter(Boolean).slice(0, 3).join('، ');
        return { name: (x.name || (x.display_name || '').split(',')[0] || q), sub: where || (x.display_name || '').split(',').slice(1, 3).join('،').trim(),
                 lat: la, lon: lo, icon: kind ? kind[1] : '📍', label: kind ? kind[0] : 'مكان', type: 'net', place: x.class === 'place' ? x.type : '',
                 d: here ? haversine(here.lat, here.lon, la, lo) : 0 };
      });
    } catch (e) { return []; }
  },

  /* ---- Google results, after ours (Places API New: autocomplete while typing, the
   *  coordinates fetched only for the result you pick; 10,000 free of each a month) ---- */
  gkey() { return (S.settings.gkey || '').trim() || (DEFAULT_GKEY ? atob(DEFAULT_GKEY).split('').reverse().join('') : ''); },
  gres: [], gq: '',
  async fetchGoogle(q) {
    q = (q || '').trim();
    const key = this.gkey();
    if (!key && q.length >= 2 && S.settings.googleSearch === true) {          // tell why Google is missing
      this.gres = [{ type: 'gnokey', name: X('نتائج Google Maps تحتاج مفتاحاً', 'Google Maps results need a key'), sub: X('اضغط هنا لإضافته في الإعدادات', 'Tap to add it in settings'), icon: '🔑', label: 'Google', lat: 0, lon: 0 }];
      this.gq = q; this.render(); return;
    }
    if (!key || q.length < 2 || navigator.onLine === false || parsePair(q) || S.settings.googleSearch !== true) { this.gres = []; this.gq = q; return; }
    if (q === this.gq) return;
    const seq = (this._gseq = (this._gseq || 0) + 1);
    if (!this.gTok) this.gTok = (crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).slice(2) + Date.now().toString(36));
    const c = MapView.map ? MapView.map.getCenter() : null;
    const here = S.pos || (c ? { lat: c.lat, lon: c.lng } : null);
    const body = { input: q, languageCode: LG.ui === 'en' ? 'en' : 'ar', sessionToken: this.gTok, includeQueryPredictions: true };
    if (here) {
      body.locationBias = { circle: { center: { latitude: here.lat, longitude: here.lon }, radius: 50000 } };
      body.origin = { latitude: here.lat, longitude: here.lon };
    }
    try {
      const r = await fetch('https://places.googleapis.com/v1/places:autocomplete', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': key }, body: JSON.stringify(body)
      });
      const j = await r.json();
      if (seq !== this._gseq) return;
      if (!r.ok) { this.gres = [{ type: 'gerr', name: X('تعذّر بحث Google', 'Google search failed'), sub: (j.error && j.error.message || ('HTTP ' + r.status)).slice(0, 120), icon: '⚠️', label: 'Google', lat: 0, lon: 0 }]; this.gq = q; this.render(); return; }
      // like Google Maps: «search for …» suggestions (🔍 → all branches / matches) and single places (📍)
      this.gres = (j.suggestions || []).map(x => {
        if (x.queryPrediction) {
          const t = (x.queryPrediction.text && x.queryPrediction.text.text) || '';
          return { type: 'gq', q: t, name: t, sub: X('ابحث في Google Maps', 'Search Google Maps'), icon: '🔍', label: 'Google', d: 0, lat: null, lon: null };
        }
        const p = x.placePrediction; if (!p) return null; const f = p.structuredFormat || {};
        return { type: 'g', placeId: p.placeId, name: (f.mainText && f.mainText.text) || (p.text && p.text.text) || '', sub: (f.secondaryText && f.secondaryText.text) || '',
                 icon: '📍', label: 'Google', d: p.distanceMeters || 0, lat: null, lon: null };
      }).filter(Boolean).slice(0, 10);
      this.gq = q;
      this.render();
    } catch (e) { if (seq === this._gseq) { this.gres = []; this.gq = q; } }
  },
  /** A «search for …» suggestion: every matching place (Text Search), nearest first. */
  async googleText(q) {
    const key = this.gkey();
    const c = MapView.map ? MapView.map.getCenter() : null;
    const here = S.pos || (c ? { lat: c.lat, lon: c.lng } : null);
    const body = { textQuery: q, languageCode: LG.ui === 'en' ? 'en' : 'ar', pageSize: 20 };
    if (here) body.locationBias = { circle: { center: { latitude: here.lat, longitude: here.lon }, radius: 50000 } };
    this.gres = [{ type: 'gerr', name: X('جارٍ البحث في Google Maps…', 'Searching Google Maps…'), sub: q, icon: '⏳', label: 'Google', lat: 0, lon: 0 }];
    this.render();
    try {
      const r = await fetch('https://places.googleapis.com/v1/places:searchText', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': key, 'X-Goog-FieldMask': 'places.id,places.displayName,places.formattedAddress,places.location' }, body: JSON.stringify(body)
      });
      const j = await r.json();
      if (!r.ok) { this.gres = [{ type: 'gerr', name: X('تعذّر بحث Google', 'Google search failed'), sub: (j.error && j.error.message || ('HTTP ' + r.status)).slice(0, 120), icon: '⚠️', label: 'Google', lat: 0, lon: 0 }]; this.render(); return; }
      this.gres = (j.places || []).filter(p => p.location).map(p => ({
        type: 'net', name: (p.displayName && p.displayName.text) || q, sub: p.formattedAddress || '', icon: '📍', label: 'Google',
        lat: p.location.latitude, lon: p.location.longitude, d: here ? haversine(here.lat, here.lon, p.location.latitude, p.location.longitude) : 0
      })).sort((a, b) => a.d - b.d);
      if (!this.gres.length) this.gres = [{ type: 'gerr', name: X('لا نتائج في Google Maps', 'No Google Maps results'), sub: q, icon: '🔍', label: 'Google', lat: 0, lon: 0 }];
      this.gq = $('#srch-q').value.trim(); this.render();
    } catch (e) { this.gres = []; this.render(); }
  },
  async googlePlace(r) {
    const key = this.gkey();
    try {
      const u = 'https://places.googleapis.com/v1/places/' + encodeURIComponent(r.placeId) + '?languageCode=' + (LG.ui === 'en' ? 'en' : 'ar') + (this.gTok ? '&sessionToken=' + encodeURIComponent(this.gTok) : '');
      const res = await fetch(u, { headers: { 'X-Goog-Api-Key': key, 'X-Goog-FieldMask': 'id,displayName,formattedAddress,location' } });
      this.gTok = null;                                     // the session ends with the place you picked
      const j = await res.json();
      if (!res.ok || !j.location) { UI.toast('⚠️ تعذّر جلب موقع المكان من Google' + (j.error ? ': ' + j.error.message : ''), 4000); return null; }
      return Object.assign({}, r, { lat: j.location.latitude, lon: j.location.longitude, name: (j.displayName && j.displayName.text) || r.name, sub: j.formattedAddress || r.sub, type: 'net' });
    } catch (e) { UI.toast('⚠️ تعذّر الاتصال بـ Google'); return null; }
  },

  /* ---- Google-style ranking: how well the name matches, then how close it is,
   *  with cities/towns lifted and the online service's own order respected. ---- */
  score(r, qn) {
    if (r.type === 'coord') return -1e9;
    if (r.type === 'nokey' || r.type === 'msg' || r.type === 'sendlink') return -1e8;
    const n = normAr(r.name || '');
    let rel = n === qn ? 0 : n.startsWith(qn) ? 1 : (' ' + n).includes(' ' + qn) ? 2 : qn.split(' ').every(t => n.includes(t)) ? 3 : 5;
    if (rel >= 3) { const l = this.like(qn, n); if (l >= 0.85) rel = Math.min(rel, 2.5); else if (l >= 0.7) rel = Math.min(rel, 3.5); }   // spelling slips
    if (rel >= 3 && this.lastCore && n.includes(this.lastCore)) rel = Math.min(rel, 2.8);                                               // the name without «ال/لل» or the kind word
    if (r.catHit) rel -= 0.8;                       // the right kind of place (e.g. a car showroom for «… للسيارات»)
    if (r.hits > 1) rel -= 0.3 * Math.min(2, r.hits - 1);   // several channels agree
    if (r.type === 'wp' || r.type === 'trk') rel -= 1.5;                        // your own places first
    const km = (r.d || 0) / 1000;
    const big = { city: 3, town: 2, village: 1 }[r.place || (r.label === 'مدينة' ? 'city' : r.label === 'بلدة' ? 'town' : '')] || 0;
    return rel * 3 + Math.log10(1 + km) * 1.6 - big * 1.2 + (r.rank != null ? r.rank * 0.15 : 0);
  },
  hist() { try { return JSON.parse(localStorage.getItem('srchHist') || '[]'); } catch (e) { return []; } },
  remember(r) {
    if (!r || r.type === 'coord' || r.lat == null) return;
    const h = this.hist().filter(x => !(Math.abs(x.lat - r.lat) < 1e-4 && Math.abs(x.lon - r.lon) < 1e-4));
    h.unshift({ name: r.name, sub: r.sub || '', lat: r.lat, lon: r.lon, icon: r.icon || '📍', label: r.label || '' });
    try { localStorage.setItem('srchHist', JSON.stringify(h.slice(0, 15))); } catch (e) {}
  },
  /** Empty box: kind-of-place chips (like Google) + your recent searches. */
  renderHome(box) {
    const chips = [['🍽️', 'مطعم'], ['⛽', 'محطة وقود'], ['☕', 'مقهى'], ['🏥', 'مستشفى'], ['💊', 'صيدلية'], ['🛒', 'سوبرماركت'], ['🕌', 'مسجد'], ['🏨', 'فندق'], ['🏦', 'صراف'], ['🔧', 'ورشة']];
    const here = S.pos || (MapView.map ? (c => ({ lat: c.lat, lon: c.lng }))(MapView.map.getCenter()) : null);
    this.results = this.hist().map(x => Object.assign({}, x, { type: 'hist', d: here ? haversine(here.lat, here.lon, x.lat, x.lon) : 0 }));
    box.innerHTML = Fav.rowHtml() + `<div class="srch-chips">${chips.map(c => `<button type="button" class="chip" data-act="srch-chip" data-q="${c[1]}">${c[0]} ${c[1]}</button>`).join('')}</div>` +
      (this.results.length ? `<p class="srch-h">الأحدث</p><div class="srch-recent">` + this.results.map((r, k) => this.itemHtml(r, k, '🕘')).join('') + '</div>' : '');
  },
  itemHtml(r, k, ico) {
    const qn = normAr($('#srch-q').value || '');
    let nm = escapeHtml(r.name);
    if (qn && r.type !== 'hist') {                       // bold the part you typed, like Google
      const i = normAr(r.name).indexOf(qn);
      if (i >= 0 && normAr(r.name).length === r.name.length) nm = escapeHtml(r.name.slice(0, i)) + '<mark>' + escapeHtml(r.name.slice(i, i + qn.length)) + '</mark>' + escapeHtml(r.name.slice(i + qn.length));
    }
    const dir = r.d && S.pos && r.lat != null ? ' ' + cardinal(bearing(S.pos.lat, S.pos.lon, r.lat, r.lon)) : '';
    return `
      <button class="srch-item" data-act="srch-pick" data-k="${k}">
        <span class="srch-ico">${ico || r.icon}</span>
        <span class="srch-txt"><b>${nm}</b>${r.en ? ` <small class="ltr">${escapeHtml(r.en)}</small>` : ''}<br>
        <small><span>${escapeHtml(r.label || '')}</span>${r.sub ? ' · ' + escapeHtml(r.sub) : ''}</small></span>
        ${r.d ? `<span class="srch-d"><b class="ltr">${fmtDist(r.d)}</b><small>${dir}</small></span>` : ''}
      </button>`;
  },

  async open(noKeyboard) {
    UI.openSheet('sheet-search');
    const inp = $('#srch-q');
    if (!noKeyboard) setTimeout(() => inp.focus(), 60);           // a chip just shows results: no keyboard
    else try { inp.blur(); document.activeElement && document.activeElement.blur && document.activeElement.blur(); } catch (e) {}
    if (!this.idx) {
      $('#srch-hint').textContent = 'جارٍ تجهيز فهرس البحث…';
      const j = await this.load();
      $('#srch-hint').textContent = j
        ? `ابحث في ${j.d.length.toLocaleString('en')} اسم: مدن، قرى، أحياء، طرق، أودية، جبال، محطات، مساجد… أو الصق إحداثيات أو رابط خرائط جوجل. ومع الإنترنت يبحث أيضاً في أي مكان بالعالم.`
        : 'البحث في الأماكن يعمل دون إنترنت بعد تنزيل «الخريطة الرسومية». الآن: مواقعك المحفوظة والإحداثيات فقط.';
    }
    this.render();
  },

  render() {
    const q = $('#srch-q').value;
    const box = $('#srch-res');
    if (!q.trim()) { this.renderHome(box); return; }
    this.results = this.query(q);
    if (this.onlineQ.replace(/\s/g, '').toUpperCase() === q.trim().replace(/\s/g, '').toUpperCase()) {
      const have = this.results;
      this.results = have.concat(this.online.filter(o => !have.some(h => Math.abs(h.lat - o.lat) < 0.002 && Math.abs(h.lon - o.lon) < 0.002)));
    }
    const qn = normAr(q);
    // a kind of place («وقود»، «مطاعم»، «قهوة»… from the chips or typed): nearest first, from your position
    const STOPW = ['قريب', 'قريبه', 'اقرب', 'حولي', 'بالقرب', 'مني', 'القريب', 'القريبه', 'هنا', 'near', 'me', 'nearby', 'around'];
    const kindRx = this.CATS_ONLINE.find(x => x[0].test(q));
    const restW = kindRx ? normAr(q.replace(new RegExp(kindRx[0].source, 'gi'), ' ')).split(/\s+/).filter(w => w && !STOPW.includes(w) && w.length > 1).join('') : 'x';
    const lmWord = /^(بير|بئر|ابار|آبار|عين|غدير|غدران|خبرا|وادي|شعيب|شعاب|تلعه|تلعة|جبل|جبال|تل|نفود|عرق|رمال|روضه|روضة|رياض|فيضه|فيضة|قاع|غار|دحل|ثنيه|ثنية|نقب|حره|حرة|سبخه|سبخة|واحه|واحة)( (قريب|قريبه|اقرب|حولي|مني))*$/.test(normAr(q));
    const catQ = lmWord || (kindRx && restW.length <= 2) || (this.online.length && this.online[0].type === 'net' && this.online[0].rank == null);
    this.results = this.results.map(r => [r, catQ ? (r.type === 'coord' ? -1e9 : (r.d || 0)) : this.score(r, qn)]).sort((a, b) => a[1] - b[1]).map(x => x[0]).slice(0, 40);
    this.routeRank(this.results);
    const busy = this.onlineBusy ? `<p class="empty">${X('جارٍ البحث عبر الإنترنت…', 'Searching online…')}</p>` : '';
    // our results first, then a line, then Google's (places already in ours are left out)
    const g = this.gq === q.trim() ? this.gres.filter(o => o.type !== 'g' && o.type !== 'net' || !this.results.some(h => normAr(h.name || '') === normAr(o.name || '') && (!h.d || !o.d || Math.abs(h.d - o.d) < 1500))) : [];
    this.routeRank(g);
    // few results: suggest close spellings and the kind of place, like «هل تقصد…؟»
    if (!this.onlineBusy && this.results.filter(r => r.type !== 'coord').length < 3 && q.trim().length >= 3) {
      const sug = this.didYouMean(q).map(nm => ({ type: 'sugg', q: nm, name: nm, sub: X('هل تقصد؟', 'Did you mean?'), icon: '🔍', label: '', d: 0, lat: 0, lon: 0 }));
      if (kindRx && restW.length > 2) sug.push({ type: 'sugg', q: kindRx[3], name: X('كل ', 'All ') + kindRx[3] + X(' القريبة', ' nearby'), sub: X('بحث بالنوع', 'Search by kind'), icon: kindRx[2], label: '', d: 0, lat: 0, lon: 0 });
      this.results = this.results.concat(sug);
    }
    const n0 = this.results.length;
    this.results = this.results.concat(g);
    if (!this.results.length) { box.innerHTML = busy || `<p class="empty">${X('لا توجد نتائج', 'No results')}${navigator.onLine === false ? X(' — لا يوجد إنترنت للبحث الموسّع', ' — offline, no wider search') : ''}</p>`; return; }
    if (this._autoPick) setTimeout(() => this.autoPick(), 0);
    box.innerHTML = this.results.slice(0, n0).map((r, k) => this.itemHtml(r, k)).join('') + busy +
      (g.length ? `<div class="srch-gsep"><span>${X('نتائج Google', 'Google results')}</span></div>` + g.map((r, i) => this.itemHtml(r, n0 + i)).join('') + `<p class="srch-gby">Powered by Google</p>` : '');
  },

  /** After «📋 لصق»: a link/coordinates that resolved → open it at once (no extra tap). */
  autoPick() {
    if (!this._autoPick || Date.now() - this._autoPick > 20000) return;
    const k = (this.results || []).findIndex(r => r.type === 'coord');
    if (k < 0) return;
    this._autoPick = 0; this.pick(k);
  },

  /** One result row for a pasted link: a place, a route between two points, or a route
   *  through several points (the row then opens «حساب المسار» with every stop in order). */
  linkItem(p, name, label) {
    const ll = `${p.lat.toFixed(5)}, ${p.lon.toFixed(5)}`, n = (p.stops || []).length;
    const it = { name: name || ll, sub: name ? ll : '', lat: p.lat, lon: p.lon, icon: '🎯', label, type: 'coord' };
    if (n) Object.assign(it, { icon: '🛣️', label: 'رابط مسار بعدة محطات', stops: p.stops, lost: p.lost,
      sub: (n === 1 ? 'محطة واحدة' : n === 2 ? 'محطتان' : n + ' محطات') + ': ' + p.stops.map(x => x.name).join(' ← ') + ' ← 🏁 ' + (name || ll) });
    else if (p.from || p.stops) Object.assign(it, { icon: '🛣️', label: 'رابط مسار — الوجهة', sub: 'من ' + (p.from && p.from.name || 'نقطة البداية') + ' ← ' + ll });
    return it;
  },

  async pick(k) {
    let r = this.results && this.results[k];
    if (!r) return;
    if (r.stops && r.stops.length) { this.remember(r); UI.closeSheet(); PlanUI.openRoute(r); return; }
    if (r.type === 'msg' || r.type === 'gerr') return;
    if (r.type === 'sugg') { const i = $('#srch-q'); i.value = r.q; this.render(); this.fetchOnline(r.q); return; }
    if (r.type === 'gnokey') { UI.closeSheet(); UI.openSheet('sheet-menu'); setTimeout(() => { const k = $('#set-gkey'); if (k) { k.scrollIntoView({ block: 'center' }); k.focus(); } }, 300); return; }
    if (r.type === 'gq') { this.googleText(r.q); return; }
    if (r.type === 'g') { r = await this.googlePlace(r); if (!r) return; }
    if (r.type === 'sendlink') { Share.sendLink(r.url); return; }
    if (r.type === 'nokey') { if (!S.settings.natKey) { UI.openSheet('sheet-menu'); setTimeout(() => $('#set-natkey') && $('#set-natkey').focus(), 300); } return; }
    if (this.stopUntil && Date.now() < this.stopUntil && r.lat != null && r.lon != null && S.target && S.target.dest) {   // «➕ محطة» from the guidance card
      this.stopUntil = 0; UI.closeSheet(); Guide.addStopNow({ lat: r.lat, lon: r.lon, name: r.name || r.label || 'محطة' }); return;
    }
    this.remember(r);
    setFollow(false);
    if (S.view === 'map' && MapView.map) MapView.map.setView([r.lat, r.lon], Math.max(MapView.map.getZoom(), r.type === 'idx' && r.label === 'مدينة' ? 11 : 14));
    else { Radar.center = { lat: r.lat, lon: r.lon }; Radar.draw(); }
    if (r.type === 'wp') Place.openWp(r.w);
    else if (r.type === 'trk') {
      if (S.view === 'map' && MapView.map) MapView.fitPoints(r.t.segments.flat().map(p => [p[0], p[1]]));
      Place.openNamed({ ...r, label: 'نهاية ' + r.label });
    }
    else Place.openNamed(r);
  }
};

/* =====================================================================
 * §15 WAKE LOCK — «إبقاء الشاشة نشطة»
 * ---------------------------------------------------------------------
 * On iPhone, locking the screen suspends the page and stops GPS updates.
 * The Screen Wake Lock API (Safari 16.4+; reliable in Home-Screen apps
 * from iOS 18.4) prevents auto-lock. The lock is released automatically
 * whenever the app is hidden, so we re-acquire it on visibilitychange.
 * ===================================================================== */
const WakeLock = {
  sentinel: null,

  supported() { return 'wakeLock' in navigator; },

  async set(on) {
    S.settings.wakeLock = on;
    saveSettings();
    if (on) await this.acquire();
    else if (this.sentinel) { try { await this.sentinel.release(); } catch (e) {} this.sentinel = null; }
    this.refreshUI();
  },

  async acquire() {
    if (!this.supported()) { this.refreshUI(); return false; }
    if (this.sentinel || document.visibilityState !== 'visible') return !!this.sentinel;
    try {
      this.sentinel = await navigator.wakeLock.request('screen');
      this.sentinel.addEventListener('release', () => { this.sentinel = null; this.refreshUI(); });
    } catch (e) {
      this.sentinel = null;
    }
    this.refreshUI();
    return !!this.sentinel;
  },

  refreshUI() {
    $('#set-wakelock').checked = !!S.settings.wakeLock;
    $('#wl-state').textContent = !this.supported() ? X('(غير مدعوم — حدّث النظام)', '(not supported — update iOS)') :
      (this.sentinel ? X('(مفعّل ✓)', '(on ✓)') : (S.settings.wakeLock ? X('(بانتظار التفعيل)', '(waiting)') : ''));
  }
};

/* =====================================================================
 * §16 LISTS — waypoints / tracks / regions in the bottom sheet
 * ===================================================================== */
const Lists = {
  tab: 'wps',

  setTab(tab) {
    this.tab = tab;
    $$('#sheet-lists .tab').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
    ['wps', 'trks', 'regions'].forEach(k => { $('#tab-' + k).hidden = k !== tab; });
    this.render();
  },

  /** Distance & bearing from the user, if we have a fix. */
  rel(lat, lon) {
    if (!S.pos) return '';
    const d = haversine(S.pos.lat, S.pos.lon, lat, lon);
    const b = bearing(S.pos.lat, S.pos.lon, lat, lon);
    return ` · <span class="ltr">${fmtDist(d)}</span> ${cardinal(b)}`;
  },

  render() {
    // Waypoints grouped by region; inside a region: nearest first (or by name without a fix).
    const groups = new Map();
    for (const w of S.waypoints) {
      const r = w.region || REGION_MINE;
      if (!groups.has(r)) groups.set(r, []);
      groups.get(r).push(w);
    }
    const near = (a, b) => haversine(S.pos.lat, S.pos.lon, a.lat, a.lon) - haversine(S.pos.lat, S.pos.lon, b.lat, b.lon);
    const regions = [...groups.keys()].sort((a, b) => regionRank(a) - regionRank(b) || a.localeCompare(b, 'ar'));
    const item = w => {
      const c = CATS[w.cat] || CATS.other;
      return `<div class="item">
        <div class="item-top"><span class="item-ico">${c.icon}</span><span class="item-title">${escapeHtml(w.name)}</span>${verifyBadge(w)}${w.photo ? `<img class="item-thumb" src="${w.photo}" data-act="photo-zoom" alt="">` : ''}</div>
        <div class="item-meta">${c.label}${this.rel(w.lat, w.lon)}<br><span class="ltr">${w.lat.toFixed(6)}, ${w.lon.toFixed(6)}</span>${w.note ? `<br><span class="wp-note">${escapeHtml(w.note)}</span>` : ''}</div>
        <div class="item-actions">
          <button class="btn btn-sm btn-go" data-act="wp-route" data-id="${w.id}">🚗 طريق</button>
          <button class="btn btn-sm btn-primary" data-act="wp-guide" data-id="${w.id}">🧭 مباشر</button>
          <button class="btn btn-sm" data-act="wp-show" data-id="${w.id}">عرض</button>
          ${w.verified !== undefined ? `<button class="btn btn-sm" data-act="wp-verify" data-id="${w.id}">${w.verified ? 'تعيين: غير موثّق' : 'تعيين: موثّق ✓'}</button>` : ''}
          <button class="btn btn-sm btn-danger" data-act="wp-del" data-id="${w.id}">حذف</button>
        </div></div>`;
    };
    $('#tab-wps').innerHTML = S.waypoints.length ? regions.map(r => {
      const list = groups.get(r).sort(S.pos ? near : (a, b) => a.name.localeCompare(b.name, 'ar'));
      const unv = list.filter(w => w.verified === false).length;
      return `<div class="grp-h"><span>${escapeHtml(r)}</span><small>${list.length} نقطة${unv ? ` · ${unv} غير موثّقة` : ''}</small></div>` + list.map(item).join('');
    }).join('') : '<p class="empty">لا توجد نقاط محفوظة بعد.<br>اضغط «حفظ نقطة» لحفظ موقعك الحالي.</p><div class="btn-row"><button class="btn btn-primary" data-act="load-sites">⛺ تحميل مواقع الكشتات</button></div>';

    // Tracks (newest first).
    const trks = [...S.tracks].sort((a, b) => b.created - a.created);
    $('#tab-trks').innerHTML = trks.length ? trks.map(t => {
      const pts = t.segments.reduce((n, s) => n + s.length, 0);
      const st = t.segments[0][0];
      return `<div class="item">
        <div class="item-top"><i class="trk-dot" style="background:${trkColor(t)}"></i><span class="item-ico">${t.imported ? '📥' : '〰'}</span>
          <span class="item-title">${escapeHtml(t.name)}</span>${t.imported ? '<span class="tag">مستورد</span>' : ''}</div>
        <div class="item-meta"><span class="ltr">${fmtDist(t.distance)}</span> · <span class="ltr">${fmtDuration(t.durationMs)}</span> · ${pts} نقطة · ${fmtDate(t.created)}
          <br>البداية${this.rel(st[0], st[1]) || ': —'}</div>
        <div class="item-actions">
          <button class="btn btn-sm" data-act="trk-edit" data-id="${t.id}">✏️ تحرير الاسم واللون</button>
          <button class="btn btn-sm btn-primary" data-act="trk-back" data-id="${t.id}">↩ عودة على الأثر</button>
          <button class="btn btn-sm" data-act="trk-follow" data-id="${t.id}">اتبع المسار</button>
          <button class="btn btn-sm" data-act="trk-start" data-id="${t.id}">إلى البداية</button>
          <button class="btn btn-sm" data-act="trk-place" data-id="${t.id}">📍 حفظ نهايته كموقع</button>
          <button class="btn btn-sm" data-act="trk-fit" data-id="${t.id}">عرض</button>
          <button class="btn btn-sm" data-act="trk-toggle" data-id="${t.id}">${t.visible ? 'إخفاء' : 'إظهار'}</button>
          <button class="btn btn-sm" data-act="trk-export" data-id="${t.id}">GPX ⬇</button>
          <button class="btn btn-sm btn-danger" data-act="trk-del" data-id="${t.id}">حذف</button>
        </div></div>`;
    }).join('') : '<p class="empty">لا توجد مسارات محفوظة.<br>سجّل مساراً أو استورد ملف GPX.</p>';

    // Offline regions.
    $('#tab-regions').innerHTML = S.regions.length ? S.regions.map(r => `<div class="item">
        <div class="item-top"><span class="item-ico">🗺️</span><span class="item-title">${LAYERS[r.layer] ? LAYERS[r.layer].name : r.layer} · تكبير ${r.zmin}–${r.zmax}</span></div>
        <div class="item-meta">${r.tiles} مربع · ${fmtDate(r.created)}</div>
        <div class="item-actions">
          <button class="btn btn-sm" data-act="region-show" data-id="${r.id}">عرض</button>
          <button class="btn btn-sm btn-danger" data-act="region-del" data-id="${r.id}">إزالة الإطار</button>
        </div></div>`).join('')
      : '<p class="empty">لم يتم حفظ أي منطقة.<br>من الإعدادات: «حفظ المنطقة للعمل بدون إنترنت».</p>';
  }
};

/* =====================================================================
 * §17 TELEMETRY BAR
 * ===================================================================== */
const Telemetry = {
  render() {
    const p = S.pos;
    if (p) {
      $('#t-dec').textContent = `${p.lat.toFixed(6)}, ${p.lon.toFixed(6)}`;
      $('#t-dms').textContent = `${toDMS(p.lat, true)}  ${toDMS(p.lon, false)}`;
      $('#t-alt').textContent = p.alt != null ? Math.round(p.alt) : '--';
      try { Fabs.speed(p.speed); } catch (e) {}
      $('#t-spd').textContent = p.speed != null ? (p.speed * 3.6).toFixed(p.speed * 3.6 < 10 ? 1 : 0) : '--';
      $('#t-acc').textContent = Math.round(p.acc);
      $('#t-acc').style.color = p.acc <= 15 ? 'var(--green)' : p.acc <= 50 ? 'var(--amber)' : 'var(--red)';
    }
    if (S.heading != null) {
      $('#t-hdg').textContent = String(Math.round(S.heading) % 360).padStart(3, '0');
      $('#t-card').textContent = cardinal(S.heading);
      $('#t-hsrc').textContent = S.headingSrc;
    }
  }
};

/* =====================================================================
 * VIEW / FOLLOW / SETTINGS HELPERS
 * ===================================================================== */

/** Switch between the Leaflet map and the radar, keeping zoom & centre. */
function setView(mode, auto = false) {
  if (mode === 'map' && !MapView.map) {
    UI.toast('مكتبة الخرائط غير محمّلة بعد — افتح التطبيق مرة واحدة مع إنترنت');
    mode = 'radar';
  }
  const prev = S.view;
  S.view = mode;
  try { FabFit.go && FabFit.go(); } catch (e) {}
  S.autoSwitched = auto && mode === 'radar';
  document.body.classList.toggle('view-radar', mode === 'radar');
  document.body.classList.toggle('view-map', mode === 'map');
  $('#mode-badge').hidden = mode !== 'radar';
  $('#mode-badge').textContent = MODE_BADGE_TEXT;
  updateLayerCards();

  if (MapView.map && prev !== mode) {
    // Convert Leaflet zoom ↔ metres-per-pixel (Web Mercator ground resolution).
    if (mode === 'radar') {
      const c = MapView.map.getCenter();
      Radar.mpp = 156543.03392 * Math.cos(toRad(c.lat)) / 2 ** MapView.map.getZoom();
      if (!S.follow) Radar.center = { lat: c.lat, lon: c.lng };
    } else {
      const c = Radar.getCenter();
      const z = Math.log2(156543.03392 * Math.cos(toRad(c.lat)) / Radar.mpp);
      MapView.map.invalidateSize();
      MapView.map.setView([c.lat, c.lon], Math.max(3, Math.min(19, Math.round(z))), { animate: false });
      MapView.tileOk = 0; MapView.tileErr = 0;
    }
  }
  if (mode === 'radar') Radar.resize();
  try { Fuel.draw(); } catch (e) {}
  try { View3D.apply(); } catch (e) {}
}

/** Highlight the active map type in the layers sheet. */
function syncStackUI() {
  const shown = (typeof MapView !== 'undefined' && MapView.vec) ? 'vec' : (S.settings.layer === 'vec' ? 'sat' : S.settings.layer);   // what is really on screen
  const vec = shown === 'vec', st = vec ? [] : [shown, ...(S.settings.stackOver || [])];
  $$('#layer-grid [data-layer]').forEach(b => b.classList.toggle('sel', b.dataset.layer === 'vec' ? vec : st.includes(b.dataset.layer)));
  $$('#layer-grid [data-k]').forEach(b => b.classList.toggle('sel', Overlays.on(b.dataset.k)));
  // settings panel: one chip per layer that has its own settings; the last one touched is open
  const cands = [...st.slice(1), ...(Overlays.on('contour') ? ['contour'] : [])];
  const names = { topo: 'التضاريس', osm: 'الشوارع', contour: 'الكنتور' };
  let k = UI.opTarget; if (!cands.includes(k)) k = cands[cands.length - 1] || null; UI.opTarget = k;
  $('#lay-opts').hidden = !cands.length;
  $('#lo-chips').innerHTML = cands.map(c => `<button type="button" data-act="lo-pick" data-k="${c}" class="${c === k ? 'on' : ''}">${names[c]}</button>`).join('');
  if (!k) return;
  $('#stack-op-lbl').textContent = 'شفافية ' + names[k];
  $('#stack-op').value = k === 'contour' ? (+((S.settings.ovOpacity || {}).contour) || Overlays.DEF.contour.op) : ((S.settings.stackOps || {})[k] || 0.55);
  const cs = Object.assign({ color: '#ffb703', w: 1, iv: 0, labels: true }, S.settings.contourCfg || {});
  $('#lo-contour').hidden = k !== 'contour';
  $$('#lo-colors button').forEach(b => b.classList.toggle('on', b.dataset.c === cs.color));
  $$('#lo-w button').forEach(b => b.classList.toggle('on', +b.dataset.v === +cs.w));
  $('#lo-iv').value = String(cs.iv || 0); $('#lo-labels').checked = cs.labels !== false;
}
const Contour = {
  set(p) {
    S.settings.contourCfg = Object.assign({}, S.settings.contourCfg, p); saveSettings(); syncStackUI();
    const l = Overlays.layers && Overlays.layers.contour; if (l && l.redraw) l.redraw();
  }
};
function updateLayerCards() {
  try { syncStackUI(); } catch (e) {}
  try { const k = (typeof MapView !== 'undefined' && MapView.vec) ? 'vec' : (S.settings.layer === 'vec' ? 'sat' : S.settings.layer); document.documentElement.classList.toggle('map-vec', k === 'vec'); document.documentElement.classList.toggle('map-street', k === 'osm' || k === 'topo'); } catch (e) {}
}

/** Bottom bar: which tab looks active. */
/* Position marker styles («شكل مؤشر موقعي»): dot (classic), arrow (like Google), car (default:
 * headlights shining ahead, red tail lights), motorbike, walking. */
const ME_STYLES = { car: 'سيدان', suv: 'جيب', pickup: 'بيك أب', arrow: 'سهم', dot: 'نقطة', bike: 'دباب', walk: 'مشي' };
function setMeStyle(st) {
  if (!ME_STYLES[st]) return;
  S.settings.meStyle = st; S.settings.meStylePicked = true; saveSettings();
  const ms = document.getElementById('set-mestyle'); if (ms) ms.value = st;
  syncMePick(); MapView.resetMe(); Car3D.rebuild();
  UI.toast('شكل المؤشر: ' + ME_STYLES[st]);
}
function setCarColor(c) {
  if (!CAR_COLORS[c]) return;
  S.settings.carColor = c; saveSettings(); syncMePick(); MapView.resetMe(); Car3D.rebuild();
}
function syncMePick() {
  const cur = ME_STYLES[S.settings.meStyle] ? S.settings.meStyle : 'car';
  document.querySelectorAll('#me-pick button').forEach(b => b.classList.toggle('on', b.dataset.st === cur));
  const cc = CAR_COLORS[S.settings.carColor] ? S.settings.carColor : 'blue';
  document.querySelectorAll('#car-colors button').forEach(b => b.classList.toggle('on', b.dataset.c === cc));
  const cs = document.getElementById('set-carcolor'); if (cs) cs.value = cc;
}
function meMarkerHtml() {
  let st = ME_STYLES[S.settings.meStyle] ? S.settings.meStyle : 'car';
  if (st === 'suv' || st === 'pickup') st = 'car';
  const col = CAR_COLORS[S.settings.carColor] || CAR_COLORS.blue;
  const beam = `<defs><linearGradient id="mehb" x1="0" y1="1" x2="0" y2="0"><stop offset="0" stop-color="#fff6b0" stop-opacity=".95"/><stop offset="1" stop-color="#fff6b0" stop-opacity="0"/></linearGradient>
    <radialGradient id="metl"><stop offset="0" stop-color="#ff3030" stop-opacity=".9"/><stop offset="1" stop-color="#ff3030" stop-opacity="0"/></radialGradient></defs>`;
  const svg = {
    car: `<svg viewBox="0 0 70 70" width="70" height="70">${beam}
      <path d="M27 19 L17 0 L33 0 Z" fill="url(#mehb)"/><path d="M43 19 L37 0 L53 0 Z" fill="url(#mehb)"/>
      <ellipse cx="28" cy="56" rx="6" ry="4" fill="url(#metl)"/><ellipse cx="42" cy="56" rx="6" ry="4" fill="url(#metl)"/>
      <rect x="23.5" y="17" width="23" height="39" rx="8" fill="${col[1]}" stroke="#fff" stroke-width="2.2"/>
      <path d="M26.5 27 Q35 23.5 43.5 27 L42 33 Q35 31 28 33 Z" fill="#d6e8ff"/>
      <path d="M28 46 Q35 47.5 42 46 L43 50.5 Q35 52.5 27 50.5 Z" fill="#d6e8ff"/>
      <rect x="27.5" y="35" width="15" height="9" rx="2" fill="${col[2]}"/>
      <ellipse cx="28.5" cy="19.3" rx="2.6" ry="1.6" fill="#fffbe0"/><ellipse cx="41.5" cy="19.3" rx="2.6" ry="1.6" fill="#fffbe0"/>
      <rect x="25.5" y="53.2" width="5" height="2.2" rx="1" fill="#ff2020"/><rect x="39.5" y="53.2" width="5" height="2.2" rx="1" fill="#ff2020"/></svg>`,
    bike: `<svg viewBox="0 0 70 70" width="70" height="70">${beam}
      <path d="M35 20 L27 2 L43 2 Z" fill="url(#mehb)"/><ellipse cx="35" cy="56" rx="5" ry="4" fill="url(#metl)"/>
      <rect x="32" y="18" width="6" height="11" rx="3" fill="#222"/><rect x="32" y="44" width="6" height="11" rx="3" fill="#222"/>
      <rect x="30" y="26" width="10" height="21" rx="4.5" fill="${col[1]}" stroke="#fff" stroke-width="2"/>
      <path d="M24 28 H46" stroke="#333" stroke-width="2.6" stroke-linecap="round"/>
      <circle cx="35" cy="36" r="5.2" fill="#ffd8a8" stroke="#fff" stroke-width="1.6"/>
      <circle cx="35" cy="20" r="1.8" fill="#fffbe0"/><rect x="33" y="53.5" width="4" height="2" rx="1" fill="#ff2020"/></svg>`,
    arrow: `<svg viewBox="0 0 70 70" width="70" height="70"><path d="M35 13 L52 55 L35 46 L18 55 Z" fill="${col[1]}" stroke="#fff" stroke-width="3.2" stroke-linejoin="round"/></svg>`,
    walk: `<div class="me-walk">🚶</div>`
  }[st];
  if (st === 'dot') return '<div class="me no-heading"><div class="me-cone"></div><div class="me-dot"></div></div>';
  const turn = st === 'walk' ? '' : ' data-turn="1"';
  return `<div class="me me-${st} no-heading"><div class="me-cone"></div><div class="me-ic"${turn}>${svg}</div></div>`;
}

/* =========================================================================
 * Sharing places between your devices (phone ⇄ car) through a free message
 * channel (ntfy.sh): a long secret channel name typed once on each device. The
 * server keeps a message 12 hours; each app keeps what it received for 30 days.
 * Links are in Google Maps format. Internet needed only to send / receive.
 * ========================================================================= */
const Share = {
  HOST: 'https://ntfy.sh/',
  chan() { return (S.settings.shareChan || '').trim(); },
  dev() { let d = ''; try { d = localStorage.getItem('devId'); if (!d) { d = Math.random().toString(36).slice(2, 10); localStorage.setItem('devId', d); } } catch (e) {} return d; },
  devName() { return window.AndroidApp ? 'السيارة / الأندرويد' : /iPhone|iPad/.test(navigator.userAgent) ? 'الآيفون' : /Android/.test(navigator.userAgent) ? 'جوال أندرويد' : 'المتصفح'; },
  gmaps(lat, lon) { return `https://www.google.com/maps/search/?api=1&query=${(+lat).toFixed(6)},${(+lon).toFixed(6)}`; },
  list() { try { return JSON.parse(localStorage.getItem('inbox') || '[]'); } catch (e) { return []; } },
  saveList(l) {
    const cut = Date.now() - 30 * 864e5;
    try { localStorage.setItem('inbox', JSON.stringify(l.filter(x => x.t > cut).slice(0, 100))); } catch (e) {}
  },
  ago(t) {
    const m = Math.round((Date.now() - t) / 60000);
    return m < 1 ? 'الآن' : m < 60 ? `قبل ${m} د` : m < 1440 ? `قبل ${Math.round(m / 60)} س` : `قبل ${Math.round(m / 1440)} يوم`;
  },
  newChannel() {
    const a = new Uint8Array(12); crypto.getRandomValues(a);
    const c = 'dk-' + Array.from(a, b => 'abcdefghijkmnpqrstuvwxyz23456789'[b % 32]).join('');
    if (this.chan() && !confirm('إنشاء قناة جديدة؟ يجب كتابتها في أجهزتك الأخرى أيضاً.')) return;
    S.settings.shareChan = c; saveSettings(); this.syncUI();
    UI.toast('قناة جديدة: ' + c + ' — اكتبها في الجهاز الآخر', 7000);
  },
  copyChannel() {
    const c = this.chan(); if (!c) return;
    if (navigator.clipboard) navigator.clipboard.writeText(c).then(() => UI.toast('تم نسخ اسم القناة'), () => UI.toast(c, 6000)); else UI.toast(c, 6000);
  },
  async send(p) {
    const c = this.chan();
    if (!c) { UI.toast('أنشئ قناة المشاركة أولاً من ⚙️ الإعدادات «مشاركة المواقع بين أجهزتك»', 6000); return; }
    if (navigator.onLine === false) { UI.toast('الإرسال يحتاج إنترنت'); return; }
    const msg = { k: 'dk1', name: p.name, lat: +(+p.lat).toFixed(6), lon: +(+p.lon).toFixed(6), url: this.gmaps(p.lat, p.lon), from: this.devName(), dev: this.dev() };
    try {
      const r = await fetch(this.HOST + encodeURIComponent(c), { method: 'POST', body: JSON.stringify(msg) });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const j = await r.json().catch(() => ({}));
      const l = this.list(); l.unshift(Object.assign({ id: j.id || ('m' + Date.now()), t: Date.now(), mine: true }, msg)); this.saveList(l);
      UI.toast('📤 أُرسل «' + p.name + '» إلى أجهزتك', 3500);
    } catch (e) { UI.toast('تعذّر الإرسال — حاول لاحقاً'); }
  },
  async sendLink(url) {
    const c = this.chan();
    if (!c || navigator.onLine === false) { UI.toast('يلزم إنترنت وقناة مشاركة'); return; }
    const msg = { k: 'dk1', name: 'موقع من رابط جوجل ماب', url, from: this.devName(), dev: this.dev() };
    try {
      const r = await fetch(this.HOST + encodeURIComponent(c), { method: 'POST', body: JSON.stringify(msg) });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      UI.toast('📤 أُرسل الرابط — سيظهر الموقع في السيارة', 4000);
    } catch (e) { UI.toast('تعذّر الإرسال — حاول لاحقاً'); }
  },
  async poll(manual) {
    const c = this.chan(); if (!c || navigator.onLine === false || this._busy) { if (manual && !c) UI.toast('اكتب اسم القناة أولاً'); return; }
    this._busy = true;
    try {
      let since = '12h'; try { since = localStorage.getItem('inboxSince') || '12h'; } catch (e) {}
      const r = await fetch(this.HOST + encodeURIComponent(c) + '/json?poll=1&since=' + encodeURIComponent(since));
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const lines = (await r.text()).split('\n').filter(Boolean);
      const l = this.list(); let added = 0, last = null;
      for (const ln of lines) {
        let ev; try { ev = JSON.parse(ln); } catch (e) { continue; }
        if (ev.event !== 'message') continue;
        last = ev.id;
        let m; try { m = JSON.parse(ev.message); } catch (e) { continue; }
        if (!m || m.k !== 'dk1') continue;
        if (l.some(x => x.id === ev.id)) continue;
        if (m.dev === this.dev()) continue;                          // my own message coming back
        if ((!isFinite(m.lat) || !isFinite(m.lon)) && m.url) {       // a raw link: read it here (a full Google link needs no internet)
          const p = parsePair(m.url) || await this.resolveShort(m.url);
          if (p) { m.lat = p.lat; m.lon = p.lon; if (p.name) m.name = p.name; }
          else { m.lat = null; m.lon = null; m.name = 'رابط لم يُقرأ — اضغط لفتحه'; }
        }
        if (m.lat != null && (!isFinite(m.lat) || !isFinite(m.lon))) continue;
        l.unshift({ id: ev.id, t: (ev.time || 0) * 1000 || Date.now(), name: m.name || 'موقع', lat: m.lat, lon: m.lon, url: m.url, from: m.from || '' });
        added++;
      }
      if (last) try { localStorage.setItem('inboxSince', last); } catch (e) {}
      l.sort((a, b) => b.t - a.t); this.saveList(l);
      if (added) {
        const n = l[0];
        UI.toast(added === 1 ? `📥 وصل موقع من ${n.from || 'جهاز آخر'}: ${n.name} — في «استكشاف» ← مشتركة` : `📥 وصل ${added} مواقع — في «استكشاف» ← مشتركة`, 7000);
        if (typeof Explore !== 'undefined' && UI._openSheet && UI._openSheet.id === 'sheet-explore') Explore.render();
      } else if (manual) UI.toast('لا توجد مواقع جديدة');
    } catch (e) { if (manual) UI.toast('تعذّر الاستقبال — حاول لاحقاً'); }
    this._busy = false;
  },
  start() {
    this.syncUI();
    const tick = () => { if (this.chan() && navigator.onLine !== false && document.visibilityState !== 'hidden') this.poll(false); };
    setTimeout(tick, 4000); setInterval(tick, 60000);
    addEventListener('online', tick);
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') tick(); });
    const inp = $('#set-chan');
    if (inp) inp.addEventListener('change', () => { S.settings.shareChan = inp.value.trim(); saveSettings(); try { localStorage.removeItem('inboxSince'); } catch (e) {} this.syncUI(); tick(); });
    addEventListener('online', () => this.syncUI()); addEventListener('offline', () => this.syncUI());
  },
  /** Buttons that need internet show only when online. */
  syncUI() {
    const on = navigator.onLine !== false, c = this.chan();
    const inp = $('#set-chan'); if (inp && document.activeElement !== inp) inp.value = c;
    document.body.classList.toggle('net-on', on);
    document.body.classList.toggle('share-on', !!c);
  },
  /** maps.app.goo.gl / goo.gl/maps short links → coordinates (needs internet). The page
   *  can't be read straight from the browser, so several free relays are asked at once and
   *  the first that yields coordinates wins (10 s limit). The Android app reads it natively. */
  async resolveShort(url) {
    const find = t => {
      if (!t) return null;
      t = String(t);
      for (let k = 0; k < 2; k++) { try { const d = decodeURIComponent(t); if (d === t) break; t = d; } catch (e) { break; } }   // consent pages wrap the target in continue=
      let p = null;
      try { p = parsePair(t.length > 3000 ? t.slice(0, 3000) : t); } catch (e) {}
      if (p) return p;
      let m = t.match(/!3d(-?\d+\.\d+)!4d(-?\d+\.\d+)/) || t.match(/@(-?\d{1,2}\.\d{3,}),(-?\d{1,3}\.\d{3,})/)
           || t.match(/center=(-?\d+\.\d+)(?:%2C|,)(-?\d+\.\d+)/) || t.match(/[?&;]ll=(-?\d+\.\d+)(?:%2C|,)(-?\d+\.\d+)/)
           || t.match(/\[null,null,(-?\d+\.\d+),(-?\d+\.\d+)\]/);
      if (m) return { lat: +m[1], lon: +m[2] };
      m = t.match(/APP_INITIALIZATION_STATE=\[\[\[(-?[\d.e]+),(-?\d+\.\d+),(-?\d+\.\d+)\]/);      // [scale, lon, lat]
      if (m) return { lat: +m[3], lon: +m[2] };
      return null;
    };
    const nameOf = t => { const m = String(t || '').match(/\/maps\/place\/([^/@?"]+)/); try { return m ? decodeURIComponent(m[1]).replace(/\+/g, ' ') : ''; } catch (e) { return ''; } };
    const withName = (p, ...src) => p ? Object.assign(p, { name: src.map(nameOf).find(Boolean) || '' }) : null;
    if (window.AndroidApp && AndroidApp.httpGet) {                    // the Android app: fetch natively
      try {
        const body = await new Promise(res => {
          const id = 'r' + Date.now(); const map = window.__httpWait || (window.__httpWait = {});
          window.__nativeHttp = window.__nativeHttp || ((i, st, b) => { const f = map[i]; delete map[i]; if (f) f(st, b); });
          map[id] = (st, b) => res(b); setTimeout(() => res(null), 12000); AndroidApp.httpGet(id, url, '');
        });
        const p = withName(find(body), body); if (p) return p;
      } catch (e) {}
    }
    const enc = encodeURIComponent(url);
    const get = async (u, json) => {
      const ctl = new AbortController(); const to = setTimeout(() => ctl.abort(), 10000);
      try {
        const r = await fetch(u, { signal: ctl.signal }); if (!r.ok) throw new Error('HTTP ' + r.status);
        if (json) { const j = await r.json(); const fin = j && j.status && j.status.url; const p = withName(find(fin) || find(j && j.contents), fin, j && j.contents); if (!p) throw new Error('none'); return p; }
        const t = await r.text(); const p = withName(find(r.url !== u ? r.url : '') || find(t), t); if (!p) throw new Error('none'); return p;
      } finally { clearTimeout(to); }
    };
    const tries = [
      get('https://api.allorigins.win/get?url=' + enc, true),
      get('https://api.codetabs.com/v1/proxy/?quest=' + enc, false),
      get('https://corsproxy.io/?url=' + enc, false),
      get('https://api.allorigins.win/raw?url=' + enc, false),
      get('https://r.jina.ai/' + url, false),                          // reader relay: its text carries the final Google Maps address
      get('https://api.cors.lol/?url=' + enc, false)
    ];
    return new Promise(res => {                                       // first success wins; null if all fail
      let left = tries.length;
      tries.forEach(pr => pr.then(p => res(p), () => { if (--left === 0) res(null); }));
      setTimeout(() => res(null), 11000);
    });
  }
};

/* «استكشاف» — nearby places around you (or the map centre without GPS), nearest first:
 * fuel, hospitals, health centres, clinics, pharmacies, shops, cafes and your saved places. */
const Explore = {
  kind: 'all', items: [],
  open() {
    UI.openSheet('sheet-explore'); setTabActive('tab-explore');
    this.render();
  },
  from() {
    if (S.pos) return { lat: S.pos.lat, lon: S.pos.lon, txt: 'من موقعك الحالي' };
    const c = MapView.map ? MapView.map.getCenter() : null;
    return c ? { lat: c.lat, lon: c.lng, txt: 'لا توجد إشارة GPS — من وسط الخريطة' } : null;
  },
  render() {
    const kinds = Object.keys(POI_KINDS).filter(k => Poi.has(k));
    const chip = (k, t) => `<button type="button" class="chip${this.kind === k ? ' on' : ''}" data-act="ex-kind" data-k="${k}">${t}</button>`;
    $('#ex-chips').innerHTML = chip('all', 'الكل') + chip('saved', '⭐ محفوظاتي') + (Share.list().length ? chip('shared', '📥 مشتركة') : '') + kinds.map(k => chip(k, POI_KINDS[k].icon + ' ' + POI_KINDS[k].plural)).join('');
    const f = this.from(); const list = $('#ex-list');
    if (!f) { list.innerHTML = '<p class="muted">بانتظار الخريطة…</p>'; return; }
    $('#ex-from').textContent = f.txt;
    let items = [];
    if (this.kind === 'shared') {
      const L0 = Share.list();
      items = L0.map(x => ({ name: x.name, icon: x.lat == null ? '🔗' : x.mine ? '📤' : '📥', label: (x.mine ? 'أرسلته · ' : 'من ' + (x.from || 'جهاز آخر') + ' · ') + Share.ago(x.t), lat: x.lat, lon: x.lon, d: x.lat == null ? 0 : haversine(f.lat, f.lon, x.lat, x.lon), shared: x }));
      this.items = items;
      list.innerHTML = items.length ? items.map((it, i) => `<button type="button" class="list-item ex-item" data-act="ex-go" data-i="${i}"><span class="ex-ic">${it.icon}</span>
        <span class="ex-tx"><b>${escapeHtml(it.name)}</b><small>${escapeHtml(it.label)}</small></span>${it.lat == null ? '' : `<span class="ex-d"><b class="ltr">${fmtDist(it.d)}</b><small>${cardinal(bearing(f.lat, f.lon, it.lat, it.lon))}</small></span>`}</button>`).join('')
        : '<p class="muted" style="padding:12px">لا توجد مواقع مشتركة بعد.</p>';
      $('#ex-from').textContent = 'الأحدث أولاً — المسافة ' + f.txt.replace(/^من /, 'من ');
      return;
    }
    if (this.kind === 'all' || this.kind === 'saved')
      for (const w of S.waypoints) { const c = CATS[w.cat] || CATS.other; items.push({ name: w.name, icon: c.icon, label: c.label, lat: w.lat, lon: w.lon, w, d: haversine(f.lat, f.lon, w.lat, w.lon) }); }
    if (this.kind !== 'saved') {
      const ks = this.kind === 'all' ? kinds.filter(k => Poi.on(k)) : [this.kind];
      for (const r of [5000, 20000, 60000, 200000]) {             // widen until there's enough to show
        const hits = Poi.near(f.lat, f.lon, r, ks);
        if (hits.length >= 25 || r === 200000) { items.push(...hits.slice(0, 80).map(h => ({ name: Poi.title(h.k, h.p), icon: POI_KINDS[h.k].icon, label: Poi.sub(h.k, h.p), lat: h.p[0], lon: h.p[1], d: h.d, k: h.k, p: h.p }))); break; }
      }
    }
    items.sort((a, b) => a.d - b.d); items = items.slice(0, 60); this.items = items;
    if (!items.length) { list.innerHTML = `<p class="muted" style="padding:12px">${this.kind === 'saved' ? 'لا توجد مواقع محفوظة بعد.' : 'لا توجد أماكن قريبة من هذا النوع.'}</p>`; return; }
    list.innerHTML = items.map((it, i) => {
      const b = bearing(f.lat, f.lon, it.lat, it.lon);
      return `<button type="button" class="list-item ex-item" data-act="ex-go" data-i="${i}">
        <span class="ex-ic">${it.icon}</span>
        <span class="ex-tx"><b>${escapeHtml(it.name)}</b><small>${escapeHtml(it.label)}</small></span>
        <span class="ex-d"><b class="ltr">${fmtDist(it.d)}</b><small>${cardinal(b)}</small></span></button>`;
    }).join('');
  },
  pick(i) {
    const it = this.items[i]; if (!it) return;
    if (it.shared && it.lat == null) { if (it.shared.url) window.open(it.shared.url, '_blank'); return; }
    UI.closeSheet();
    if (S.view === 'map' && MapView.map) { setFollow(false); MapView.map.setView([it.lat, it.lon], Math.max(MapView.map.getZoom(), 15)); }
    if (it.w) Place.openWp(it.w);
    else if (it.shared && it.lat == null) { if (it.shared.url) window.open(it.shared.url, '_blank'); }
    else if (it.shared) Place.openNamed({ lat: it.lat, lon: it.lon, name: it.name, icon: it.icon, label: it.label });
    else Poi.open(it.k, it.p);
  }
};

/** Change an element's text only when it differs: no needless repaints over the moving
 *  (and, in 3D, tilted) map — old car WebViews showed those as flicker. */
/** Car app: one line under the floating-button switch — on/off, permission, shown. */
function floatStatus() {
  const el = $('#float-st'); if (!el || !window.AndroidApp || !AndroidApp.floatState) return;
  let st = ''; try { st = AndroidApp.floatState(); } catch (e) { return; }
  const [on, perm, shown, home, usage] = st.split(',');
  try { $('#set-float').checked = on === 'on'; } catch (e) {}
  const hr = $('#row-floathome');
  if (hr && home) { hr.hidden = on !== 'on'; $('#set-floathome').checked = home === 'home'; }
  el.hidden = false;
  el.innerHTML = on !== 'on' ? 'الزر العائم مطفأ' : perm !== 'perm'
    ? '⚠️ ينقصه إذن «الظهور فوق التطبيقات الأخرى» — <button type="button" class="btn btn-sm" data-act="float-perm">منح الإذن</button>'
    : home === 'home' && usage === 'nousage'
    ? '⚠️ ليظهر في الشاشة الرئيسية فقط يحتاج إذن «الوصول إلى بيانات الاستخدام» (Usage access) لهذا التطبيق — حتى تمنحه يظهر فوق كل التطبيقات. <button type="button" class="btn btn-sm" data-act="float-usage">منح الإذن</button>'
    : shown === 'shown' ? '✅ يعمل — ' + (home === 'home' ? 'يظهر في الشاشة الرئيسية فقط' : 'يظهر فوق كل التطبيقات') + '، ويعود وحده عند تشغيل السيارة.<br><small class="muted">إذا لم يظهر بعد تشغيل السيارة: فعّل «التشغيل التلقائي / Autostart» لهذا التطبيق في إعدادات الشاشة (بعض الشاشات تمنعه افتراضياً).</small>' : '⏳ جارٍ إظهار الزر…';
}

function setTxt(el, v) { v = String(v); if (el && el.textContent !== v) el.textContent = v; }

/** Heading-up: your setting, or the driving view while guidance runs. */
function hup() { return !!(S.settings.headingUp || S.navHup) && !S.overview && !S.freeBear; }

/**
 * Driving view (like Google Maps when you press «ابدأ»): the map turns with you, follows
 * you and comes in close enough to read the roads. Everything goes back when guidance ends.
 */
const DriveView = {
  enter() {
    if (S.settings.driveView === false) return;
    if (!S.settings.headingUp) S.navHup = true;
    // like Google: driving view is tilted (3D), heading-up, following you, close in
    if (S.settings.navTilt !== false && !S.settings.view3d && !window.SAFE_MODE) { S.nav3d = true; View3D.apply(); }
    if (S.pos) setFollow(true);
    const m = MapView.map;
    if (m && S.view === 'map' && S.pos && Math.abs(m.getZoom() - 17.2) > 0.6) {
      const z = Math.min(17.2 + (+S.settings.zoomBias || 0), m.getMaxZoom());
      m.setView([S.pos.lat, S.pos.lon], z, { animate: true });
    }
    MapView.applyBearing(); updateCompass(); syncSettingsForm();
  },
  leave() {
    if (S.nav3d) { S.nav3d = false; View3D.apply(); }
    if (!S.navHup) return;
    S.navHup = false;
    MapView.applyBearing(); updateCompass(); syncSettingsForm();
  }
};

function setTabActive(act) {
  $$('#toolbar .tab-btn').forEach(b => b.classList.toggle('active', b.dataset.act === act));
}

function setFollow(on) {
  S.follow = on;
  if (on) { S.overview = false; S.freeBear = false; }
  document.body.classList.toggle('free', !on);
  $('#btn-center').classList.toggle('on', on);
  if (on && S.pos) {
    // «موقعي»: glide back to your position at the SAME zoom (no zoom out / zoom in)
    if (S.view === 'map' && MapView.map) {
      const np = MapView.navPos || S.pos;
      MapView.followTo(L.latLng(np.lat, np.lon), true);
      if (MapView.zAuto) MapView.zAuto.manual = Date.now() + 2500;       // then the driving camera takes over again (like Google)
    }
    Radar.center = null;
  }
  Radar.draw();
}

/** v3.44 — side of the map buttons, and hiding them while moving (a tap on the map brings them back for 6 s). */
const Fabs = {
  moving: false, peek: 0,
  sizes() {
    const r = document.documentElement, f = +S.settings.fabZ || 1, t = +S.settings.fontZ || 1;
    r.style.setProperty('--fabz', f); r.style.setProperty('--fontz', t); r.classList.toggle('fz', t !== 1);
  },
  apply() {
    this.sizes();
    document.body.classList.toggle('btn-r', S.settings.btnSide === 'r');
    const hide = !!S.settings.hideBtns && this.moving && Date.now() > this.peek;
    document.body.classList.toggle('fabs-hide', hide);
  },
  speed(ms) {
    const mv = ms != null && ms * 3.6 > 8;
    if (mv !== this.moving) { this.moving = mv; this.apply(); }
  },
  init() {
    this.apply();
    const st = document.getElementById('stage');
    if (st) st.addEventListener('pointerdown', e => {
      if (!document.body.classList.contains('fabs-hide') || e.target.closest('.fab,.topbar,.tele')) return;
      this.peek = Date.now() + 6000; this.apply(); setTimeout(() => this.apply(), 6100);
    });
  }
};
/** While guiding the map buttons are hidden; touching the map brings them back for a few seconds. */
const GuideUI = {
  t: 0,
  show(ms = 6000) {
    if (!document.body.classList.contains('guiding')) return;
    document.body.classList.add('ui-show'); clearTimeout(this.t);
    this.t = setTimeout(() => document.body.classList.remove('ui-show'), ms);
  },
  init() {
    const m = document.getElementById('map'); if (!m || this._i) return; this._i = 1;
    // the speed / limit / buttons always sit just above the bottom card, whatever its height
    const gb = document.getElementById('guide-bottom');
    if (gb && window.ResizeObserver) new ResizeObserver(() => document.body.style.setProperty('--nbh', Math.round(gb.getBoundingClientRect().height) + 'px')).observe(gb);
    m.addEventListener('click', () => this.show());
    m.addEventListener('touchend', () => this.show(), { passive: true });
    document.addEventListener('click', e => { if (document.body.classList.contains('ui-show') && e.target.closest('.fab-right, .fab-br, .quick-col')) this.show(); }, true);
  }
};
function saveSettings() { Store.kvSet('settings', S.settings).catch(() => {}); }

/** Save the last point of a track as a place with the same name, so the place
 * appears in search and «الاتجاهات» to it reuses the track for the unpaved part. */
async function saveTrackEndAsPlace(t, silent) {
  const segs = t.segments.filter(sg => sg.length);
  const last = segs[segs.length - 1][segs[segs.length - 1].length - 1];
  const dup = S.waypoints.find(w => w.name === t.name && haversine(w.lat, w.lon, last[0], last[1]) < 80);
  if (dup) { if (!silent) UI.toast('الموقع محفوظ مسبقاً'); return dup; }
  const wp = { id: uid(), name: t.name.slice(0, 40), cat: 'other', lat: last[0], lon: last[1],
               alt: last[2] != null ? Math.round(last[2]) : null, created: Date.now(), note: 'نهاية المسار «' + t.name + '»' };
  await Waypoints.add(wp);
  Lists.render();
  if (!silent) UI.toast(`📍 تم حفظ نهاية المسار كموقع «${wp.name}»`);
  return wp;
}

/** Compass button: the red needle always points to true north on screen. */
function updateCompass() {
  const rot = S.view === 'radar' ? Radar.rotation() : MapView.screenRot();
  const n = $('#cmp-needle');
  if (n) n.style.transform = `rotate(${-rot}deg)`;
}

/** Apply the app language to every screen (static text is translated by lang.js). */
function applyLanguage() {
  LG.setUI(S.settings.uiLang);
  try { Lists.render(); } catch (e) {}
  try { if (S.target) Guide.render(); } catch (e) {}
  try { MapView.renderWaypoints(); } catch (e) {}
  try { if (S.settings.layer === 'vec' && MapView.map) MapView.setLayer('vec', true); } catch (e) {}
  try { Vector.refreshUI(); WakeLock.refreshUI(); Voice.refreshUI(); } catch (e) {}
}

function syncSettingsForm() {
  $('#set-vlang').value = S.settings.voiceLang;
  $('#set-vvol').value = S.settings.voiceVol;
  $('#set-ulang').value = S.settings.uiLang;
  $('#set-natkey').value = S.settings.natKey || '';
  $('#set-gkey').value = S.settings.gkey || '';
  $('#set-gsearch').checked = S.settings.googleSearch === true;
  Voice.refreshUI();
  $('#set-autoradar').checked = !!S.settings.autoRadar;
  $('#set-btnside').value = S.settings.btnSide === 'r' ? 'r' : 'l';
  $('#set-hidebtns').checked = !!S.settings.hideBtns;
  $('#set-fabz').value = String(S.settings.fabZ || 1); $('#set-fontz').value = String(S.settings.fontZ || 1);
  $('#set-reroute').checked = !!S.settings.autoReroute;
  $('#set-autozoom').checked = !!S.settings.autoZoom;
  $('#set-driveview').checked = S.settings.driveView !== false;
  $('#set-navtilt').checked = S.settings.navTilt !== false;
  $('#set-landmarks').checked = S.settings.landmarks !== false;
  $('#set-showregions').checked = !!S.settings.showRegions;
  if (window.AndroidApp && AndroidApp.floatSet) { $('#row-float').hidden = false; try { $('#set-float').checked = !!AndroidApp.floatOn(); } catch (e) {} floatStatus(); }
  $('#set-radiofab').checked = S.settings.radioFab !== false;
  $('#set-vengine').value = S.settings.voiceEngine || 'auto';
  $('#set-jview').checked = S.settings.jview === true;
  $('#set-guidemin').checked = S.settings.guideMin !== false; document.body.classList.toggle('ui-keep', S.settings.guideMin === false);
  $('#set-jvstyle').value = S.settings.jvStyle === 'sygic' ? 'sygic' : 'garmin';
  $('#set-speedlimit').checked = !!S.settings.speedLimit;
  $('#set-limahead').checked = S.settings.limAhead !== false;
  $('#set-snaproads').checked = S.settings.snapRoads !== false;
  $('#set-camalert').checked = S.settings.camAlert !== false;
  $('#set-camshow').checked = S.settings.camShow !== false; $('#set-speedwarn').checked = S.settings.speedWarn !== false; $('#set-speedmargin').value = String(S.settings.speedMargin != null ? S.settings.speedMargin : 5);
  $('#set-mindist').value = S.settings.minDist;
  $('#set-interval').value = S.settings.interval;
  $('#set-maxacc').value = S.settings.maxAcc;
  $('#set-headingup').checked = !!S.settings.headingUp;
  $('#btn-hup').classList.toggle('on', hup());
  WakeLock.refreshUI();
}

/* =====================================================================
 * §18 ACTIONS — one delegated click handler for every [data-act] element
 * ===================================================================== */
const findTrack = id => S.tracks.find(t => t.id === id);
const findWp = id => S.waypoints.find(w => w.id === id);

/* ---- settings: collapsible groups + search (tap a title to open / close) ---- */
const SetUI = {
  init() {
    const sh = document.getElementById('sheet-menu'); if (!sh || this._on) return; this._on = true;
    const groups = [].slice.call(sh.querySelectorAll('.menu-group'));
    groups.forEach((g, i) => {
      const h = g.querySelector(':scope > h3'); if (!h) return;
      h.classList.add('mg-h'); h.setAttribute('role', 'button'); h.setAttribute('tabindex', '0');
      if (i > 0) g.classList.add('collapsed');                               // the first group stays open as a hint
      const tgl = () => g.classList.toggle('collapsed');
      h.addEventListener('click', tgl);
      h.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); tgl(); } });
    });
    const fs = document.getElementById('set-faststart');
    if (fs) { fs.checked = S.settings.fastStart !== false; fs.addEventListener('change', () => { S.settings.fastStart = fs.checked; saveSettings(); UI.toast(fs.checked ? '⚡ البدء السريع مفعّل' : 'ستظهر شاشة البداية عند كل تشغيل'); }); }
    const q = document.getElementById('set-q'); if (!q) return;
    q.addEventListener('input', () => {
      const t = q.value.trim().toLowerCase();
      sh.classList.toggle('searching', !!t);
      groups.forEach(g => {
        const hit = !t || g.textContent.toLowerCase().indexOf(t) >= 0;
        g.classList.toggle('nomatch', !hit);
        if (t && hit) g.classList.remove('collapsed');
      });
    });
  }
};

/* ---- first-run tour: three short cards, shown once ---- */
const Tour = {
  KEY: 'dk_tour_v1',
  STEPS: [
    ['🧭', 'ابحث وانطلق', 'اكتب وجهتك في الشريط العلوي «إلى أين؟»، أو اضغط مطولاً على أي مكان في الخريطة. أثناء التوجيه يضيف زر ➕ محطة في طريقك.'],
    ['⭐', 'نقاطك ومساراتك', 'احفظ مواقع المخيم والآبار، وسجّل رحلاتك من الزر الأحمر، وتجدها كلها في تبويب «محفوظاتي».'],
    ['📻', 'يعمل في البرّ', 'الخرائط تُحمَّل للاستخدام بدون إنترنت من «الإعدادات». ومن اللاسلكي تتحدثون على نفس التردد وتتشاركون المواقع.']
  ],
  maybe() { let seen = false; try { seen = !!localStorage.getItem(this.KEY); } catch (e) {} if (!seen) this.show(0); },
  show(i) {
    let o = document.getElementById('tour');
    if (!o) { o = document.createElement('div'); o.id = 'tour'; o.className = 'tour'; document.body.appendChild(o); }
    const st = this.STEPS[i], last = i === this.STEPS.length - 1;
    o.hidden = false;
    o.innerHTML = '<div class="tour-card" role="dialog" aria-modal="true"><div class="tour-ic">' + st[0] + '</div><h3>' + st[1] + '</h3><p>' + st[2] + '</p>' +
      '<div class="tour-dots">' + this.STEPS.map((_, k) => '<i' + (k === i ? ' class="on"' : '') + '></i>').join('') + '</div>' +
      '<div class="tour-btns">' + (last ? '' : '<button class="tour-skip" data-act="tour-skip">تخطّي</button>') +
      '<button class="tour-next" data-act="tour-next" data-i="' + i + '">' + (last ? 'ابدأ' : 'التالي') + '</button></div></div>';
  },
  done() { try { localStorage.setItem(this.KEY, '1'); } catch (e) {} const o = document.getElementById('tour'); if (o) o.hidden = true; }
};

const Actions = {
  /** Installed app that was started once before: no start screen — straight to the map and GPS.
   *  The compass prompt and keep-awake need a finger, so they run on the first tap. */
  fastStart() {
    $('#start-overlay').hidden = true; S.started = true; GPS.start();
    if (S.settings.wakeLock) WakeLock.acquire().catch(() => {});
    const evs = ['touchend', 'click'];
    const once = () => {
      evs.forEach(t => document.removeEventListener(t, once, true));
      try { Heading.enable(); } catch (e) {}
      try { if (S.settings.wakeLock && !WakeLock.sentinel) WakeLock.acquire().catch(() => {}); } catch (e) {}
      try { if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {}); } catch (e) {}
    };
    evs.forEach(t => document.addEventListener(t, once, { capture: true, passive: true }));
  },
  /* ----- start overlay: one user gesture unlocks GPS, compass, wake lock ----- */
  async start() {
    $('#start-overlay').hidden = true;
    S.started = true;
    try { localStorage.setItem('dk_started', '1'); } catch (e) {}
    GPS.start();
    await Heading.enable();
    if (S.settings.wakeLock) await WakeLock.acquire();
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
    try { Tour.maybe(); } catch (e) {}
  },

  /* ----- «خروج»: end the session and return the screen to its first state.
   * Saved points, tracks, downloaded areas and settings are NOT touched.
   * (iOS does not let a Home-Screen web app close itself, so we stop the
   * sensors and show the start screen; the user swipes the app away.) ----- */
  async exit() {
    if (S.rec.status !== 'idle' && Recorder.pointCount() >= 2) {
      if (confirm('يوجد تسجيل مسار جارٍ.\nحفظه قبل الخروج؟')) {
        if (S.rec.status === 'recording') S.rec.elapsedMs += Date.now() - S.rec.segStart;
        await Recorder.save();
      } else if (confirm('سيُحذف التسجيل الحالي. متابعة الخروج؟')) {
        Recorder.discard(true);
      } else return;
    } else if (S.rec.status !== 'idle') {
      Recorder.discard(true);
    } else if (!confirm('الخروج وإعادة الشاشة لوضعها الأول؟\n(نقاطك ومساراتك تبقى محفوظة)')) {
      return;
    }
    if (S.target) Guide.stop();
    UI.closeSheet();
    if (typeof Place !== 'undefined') Place.clearPin();
    // radio: everything it put on the map goes (speakers, SOS calls) and it disconnects
    try {
      Radio.peers = {}; Radio.members = {}; Radio.talker = null;
      if (Radio.lay) Radio.lay.clearLayers();
      SOSRx.stop(); Object.keys(SOSRx.mk).forEach(k => { try { MapView.map.removeLayer(SOSRx.mk[k]); } catch (e) {} delete SOSRx.mk[k]; });
      if (S.settings.radioOn) { Radio.sig({ t: 'bye' }); S.settings.radioOn = false; saveSettings(); }
      Radio.stop(); Radio.syncUI(); Quick.render();
    } catch (e) {}
    GPS.stop();
    Heading.disable();
    if (WakeLock.sentinel) { try { await WakeLock.sentinel.release(); } catch (e) {} WakeLock.sentinel = null; }
    S.started = false;
    S.follow = true;
    setFollow(true);
    if (MapView.map) { MapView.map.setView([DEFAULT_CENTER.lat, DEFAULT_CENTER.lon], 6, { animate: false }); MapView.firstFix = true; }
    $('#start-overlay').hidden = false;
  },

  /* ----- recording ----- */
  'rec-main'() {
    if (UI._openSheet && UI._openSheet.id === 'sheet-rec' && S.rec.status === 'idle') UI.closeSheet();
    const st = S.rec.status;
    if (st === 'idle') Recorder.start();
    else if (st === 'recording') Recorder.pause();
    else Recorder.resume();
  },
  'rec-stop'() { Recorder.requestStop(); },
  'rec-discard'() {
    if (confirm('حذف التسجيل الحالي نهائياً؟')) { Recorder.discard(); UI.closeSheet(); }
  },
  'rec-backtrack'() {
    if (Recorder.pointCount() < 2) { UI.toast('لا توجد نقاط كافية في التسجيل بعد'); return; }
    Guide.setTrack('العودة على الأثر (التسجيل الحالي)', S.rec.segments, true);
  },

  /* ----- waypoints ----- */
  'wp-open'() { Waypoints.openForm(); },
  'pl-route'() { Place.route(); },
  'pl-start'() { Place.start(); },
  'pl-save2'() { const i = Place.info(); if (i.w) Actions['pl-fav'] ? Actions['pl-fav']() : Place.save(); else Place.save(); },
  'srch-clear'() { const q = $('#srch-q'); q.value = ''; q.focus(); Search.render(); $('#srch-clear').hidden = true; },
  'voice-search'() { VoiceSearch.start(); },
  'pl-direct'() { Place.direct(); },
  'pl-save'() { Place.save(); },
  'pl-fav'() { Fav.openChooser(); },
  'pl-addstop'() { const i = Place.info(); UI.closeSheet(); Guide.addStopNow({ lat: i.lat, lon: i.lon, name: i.name }); },
  'fav-set'(el) { Fav.fromPlace(el.dataset.k); },
  'fav-go'(el) { Fav.go(el.dataset.k); },
  'fav-open'(el) { const w = S.waypoints.find(x => x.id === el.dataset.id); if (!w) return; UI.closeSheet(); PlanUI.open('wp:' + w.id, true); },
  'fav-here'(el) { Fav.setHere(el.dataset.k); },
  'fav-map'(el) { UI.closeSheet(); UI.toast(`اضغط مطولاً على مكان ${FAV_KINDS[el.dataset.k].label} في الخريطة، ثم «☆ مفضلة» ← «تعيين»`, 6000); },
  'fav-pickwp'(el) { Fav.setWp(el.dataset.k, el.dataset.id); },
  'fav-list'() { Lists.render(); UI.openSheet('sheet-lists'); setTabActive('open-lists'); },
  'pl-copy'() { Place.copy(); },
  'pl-share'() { Place.share(); },
  'pl-wa'() { Place.whatsapp(); },
  'pl-send'() { Place.sendMine(); },
  'share-new'() { Share.newChannel(); },
  'share-poll'() { Share.poll(true); },
  'share-copy'() { Share.copyChannel(); },
  'wp-cat'(el) { Waypoints.selectCat(el.dataset.cat); },
  'wp-guide'(el) {
    const w = findWp(el.dataset.id);
    if (w) { Guide.setPoint(`${(CATS[w.cat] || CATS.other).icon} ${w.name}`, w.lat, w.lon, { wpId: w.id }); if (MapView.map) MapView.map.closePopup(); }
  },
  'wp-show'(el) {
    const w = findWp(el.dataset.id);
    if (!w) return;
    UI.closeSheet();
    setFollow(false);
    if (S.view === 'map' && MapView.map) MapView.map.setView([w.lat, w.lon], 16);
    else { Radar.center = { lat: w.lat, lon: w.lon }; Radar.draw(); }
  },
  async 'wp-verify'(el) {
    const w = findWp(el.dataset.id);
    if (!w) return;
    w.verified = !w.verified;
    await Store.put('waypoints', w);
    MapView.renderWaypoints();
    Lists.render();
    UI.toast(w.verified ? `✓ «${w.name}» موثّقة` : `«${w.name}» غير موثّقة`);
  },
  async 'wp-del'(el) {
    const w = findWp(el.dataset.id);
    if (w && confirm(`حذف النقطة «${w.name}»؟`)) { await Waypoints.remove(w.id); Lists.render(); }
  },

  /* ----- tracks ----- */
  'rec-save'() {
    if (S.rec.status === 'idle' || Recorder.pointCount() < 2) { UI.toast(S.rec.status === 'idle' ? 'لا يوجد تسجيل جارٍ — اضغط ● لبدء تسجيل مسار' : 'لا توجد نقاط كافية بعد — تحرّك قليلاً'); return; }
    Recorder.requestStop();
  },
  'plan-pick'(el) { PlanUI.pick(+el.dataset.i); },
  'trk-edit'(el) {
    const t = findTrack(el.dataset.id); if (!t) return;
    UI.openSheet('sheet-trk-edit');
    $('#te-name').value = t.name; $('#te-name').dataset.id = t.id;
    const c = trkColor(t); $('#te-colors').innerHTML = swatchesHtml(c); $('#te-colors').dataset.val = c;
    MapView.map && MapView.map.closePopup();
  },
  'trk-color'(el) {
    const box = el.parentElement; box.dataset.val = el.dataset.c;
    box.querySelectorAll('.sw').forEach(b => b.classList.toggle('sel', b === el));
  },
  'photo-zoom'(el) { el.classList.toggle('big'); },
  'wp-photo-clear'() { Waypoints.photo = null; $('#wp-photo').value = ''; $('#wp-photo-prev').hidden = true; $('#wp-photo-clear').hidden = true; },
  'pl-photo'() { $('#pl-photo-in').click(); },
  async 'pl-photo-del'() {
    const w = Place.cur && Place.cur.w; if (!w) return;
    delete w.photo; await Store.put('waypoints', w); Place.render(); Lists.render();
  },
  'trk-back'(el) { const t = findTrack(el.dataset.id); if (t) { S.selTrack = t.id; MapView.renderTracks(); Guide.setTrack('↩ ' + t.name, t.segments, true); MapView.map && MapView.map.closePopup(); } },
  'trk-follow'(el) { const t = findTrack(el.dataset.id); if (t) { S.selTrack = t.id; MapView.renderTracks(); Guide.setTrack('〰 ' + t.name, t.segments, false); MapView.map && MapView.map.closePopup(); } },
  'trk-start'(el) {
    const t = findTrack(el.dataset.id);
    if (!t) return;
    const p = t.segments[0][0];
    Guide.setPoint('بداية: ' + t.name, p[0], p[1]);
    MapView.map && MapView.map.closePopup();
  },
  'trk-fit'(el) {
    const t = findTrack(el.dataset.id);
    if (!t) return;
    UI.closeSheet();
    if (!t.visible) { t.visible = true; Store.put('tracks', t); }
    S.selTrack = t.id; MapView.renderTracks();
    const pts = t.segments.flat();
    if (S.view === 'map' && MapView.map) MapView.fitPoints(pts.map(p => [p[0], p[1]]));
    else { setFollow(false); Radar.center = { lat: pts[0][0], lon: pts[0][1] }; Radar.draw(); }
  },
  async 'trk-toggle'(el) {
    const t = findTrack(el.dataset.id);
    if (!t) return;
    t.visible = !t.visible;
    await Store.put('tracks', t);
    MapView.renderTracks();
    Lists.render();
  },
  'trk-place'(el) { const t = findTrack(el.dataset.id); if (t) saveTrackEndAsPlace(t); },
  'trk-export'(el) { const t = findTrack(el.dataset.id); if (t) GPX.exportTrack(t); },
  async 'trk-del'(el) {
    const t = findTrack(el.dataset.id);
    if (!t || !confirm(`حذف المسار «${t.name}»؟`)) return;
    await Store.del('tracks', t.id);
    S.tracks = S.tracks.filter(x => x.id !== t.id);
    MapView.renderTracks();
    Lists.render();
  },

  /* ----- GPX ----- */
  'import-gpx'() { $('#gpx-input').click(); },
  'load-sites'() { GPX.loadBundled(); },
  'export-all'() { GPX.exportAll(); },

  /* ----- guidance & route planning ----- */
  'guide-stop'() { Guide.stop(); },
  'arrive-end'() { Arrive.hide(); Guide.stop(); },
  'arrive-keep'() { Arrive.hide(); Arrive.kept = true; },
  'ov-toggle'(el) { if (el.dataset.k === 'contour') UI.opTarget = 'contour'; Overlays.toggle(el.dataset.k); },
  'rain-forecast'() { Overlays.forecast(); },
  'pl-wx'() { const i = Place.info(); UI.closeSheet(); UI.openSheet('sheet-wx'); Overlays.forecast('#wx-box', { lat: i.lat, lon: i.lon, name: i.name }); },
  'radio-recent'(el) { const f = el && el.dataset.f; if (!f) return; S.settings.radioFreq = f; Radio.remember(f); saveSettings(); Radio.start(); Radio.syncUI(); UI.toast('📻 التردد ' + f); },
  'wx-open'() { UI.closeSheet(); UI.openSheet('sheet-wx'); Overlays.forecast('#wx-box'); },
  'sos-open'() { SOS.open(); },
  'radio-open'() { Radio.open(); },
  'quick-pick'(el) { Quick.pick(el.dataset.k); },
  'quick-run'(el) { Quick.run(el.dataset.k); },
  'radio-power'() { Radio.power(); },
  'grp-create'() { Group.create(); }, 'grp-join'() { Group.join(false); }, 'grp-leave'() { Group.leave(); }, 'grp-end'() { if (confirm('إنهاء المجموعة للجميع؟')) Group.end(); },
  'grp-gohist'(el) { const x = Group.hist.find(z => String(z.id) === el.dataset.id); if (x) { UI.closeSheet(); Group.go(x); } },
  'grp-yes'() { Group.yes(); }, 'grp-no'() { Group.no(); },
  'grp-senddest'() { const d = S.target && S.target.dest; if (d) Group.sendDest(d); },
  'grp-godest'() { if (Group.cur && Group.cur.dest) { UI.closeSheet(); Group.go(Group.cur.dest); } },
  'pl-gdest'() { const i = Place.info(); UI.closeSheet(); Group.sendDest({ name: i.name || 'وجهة', lat: i.lat, lon: i.lon }); },
  'radio-mictest'() { Radio.micTest(); },
  'radio-ptt'(el) { S.settings.radioPtt = el.dataset.v; saveSettings(); Radio.syncUI(); UI.toast(el.dataset.v === 'toggle' ? 'ضغطة واحدة تبدأ الإرسال، والثانية تنهيه' : 'الإرسال ما دام إصبعك على الزر', 2500); },
  'sos-sms'() { SOS.sms(); },
  'sos-wa'() { SOS.wa(); },
  'sos-share'() { SOS.share(); },
  'sos-copy'() { SOS.copy(); },
  'sos-again'() { SOS.build().then(t => { $('#sos-text').textContent = t; SOS.broadcast(true); }); },
  'sos-cancel'() { SOS.cancel(); },
  'sos-active'() { SOS.manage(); },
  'sosrx-clear'() { SOSRx.clear(); },
  'chat-open'() { Chat.open(); },
  'radio-boost'(el) { S.settings.radioBoost = +el.dataset.v; saveSettings(); $$('[data-act=radio-boost]').forEach(b => b.classList.toggle('on', b === el)); UI.toast('🎚️ حساسية الميكروفون: ' + el.textContent.trim()); },
  'chat-loc'() { Chat.sendLoc(); },
  async 'chat-go'(el) { const p = await Chat.target(el); if (p) Chat.mark(null); Chat.go(p); },
  async 'chat-show'(el) { Chat.show(await Chat.target(el)); },
  'loc-mark'() { Chat.reoffer(); },
  'float-perm'() { try { AndroidApp.floatPerm(); } catch (e) {} },
  'float-usage'() { try { AndroidApp.floatUsage(); } catch (e) {} },
  async 'locin-go'() { let p = Chat.pending; Chat.dismiss(); Chat.mark(null); if (p && p.url) p = await Chat.target({ dataset: { url: p.url } }); Chat.go(p); },
  async 'locin-show'() { let p = Chat.pending; Chat.dismiss(); Chat.mark(null); if (p && p.url) p = await Chat.target({ dataset: { url: p.url } }); Chat.show(p); },
  'locin-no'() { Chat.dismiss(); },
  'pl-radio'() { const i = Place.info(); Chat.sendLoc({ lat: i.lat, lon: i.lon, name: i.name }); },
  'push-toggle'(el) { if (el.dataset.on) Push.disable(); else Push.enable(); },
  'chat-send'() { Chat.send(); },
  'chat-play'(el) { Chat.play(el.dataset.u, el); },
  'sosrx-go'() { SOSRx.go(); },
  'sosrx-map'() { SOSRx.map(); },
  'sosrx-copy'() { SOSRx.copy(); },
  'sosrx-close'() { SOSRx.stop(); UI.closeSheet(); },
  // Google: «عرض المسار» — the whole remaining route, north up; «استئناف» goes back to driving
  'nav-addstop'() {
    if (!S.target || !S.target.dest) { UI.toast('ابدأ التوجيه إلى وجهة أولاً'); return; }
    Search.stopUntil = Date.now() + 180000; Search.open();
    UI.toast('➕ ابحث عن المحطة ثم اخترها — تُضاف إلى مسارك', 4000);
  },
  'nav-overview'() {
    const t = S.target; if (!t || !MapView.map) return;
    setFollow(false); S.overview = true;
    try { MapView.map.setBearing && MapView.map.setBearing(0); } catch (e) {}
    const pts = t.pts ? t.pts.slice(Math.max(0, (t.idx || 0) - 1)) : [[t.lat, t.lon]];
    if (S.pos) pts.push([S.pos.lat, S.pos.lon]);
    const b = L.latLngBounds(pts.map(p => L.latLng(p[0], p[1])));
    const sm = innerWidth >= 640 && innerWidth > innerHeight;
    MapView.map.fitBounds(b, { paddingTopLeft: [sm ? 460 : 40, sm ? 40 : 170], paddingBottomRight: [40, sm ? 40 : 140], maxZoom: 17, animate: true });
    updateCompass && updateCompass();
  },
  'nav-resume'() { S.overview = false; setFollow(true); try { DriveView.enter(); } catch (e) {} },
  'plan-open'() { Search.open(true); },
  async 'srch-paste'() {
    const inp = $('#srch-q');
    let t = '';
    try { if (navigator.clipboard && navigator.clipboard.readText) t = await navigator.clipboard.readText(); } catch (e) {}
    if (!t || !t.trim()) { inp.focus(); UI.toast('اضغط مطولاً داخل خانة البحث ثم «لصق»', 3500); return; }
    inp.value = t.trim().slice(0, 600);
    Search.render(); Search._autoPick = Date.now();
    await Search.fetchOnline(inp.value);
  },
  'plan-full'() { PlanUI.open(); },
  'srch-pick'(el) { Search.pick(+el.dataset.k); },
  'plan-calc'() { PlanUI.calc(); },
  'plan-add-stop'() { PlanUI.addStop(); },
  'plan-stop-up'(el) { PlanUI.moveStop(+el.dataset.i); },
  'plan-stop-del'(el) { PlanUI.delStop(+el.dataset.i); },
  'plan-swap'() { PlanUI.swap(); },
  'plan-go'() { PlanUI.go(); },
  'plan-sim'() { if (PlanUI.result) { UI.closeSheet(); Sim.start(PlanUI.result); } },
  'sim-pp'() { Sim.paused = !Sim.paused; Sim.lastT = performance.now(); Sim.paint(); Sim.emit(0); },
  'sim-x'(el) { Sim.x = +el.dataset.x || 1; Sim.paint(); },
  'sim-stop'() { Sim.end(false); },
  'plan-last'() { PlanUI.last(); },
  'wp-route'(el) { if (MapView.map) MapView.map.closePopup(); PlanUI.open('wp:' + el.dataset.id, true); },
  'legend-toggle'(el) {
    el.classList.toggle('mini');
    el.querySelector('.lg-title').textContent = el.classList.contains('mini') ? 'دليل الخطوط ▸' : 'دليل الخطوط ▾';
  },

  /* ----- map / radar controls ----- */
  'view-toggle'() { /* radar removed in v3.44 */ },
  'layer-cycle'() {
    if (!MapView.map) return;
    const i = LAYER_ORDER.indexOf(S.settings.layer);
    MapView.setLayer(LAYER_ORDER[(i + 1) % LAYER_ORDER.length]);
  },
  'view3d-toggle'() { View3D.toggle(); },
  'headingup-toggle'() {
    if (S.freeBear) {                                             // turned by hand → back to north-up (Google)
      S.freeBear = false; S.navHup = false; S.settings.headingUp = false;
      try { MapView.map.setBearing(0); } catch (e) {}
      saveSettings(); syncSettingsForm(); updateCompass(); UI.toast('🧭 الشمال للأعلى'); return;
    }
    if (S.navHup) { S.navHup = false; S.settings.headingUp = false; }   // leave the driving view's heading-up
    else S.settings.headingUp = !S.settings.headingUp;
    if (S.settings.headingUp && S.pos) setFollow(true);          // like Google Maps: heading-up follows you
    saveSettings(); syncSettingsForm(); Radar.draw(); MapView.applyBearing(); updateCompass();
    if (S.settings.headingUp && S.heading == null) UI.toast('اتجاه الحركة للأعلى — يبدأ الدوران عند توفر الاتجاه (تحرّك أو فعّل البوصلة)', 4000);
    else UI.toast(S.settings.headingUp ? '🧭 اتجاه الحركة للأعلى' : '🧭 الشمال للأعلى');
  },
  center() {
    if (!S.pos) { UI.toast('بانتظار إشارة GPS…'); return; }
    setFollow(true);
  },
  'zoom-in'() { if (S.view === 'map' && MapView.map) MapView.map.zoomIn(1); else Radar.zoom(1 / 1.5); },
  'zoom-out'() { if (S.view === 'map' && MapView.map) MapView.map.zoomOut(1); else Radar.zoom(1.5); },
  'copy-coords'() {
    if (!S.pos) return;
    const txt = `${S.pos.lat.toFixed(6)}, ${S.pos.lon.toFixed(6)}`;
    if (navigator.clipboard) navigator.clipboard.writeText(txt).then(() => UI.toast('تم نسخ الإحداثيات: ' + txt), () => {});
  },

  /* ----- sheets ----- */
  'open-tools'() { Recorder.refreshUI(); Quick.render(); Radio.syncUI(); UI.openSheet('sheet-tools'); setTabActive('open-tools'); },
  'tool-rec'() {
    if (S.rec.status === 'idle') { UI.closeSheet(); Actions['rec-main'](); }
    else Actions['rec-save']();
  },
  'open-lists'() { Lists.render(); UI.openSheet('sheet-lists'); setTabActive('open-lists'); },
  'open-menu'() { syncSettingsForm(); updateStorageInfo(); UI.openSheet('sheet-menu'); setTabActive('open-menu'); Packs.renderUI(); },
  'tab-explore'() {
    // Second press (list already open) → back to the map.
    if (UI._openSheet && UI._openSheet.id === 'sheet-explore') { UI.closeSheet(); return; }
    Explore.open();
  },
  'me-style'(el) { setMeStyle(el.dataset.st); },
  'map-chip'(el) { Search.open(true); setTimeout(() => { const i = $('#srch-q'); i.value = el.dataset.q; Search.render(); Search.fetchOnline(el.dataset.q); Search.fetchGoogle(el.dataset.q); }, 60); },
  'srch-chip'(el) { const i = $('#srch-q'); try { i.blur(); } catch (e) {} i.value = el.dataset.q; Search.render(); Search.fetchOnline(el.dataset.q); Search.fetchGoogle(el.dataset.q); },
  'pack-dl'(el) { Packs.download(el.dataset.cc); },
  'pack-rm'(el) { Packs.remove(el.dataset.cc); },
  'car-color'(el) { setCarColor(el.dataset.c); },
  'ex-kind'(el) { Explore.kind = el.dataset.k; Explore.render(); },
  'ex-go'(el) { Explore.pick(+el.dataset.i); },
  'open-layers'() { updateLayerCards(); syncSettingsForm(); Overlays.syncUI(); UI.openSheet('sheet-layers'); },
  'layer-multi'(el) {
    const k = el.dataset.layer, order = ['sat', 'topo', 'osm'];
    if (!MapView.map) { UI.toast('مكتبة الخرائط غير محمّلة — افتح التطبيق مرة مع الإنترنت'); return; }
    if (MapView.vec && S.settings.layer !== 'vec' && k === S.settings.layer) { MapView.setLayer(k, true); syncStackUI(); return; }   // streets tapped while the saved map stands in: bring them back
    let sel = S.settings.layer === 'vec' ? [] : [S.settings.layer, ...(S.settings.stackOver || [])].filter(x => order.includes(x));
    sel = sel.includes(k) ? sel.filter(x => x !== k) : [...sel, k];
    if (!sel.length) { UI.toast('اختر طبقة واحدة على الأقل'); return; }
    sel.sort((p, q) => order.indexOf(p) - order.indexOf(q));
    S.settings.stackOver = sel.slice(1);
    UI.opTarget = sel.includes(k) && k !== sel[0] ? k : UI.opTarget;
    MapView.setLayer(sel[0], true); setView('map'); syncStackUI();
  },
  'lo-pick'(el) { UI.opTarget = el.dataset.k; syncStackUI(); },
  'ct-color'(el) { Contour.set({ color: el.dataset.c }); },
  'ct-w'(el) { Contour.set({ w: +el.dataset.v }); },
  'layer-set'(el) {
    const k = el.dataset.layer;
    if (k === 'radar') setView('radar');
    else {
      if (!MapView.map) { UI.toast('مكتبة الخرائط غير محمّلة — افتح التطبيق مرة مع الإنترنت'); return; }
      MapView.setLayer(k, true);
      setView('map');
    }
    updateLayerCards();
    UI.closeSheet();
  },
  'tele-toggle'(el, e) { if (!e.target.closest('[data-act="copy-coords"]') || el.id === 'tele') $('#tele').classList.toggle('open'); },
  'rec-sheet'() { Recorder.refreshUI(); const n = $('#rs-name'); if (n) n.value = (S.rec && S.rec.name) || ''; UI.openSheet('sheet-rec'); },
  'rec-backtrack-any'() {
    if (S.rec.status !== 'idle' && Recorder.pointCount() >= 2) return Actions['rec-backtrack']();
    const own = S.tracks.filter(t => !t.imported).sort((a, b) => b.created - a.created)[0];
    const t = own || [...S.tracks].sort((a, b) => b.created - a.created)[0];
    if (!t) { UI.toast('لا يوجد مسار مسجّل للعودة عليه بعد'); return; }
    Guide.setTrack('↩ ' + t.name, t.segments, true);
  },
  'close-sheet'() { UI.closeSheet(); },
  'loc-hide'() { GPS.hideDenied(true); },
  'tour-next'(el) { const i = +(el && el.dataset.i || 0); if (i >= Tour.STEPS.length - 1) Tour.done(); else Tour.show(i + 1); },
  'tour-skip'() { Tour.done(); },
  'loc-retry'() { GPS.hideDenied(); GPS.restart(); },
  tab(el) { Lists.setTab(el.dataset.tab); },

  /* ----- settings & tools ----- */
  async 'compass-enable'() {
    const ok = await Heading.enable();
    UI.toast(ok ? '🧭 البوصلة مفعّلة — للمعايرة حرّك الجوال على شكل رقم 8' : 'البوصلة غير متاحة على هذا الجهاز', 4000);
  },
  'dl-open'() { Offline.openSheet(); },
  'dl-start'() { Offline.start(); },
  'dl-screen'() { Offline.presetScreen(); },
  'dl-ksa'() { Offline.presetKSA(); },
  'dl-ksa-elev'() { Offline.presetKSAElev(); },
  'dl-gcc-elev'() { Offline.presetGccElev($('#dl-elev-cc').value); },
  'dl-ksa-sat'() { Offline.presetKSASat(); },
  'dl-country'() { Offline.presetCountry(); },
  'vec-dl'() { Vector.download(); },
  'voice-toggle'() { Voice.unlock(); Voice.toggle(); },
  'voice-repeat'() { Voice.repeat(); },
  'voice-test'() { Voice.test(); },
  'vmode'(el) { Voice.unlock(); Voice.setMode(el.dataset.v); },
  'app-update'() { if (window.AndroidApp && AndroidApp.webUpdate) ApkUpdate.check(true); else forceUpdate(); },
  'app-install'() { Install.prompt(); },
  'vec-rm'() { Vector.remove(); },
  'dl-cancel'() { Offline.abort = true; },
  'tiles-clear'() { Offline.clearAll(); },
  'region-show'(el) {
    const r = S.regions.find(x => x.id === el.dataset.id);
    if (!r) return;
    UI.closeSheet();
    if (S.view === 'map' && MapView.map) MapView.fitPoints([[r.b.s, r.b.w], [r.b.n, r.b.e]]);
    else { setFollow(false); Radar.center = { lat: (r.b.n + r.b.s) / 2, lon: (r.b.e + r.b.w) / 2 }; Radar.draw(); }
  },
  async 'region-del'(el) { await Offline.removeRegion(el.dataset.id); Lists.render(); }
};

function bindUI() {
  let _srchN, _srchG, _srchT = null;
  // Enter / «بحث» on the keyboard: like Google Maps, show every matching place
  $('#srch-q').addEventListener('keydown', e => {
    if (e.key !== 'Enter') return;
    const q = $('#srch-q').value.trim(); if (q.length < 2 || parsePair(q)) return;
    e.preventDefault(); try { e.target.blur(); } catch (x) {}
    if (Search.gkey() && S.settings.googleSearch === true) Search.googleText(q);
  });
  $('#srch-q').addEventListener('input', () => {
    $('#srch-clear').hidden = !$('#srch-q').value;
    if ($('#srch-q').value.trim().toLowerCase() === 'dk-owner') {        // owner's device (e.g. the car): keep / bring back the camp points
      $('#srch-q').value = ''; try { localStorage.setItem('dkOwner', '1'); localStorage.setItem('dkCampClean', 'owner'); } catch (e) {} CampClean.restore();
    }
  });
  try { VoiceSearch.init(); } catch (e) {}
  $('#srch-q').addEventListener('input', () => { clearTimeout(_srchT); _srchT = setTimeout(() => Search.render(), 150); clearTimeout(_srchN); _srchN = setTimeout(() => Search.fetchOnline($('#srch-q').value), 350); clearTimeout(_srchG); _srchG = setTimeout(() => Search.fetchGoogle($('#srch-q').value), 450); });
  try { SetUI.init(); } catch (e) {}
  // Delegated click handling (also works for buttons inside Leaflet popups).
  document.addEventListener('click', e => {
    const el = e.target.closest('[data-act]');
    if (!el || el.disabled) return;
    const fn = Actions[el.dataset.act];
    if (fn) { e.preventDefault(); fn(el, e); }
  });

  const rsn = $('#rs-name'); if (rsn) rsn.addEventListener('input', () => { if (S.rec && S.rec.status !== 'idle') { S.rec.name = rsn.value; Recorder.persist(); } });
  $('#wp-form').addEventListener('submit', e => { e.preventDefault(); Waypoints.saveFromForm(); });
  $('#save-form').addEventListener('submit', async e => {
    e.preventDefault();
    await Recorder.save($('#trk-name').value.trim(), $('#trk-also-place').checked, $('#save-colors').dataset.val);
    UI.closeSheet();
  });

  $('#trk-edit-form').addEventListener('submit', async e => {
    e.preventDefault();
    const t = findTrack($('#te-name').dataset.id); if (!t) return;
    t.name = $('#te-name').value.trim() || t.name;
    t.color = $('#te-colors').dataset.val || t.color;
    await Store.put('tracks', t);
    S.selTrack = t.id;
    MapView.renderTracks(); Lists.render(); UI.closeSheet();
    UI.toast('✅ تم حفظ التعديل');
  });
  $('#wp-photo').addEventListener('change', async e => {
    const f = e.target.files && e.target.files[0]; if (!f) return;
    try { Waypoints.photo = await photoToDataUrl(f); $('#wp-photo-prev').src = Waypoints.photo; $('#wp-photo-prev').hidden = false; $('#wp-photo-clear').hidden = false; }
    catch (x) { UI.toast('تعذّرت قراءة الصورة'); }
  });
  $('#pl-photo-in').addEventListener('change', async e => {
    const f = e.target.files && e.target.files[0]; e.target.value = '';
    const w = Place.cur && Place.cur.w; if (!f || !w) return;
    try { w.photo = await photoToDataUrl(f); await Store.put('waypoints', w); Place.render(); Lists.render(); UI.toast('📷 تم حفظ الصورة'); }
    catch (x) { UI.toast('تعذّرت قراءة الصورة'); }
  });
  $('#gpx-input').addEventListener('change', e => {
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    if (files.length) { UI.closeSheet(); GPX.importFiles(files); }
  });

  $('#set-wakelock').addEventListener('change', e => WakeLock.set(e.target.checked));
  $('#set-natkey').addEventListener('change', e => { S.settings.natKey = e.target.value.trim(); saveSettings(); UI.toast('✓ تم حفظ المفتاح'); });
  $('#set-gkey').addEventListener('change', e => { S.settings.gkey = e.target.value.trim(); saveSettings(); Search.gq = ''; UI.toast('✓ تم حفظ مفتاح Google'); });
  $('#set-gsearch').addEventListener('change', e => { S.settings.googleSearch = e.target.checked; saveSettings(); Search.gq = ''; Search.gres = []; });
  $('#set-vlang').addEventListener('change', e => { S.settings.voiceLang = e.target.value; saveSettings(); Voice.warned = false; Voice.refreshUI(); Voice.test(); });
  $('#set-vvol').addEventListener('change', e => { S.settings.voiceVol = +e.target.value; saveSettings(); Voice.test(); });
  $('#set-ulang').addEventListener('change', e => { S.settings.uiLang = e.target.value; saveSettings(); applyLanguage(); });
  const ms = $('#set-mestyle');
  if (ms) { ms.value = ME_STYLES[S.settings.meStyle] ? S.settings.meStyle : 'arrow'; ms.addEventListener('change', () => setMeStyle(ms.value)); }
  const ccol = $('#set-carcolor'); if (ccol) ccol.addEventListener('change', () => setCarColor(ccol.value));
  syncMePick();
  const px = $('#btn-poi-extra'); if (px) px.addEventListener('click', () => Poi.download('extra'));
  const pt = $('#btn-poi-tour'); if (pt) pt.addEventListener('click', () => Poi.download('tour'));
  const pu = $('#btn-poi-update'); if (pu) pu.addEventListener('click', () => Poi.updateNow());
  const rp = $('#set-routepref');
  if (rp) { rp.value = S.settings.routePref || 'fastest'; rp.addEventListener('change', () => { S.settings.routePref = rp.value; saveSettings(); }); }
  const rs = $('#set-routesrc');
  if (rs) { rs.value = S.settings.routeSource || 'auto'; rs.addEventListener('change', () => { S.settings.routeSource = rs.value; saveSettings(); }); }
  const rdl = $('#btn-roads-dl');
  if (rdl) {
    const upd = async () => { if (await OfflineRouter.saved()) { rdl.textContent = '✓ شبكة الطرق محفوظة على الجهاز'; rdl.disabled = !!window.AndroidApp; } };
    upd();
    rdl.addEventListener('click', async () => {
      if (navigator.onLine === false && !window.AndroidApp) { UI.toast('يحتاج إنترنت أول مرة'); return; }
      rdl.disabled = true; rdl.textContent = '⏳ جارٍ التحميل…';
      try { await OfflineRouter.load(); UI.toast('✓ شبكة الطرق جاهزة — الحساب يعمل بدون إنترنت'); } catch (e) { UI.toast('تعذّر تحميل شبكة الطرق'); }
      rdl.disabled = false; upd();
    });
  }
  const tl = $('#set-tilt');
  if (tl) { tl.value = String([50, 58, 64].includes(S.settings.tilt) ? S.settings.tilt : 58); tl.addEventListener('change', () => { S.settings.tilt = +tl.value; saveSettings(); View3D.apply(); }); }
  const zp = $('#set-zpace');
  const zb = $('#set-zbias');
  if (zb) { zb.value = String(S.settings.zoomBias || 0); zb.addEventListener('change', () => { S.settings.zoomBias = +zb.value; saveSettings(); if (MapView.zAuto) MapView.zAuto.last = 0; }); }
  if (zp) { zp.value = S.settings.zoomPace || 'normal'; zp.addEventListener('change', () => { S.settings.zoomPace = zp.value; saveSettings(); }); }
  const c3 = $('#set-3d'); if (c3) c3.addEventListener('change', () => { if (c3.checked !== View3D.on()) View3D.toggle(); });
  $('#set-headingup').addEventListener('change', e => {
    S.settings.headingUp = e.target.checked; saveSettings(); syncSettingsForm(); Radar.draw(); MapView.applyBearing(); updateCompass();
  });
  $('#set-btnside').addEventListener('change', e => { S.settings.btnSide = e.target.value; saveSettings(); Fabs.apply(); });
  $('#stack-op').addEventListener('input', e => {
    const k = UI.opTarget, v = +e.target.value; if (!k) return;
    if (k === 'contour') Overlays.setOpacity('contour', v);
    else { S.settings.stackOps = Object.assign({}, S.settings.stackOps, { [k]: v }); if (MapView.overMap && MapView.overMap[k]) MapView.overMap[k].setOpacity(v); }
  });
  $('#stack-op').addEventListener('change', () => saveSettings());
  $('#lo-iv').addEventListener('change', e => Contour.set({ iv: +e.target.value }));
  $('#lo-labels').addEventListener('change', e => Contour.set({ labels: e.target.checked }));
  $('#set-fabz').addEventListener('change', e => { S.settings.fabZ = +e.target.value; saveSettings(); Fabs.apply(); });
  $('#set-fontz').addEventListener('change', e => { S.settings.fontZ = +e.target.value; saveSettings(); Fabs.apply(); });
  $('#set-hidebtns').addEventListener('change', e => { S.settings.hideBtns = e.target.checked; saveSettings(); Fabs.apply(); });
  $('#set-autoradar').addEventListener('change', e => { S.settings.autoRadar = e.target.checked; saveSettings(); });
  $('#set-reroute').addEventListener('change', e => { S.settings.autoReroute = e.target.checked; saveSettings(); });
  $('#set-autozoom').addEventListener('change', e => { S.settings.autoZoom = e.target.checked; saveSettings(); });
  $('#set-jvstyle').addEventListener('change', e => { S.settings.jvStyle = e.target.value; saveSettings(); JView._k = ''; });
  $('#set-guidemin').addEventListener('change', e => { S.settings.guideMin = e.target.checked; saveSettings(); document.body.classList.toggle('ui-keep', !e.target.checked); });
  $('#set-jview').addEventListener('change', e => { S.settings.jview = e.target.checked; saveSettings(); Guide.render(); });
  $('#set-camalert').addEventListener('change', e => { S.settings.camAlert = e.target.checked; saveSettings(); });
  $('#set-camshow').addEventListener('change', e => { S.settings.camShow = e.target.checked; saveSettings(); Cams.draw(); });
  $('#set-snaproads').addEventListener('change', e => { S.settings.snapRoads = e.target.checked; saveSettings(); MapView.navFix && S.pos && MapView.navFix(); });
  $('#set-limahead').addEventListener('change', e => { S.settings.limAhead = e.target.checked; saveSettings(); if (!e.target.checked) LimAhead.hide(); });
  $('#set-speedlimit').addEventListener('change', e => { S.settings.speedLimit = e.target.checked; saveSettings(); SpeedLimit.onPos(S.pos); });
  $('#set-speedwarn').addEventListener('change', e => { S.settings.speedWarn = e.target.checked; saveSettings(); if (e.target.checked) SpeedLimit.beep(); });
  $('#set-speedmargin').addEventListener('change', e => { S.settings.speedMargin = +e.target.value; saveSettings(); });
  $('#set-vengine').addEventListener('change', e => { S.settings.voiceEngine = e.target.value; Voice.netFail = 0; saveSettings(); Voice.refreshUI(); Voice.test(); });
  $('#radio-fab-t').addEventListener('change', e => { S.settings.radioFab = e.target.checked; saveSettings(); syncSettingsForm(); Radio.syncUI(); });
  $('#set-radiofab').addEventListener('change', e => { S.settings.radioFab = e.target.checked; saveSettings(); Radio.syncUI(); });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) setTimeout(floatStatus, 600); });
  const fh = $('#set-floathome'); if (fh) fh.addEventListener('change', e => {
    try { AndroidApp.floatHome(e.target.checked); } catch (x) {}
    floatStatus();
    if (e.target.checked) { let st = ''; try { st = AndroidApp.floatState(); } catch (x) {} if (/nousage/.test(st)) try { AndroidApp.floatUsage(); } catch (x) {} }
  });
  $('#set-float').addEventListener('change', e => {
    if (!window.AndroidApp || !AndroidApp.floatSet) return;
    let r = ''; try { r = AndroidApp.floatSet(e.target.checked); } catch (x) { r = 'err'; }
    setTimeout(floatStatus, 800);
    UI.toast(r === 'on' ? '🫧 الزر العائم يعمل — اضغط زر الشاشة الرئيسية لتراه' : r === 'perm' ? 'فعّل «الظهور فوق التطبيقات الأخرى» لهذا التطبيق ثم ارجع — يظهر الزر تلقائياً' : r === 'usage' ? 'فعّل «الوصول إلى بيانات الاستخدام» لهذا التطبيق ثم ارجع — ليظهر الزر في الشاشة الرئيسية فقط' : r === 'noperm' ? '⚠️ شاشة السيارة لا تفتح صفحة الإذن — افتحها يدوياً: الإعدادات ← التطبيقات ← ملاحة أبو فيصل ← الظهور فوق التطبيقات' : r === 'off' ? 'أُخفي الزر العائم' : '⚠️ تعذّر تشغيل الزر العائم على هذه الشاشة', 6000);
  });
  $('#set-showregions').addEventListener('change', e => { S.settings.showRegions = e.target.checked; saveSettings(); MapView.renderRegions(); });
  $('#set-landmarks').addEventListener('change', e => { S.settings.landmarks = e.target.checked; saveSettings(); Landmarks._k = ''; Landmarks.draw(); });
  $('#set-navtilt').addEventListener('change', e => { S.settings.navTilt = e.target.checked; saveSettings(); if (!e.target.checked && S.nav3d) { S.nav3d = false; View3D.apply(); } else if (e.target.checked && S.target) DriveView.enter(); });
  ['freq', 'name', 'pin', 'turnu', 'turnp'].forEach(k => { const el = $('#radio-' + k); if (el) el.addEventListener('change', () => { S.settings['radio' + k[0].toUpperCase() + k.slice(1)] = el.value.trim(); if (k === 'freq') Radio.remember(el.value.trim()); saveSettings(); Radio.start(); Radio.syncUI(); }); });
  $$('.ptt').forEach(b => Radio.bindPTT(b));
  (() => {
    const m = $('#chat-mic'), i = $('#chat-in');
    if (m) {
      m.addEventListener('pointerdown', e => { e.preventDefault(); try { m.setPointerCapture(e.pointerId); } catch (x) {} Chat.recDown(); });
      ['pointerup', 'pointercancel'].forEach(ev => m.addEventListener(ev, () => Chat.recUp()));
      m.addEventListener('contextmenu', e => e.preventDefault());
    }
    if (i) i.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); Chat.send(); } });
    SOS.sync();
  })();
  $('#ov-op').addEventListener('input', e => Overlays.setOpacity(e.target.dataset.k, +e.target.value));
  $('#set-driveview').addEventListener('change', e => { S.settings.driveView = e.target.checked; saveSettings(); if (!e.target.checked) DriveView.leave(); else if (S.target) DriveView.enter(); });
  // settings sections fold open/closed (one long list was hard to scan)
  $$('#sheet-menu .menu-group > h3:not(.sub-h)').forEach((h, i) => {
    const g = h.parentElement; if (i > 0) g.classList.add('folded');
    h.setAttribute('role', 'button'); h.tabIndex = 0;
    h.addEventListener('click', () => g.classList.toggle('folded'));
  });
  const num = (id, key, min, max) => $(id).addEventListener('change', e => {
    const v = Math.min(max, Math.max(min, parseInt(e.target.value, 10) || DEFAULT_SETTINGS[key]));
    S.settings[key] = v; e.target.value = v; saveSettings();
  });
  num('#set-mindist', 'minDist', 2, 500);
  num('#set-interval', 'interval', 2, 600);
  num('#set-maxacc', 'maxAcc', 5, 500);

  ['#plan-from', '#plan-to'].forEach(id => $(id).addEventListener('change', () => {
    PlanUI.syncCoordFields(); PlanUI.result = null; $('#plan-go').disabled = true; $('#plan-sim').disabled = true; $('#sheet-plan').classList.remove('has-route');
  }));
  // Pasting "lat, lon" / DMS pair / Google Maps link into the latitude field fills both fields.
  $('#wp-lat').addEventListener('change', e => {
    const p = parsePair(e.target.value);
    if (p && /[,،\s°@]/.test(e.target.value.trim())) { $('#wp-lat').value = p.lat.toFixed(6); $('#wp-lon').value = p.lon.toFixed(6); }
  });

  ['#dl-layer', '#dl-zmin', '#dl-zmax'].forEach(id => $(id).addEventListener('change', () => Offline.estimate()));

  // Online / offline badge; return from auto-radar when connectivity is back.
  const net = () => {
    $('#net-badge').hidden = navigator.onLine;
    if (navigator.onLine && S.autoSwitched && MapView.map) {
      setView('map');
      UI.toast('🌐 عاد الاتصال — تم الرجوع للخريطة');
    }
  };
  window.addEventListener('online', net);
  window.addEventListener('offline', net);
  net();

  // Coming back to the foreground: re-acquire wake lock, refresh GPS, save state.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      if (S.settings.wakeLock && S.started) WakeLock.acquire();
      if (S.started && S.pos && Date.now() - S.pos.t > 15000) GPS.restart();
    } else {
      Recorder.persist();       // iOS may kill a hidden page at any time
    }
  });
  window.addEventListener('pagehide', () => Recorder.persist());
}

/* =====================================================================
 * §19 BOOT
 * ===================================================================== */
/** Android app: «تحديث التطبيق الآن» compares with version.json on the GitHub site and,
 *  if newer, downloads just the app files (a few hundred KB — maps are not re-downloaded),
 *  swaps them in and restarts the page. No reinstall needed. */
const ApkUpdate = {
  URL: 'https://hishamads.github.io/desert-king/version.json',
  newer(a, b) {                       // is version a newer than b?
    const x = String(a).replace(/^v/, '').split('.').map(Number), y = String(b).replace(/^v/, '').split('.').map(Number);
    for (let i = 0; i < 3; i++) { if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); }
    return false;
  },
  async remote() {
    const r = await Search.natGet(this.URL + '?u=' + Date.now(), '');      // native request: not served from the app's own copy
    const j = r && r.json; return j && j.v && Array.isArray(j.files) ? j : null;
  },
  /** Fingerprints of the files this app has now (its own version.json). */
  async local() {
    try { const r = await fetch('./version.json?u=' + Date.now(), { cache: 'no-store' }); const j = await r.json(); const m = {}; (j.files || []).forEach(f => { if (f && f.p) m[f.p] = f.h; }); return m; } catch (e) { return {}; }
  },
  async check(manual) {
    if (navigator.onLine === false) { if (manual) UI.toast('يلزم اتصال بالإنترنت للتحديث'); return; }
    if (this.busy) { UI.toast('⏳ التحديث جارٍ…'); return; }
    if (manual) UI.toast('⏳ جارٍ البحث عن تحديث…', 3000);
    let R = null; try { R = await this.remote(); } catch (e) {}
    if (!R) { if (manual) UI.toast('تعذّر الوصول إلى GitHub — حاول لاحقاً'); return; }
    if (await this.apkOffer(R, manual)) return;                // a new car app (APK) comes first: it has the newest files too
    if (!this.newer(R.v, APP_VERSION)) { if (manual) UI.toast(`✓ أنت على آخر إصدار (${APP_VERSION})`); return; }
    // only the files that changed (whole files) — the rest stay as they are
    const mine = await this.local();
    const todo = R.files.filter(f => typeof f === 'object' && f.p && mine[f.p] !== f.h);
    if (!todo.some(f => f.p === 'version.json')) todo.push({ p: 'version.json', s: 2000 });
    const mb = todo.reduce((a, f) => a + (f.s || 0), 0) / 1048576;
    if (!manual) { UI.toast(`⬆️ يوجد إصدار جديد ${R.v} — من ⚙️ الإعدادات «تحديث التطبيق الآن»`, 6000); return; }
    if (S.rec.status !== 'idle' && !confirm('يوجد تسجيل جارٍ (محفوظ تلقائياً). متابعة التحديث؟')) return;
    const big = todo.some(f => f.s > 20 * 1048576);
    if (!confirm(`يوجد إصدار جديد ${R.v} (الحالي ${APP_VERSION}).\nسيُنزَّل ${todo.length} ملف تغيّر فقط — نحو ${mb < 1 ? 'أقل من 1' : Math.round(mb)} ميجا${big ? ' (يشمل بيانات كبيرة — يُفضَّل واي فاي)' : ''}.\n\nتحديث الآن؟ مواقعك المحفوظة باقية.`)) return;
    this.busy = true;
    window.__webUpdProgress = (i, n, doneMB) => {
      const bar = this.bar(); bar.style.display = 'block';
      const pct = mb > 1 && doneMB != null ? Math.min(100, doneMB / mb * 100) : i / n * 100;
      bar.firstElementChild.style.width = Math.round(pct) + '%';
      bar.lastElementChild.textContent = `⬇ تحديث التطبيق إلى ${R.v}: ${i}/${n} ملف${doneMB ? ` · ${doneMB}/${Math.round(mb)} ميجا` : ''}`;
    };
    window.__webUpdDone = async (ok, msg) => {
      this.busy = false; this.bar().style.display = 'none';
      if (!ok) { UI.toast('تعذّر التحديث — حاول لاحقاً', 5000); return; }
      UI.toast(`✓ تم التحديث إلى ${R.v} — إعادة التشغيل…`, 3000);
      try {                                  // drop the old cached copy, then restart with the new files
        if ('serviceWorker' in navigator) { const regs = await navigator.serviceWorker.getRegistrations(); await Promise.all(regs.map(r => r.unregister())); }
        if ('caches' in window) { const keys = await caches.keys(); await Promise.all(keys.filter(k => k.startsWith('desertnav-shell-') || k === 'desertnav-cdn-v1').map(k => caches.delete(k))); }
      } catch (e) {}
      setTimeout(() => location.replace(location.pathname + '?u=' + Date.now()), 900);
    };
    window.__webUpdProgress(0, todo.length, 0);
    // one line per file: path [TAB parts joined with |] — version.json last, so a broken download leaves the old one
    const lines = todo.filter(f => f.p !== 'version.json').map(f => f.p + (f.parts ? '\t' + f.parts.join('|') : '')).concat(['version.json']);
    AndroidApp.webUpdate(lines.join('\n'), R.v);
  },
  /** New APK on GitHub (version.json → apk {v, url, s}): download it inside the app and open
   *  Android's installer — no browser, no file manager. Returns true when it was offered. */
  /** Latest GitHub release that carries an .apk (its version from the file name / tag). */
  async release() {
    const r = await Search.natGet('https://api.github.com/repos/hishamads/desert-king/releases?per_page=5&u=' + Date.now(), '');
    const list = r && r.json; if (!Array.isArray(list)) return null;
    for (const rel of list) {
      if (rel.draft) continue;
      const as = (rel.assets || []).find(x => /\.apk$/i.test(x.name || ''));
      const m = as && ((as.name.match(/(\d+\.\d+\.\d+)/) || [])[1] || (String(rel.tag_name).match(/(\d+\.\d+\.\d+)/) || [])[1]);
      if (m) return { v: m, url: as.browser_download_url, s: as.size };
    }
    return null;
  },
  async apkOffer(R, manual) {
    let a = R.apk, cur = '';
    if (!a && window.AndroidApp && AndroidApp.updateApk) { try { a = await this.release(); } catch (e) {} }
    try { cur = AndroidApp.appVersion ? AndroidApp.appVersion() : ''; } catch (e) {}
    if (!a || !a.v || !a.url || !AndroidApp.updateApk || !cur || !this.newer(a.v, cur)) return false;
    const mb = Math.round((a.s || 0) / 1048576);
    if (!manual) { UI.toast(`📦 يوجد تطبيق سيارة جديد ${a.v} — من ⚙️ الإعدادات «تحديث التطبيق الآن»`, 7000); return true; }
    if (!confirm(`📦 يوجد إصدار جديد من تطبيق السيارة ${a.v} (المثبّت ${cur}).\nحجمه نحو ${mb || 300} ميجا — يُفضَّل واي فاي.\n\nبعد التنزيل تظهر شاشة التثبيت: اضغط «تثبيت». مواقعك وإعداداتك باقية.\n\nتنزيل الآن؟`)) return true;
    this.busy = true;
    window.__updProgress = (pct, done, total) => {
      const bar = this.bar(); bar.style.display = 'block';
      bar.firstElementChild.style.width = Math.max(0, pct) + '%';
      bar.lastElementChild.textContent = `⬇ تطبيق السيارة ${a.v}: ${pct >= 0 ? pct + '% · ' : ''}${done}/${total || mb} ميجا`;
    };
    window.__updDone = (ok, msg) => {
      this.busy = false; this.bar().style.display = 'none';
      if (!ok) { UI.toast('تعذّر تنزيل التحديث — تأكد من الإنترنت وحاول مرة أخرى', 6000); return; }
      UI.toast(msg === 'allow' ? 'اسمح للتطبيق بـ«تثبيت التطبيقات» ثم ارجع واضغط «تحديث التطبيق الآن» مرة أخرى — الملف نُزِّل ولن يُعاد تنزيله' : '📦 اضغط «تثبيت» في الشاشة التي ظهرت', 9000);
    };
    // already downloaded earlier (e.g. stopped at the «allow» step)? install it straight away
    try { if (AndroidApp.installDownloaded && localStorage.getItem('apkGot') === a.v && AndroidApp.installDownloaded()) { this.busy = false; return true; } } catch (e) {}
    const done0 = window.__updDone;
    window.__updDone = (ok, msg) => { if (ok) try { localStorage.setItem('apkGot', a.v); } catch (e) {} done0(ok, msg); };
    window.__updProgress(0, 0, mb);
    AndroidApp.updateApk(a.url);
    return true;
  },
  bar() {
    let b = document.getElementById('upd-bar');
    if (!b) { b = document.createElement('div'); b.id = 'upd-bar'; b.innerHTML = '<i></i><span></span>'; document.body.appendChild(b); }
    return b;
  },
  /** Once a day, quietly: tell about a new version (nothing is downloaded without asking). */
  auto() {
    if (!(window.AndroidApp && AndroidApp.webUpdate)) return;
    let last = 0; try { last = +localStorage.getItem('apkCheckAt') || 0; } catch (e) {}
    if (Date.now() - last < 864e5) return;
    try { localStorage.setItem('apkCheckAt', String(Date.now())); } catch (e) {}
    setTimeout(() => this.check(false), 15000);
  }
};

/** «تحديث التطبيق الآن»: drop the cached copy of the app (NOT the saved
 * places, tracks, downloaded maps or imagery) and reload the newest version. */
async function forceUpdate() {
  if (navigator.onLine === false) { UI.toast('يلزم اتصال بالإنترنت للتحديث'); return; }
  if (S.rec.status !== 'idle' && !confirm('يوجد تسجيل جارٍ (محفوظ تلقائياً). متابعة التحديث؟')) return;
  UI.toast('⏳ جارٍ التحديث…', 6000);
  try {
    if ('serviceWorker' in navigator) {
      const regs = await navigator.serviceWorker.getRegistrations();
      await Promise.all(regs.map(r => r.unregister()));
    }
    if ('caches' in window) {
      const keys = await caches.keys();
      await Promise.all(keys.filter(k => k.startsWith('desertnav-shell-') || k === 'desertnav-cdn-v1').map(k => caches.delete(k)));
    }
  } catch (e) { /* reload anyway */ }
  location.replace(location.pathname + '?u=' + Date.now());
}

async function registerSW() {
  if (!('serviceWorker' in navigator)) return;
  try {
    const reg = await navigator.serviceWorker.register('sw.js');
    // Look for a new version every time the app comes back to the foreground
    // (iOS keeps Home-Screen apps in memory, so a cold start can be rare).
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') reg.update().catch(() => {});
    });
    setInterval(() => reg.update().catch(() => {}), 30 * 60 * 1000);

    // When the new version takes over: reload now if nothing is running,
    // otherwise wait until recording/guidance stop (their state is saved anyway).
    let hadController = !!navigator.serviceWorker.controller;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!hadController) { hadController = true; return; }       // first install, not an update
      const busy = () => S.rec.status !== 'idle' || !!S.target;
      if (!busy()) { location.reload(); return; }
      UI.toast('⬆ يوجد تحديث جديد — سيُطبَّق عند انتهاء التسجيل أو الملاحة', 6000);
      const t = setInterval(() => { if (!busy()) { clearInterval(t); location.reload(); } }, 5000);
    });
  } catch (e) {
    console.warn('SW registration failed', e);
  }
}

/* Small safety copy of the saved places in localStorage, so they can be
 * restored if the IndexedDB database is ever emptied or unavailable. */
const WP_BACKUP_KEY = 'dn_backup_waypoints';
let _wpBackupT = null;
function scheduleWpBackup() {
  clearTimeout(_wpBackupT);
  _wpBackupT = setTimeout(() => {
    try { localStorage.setItem(WP_BACKUP_KEY, JSON.stringify(S.waypoints.map(({ photo, ...r }) => r))); } catch (e) {}
  }, 300);
}

async function restoreWpBackup() {
  let bak = [];
  try { bak = JSON.parse(localStorage.getItem(WP_BACKUP_KEY) || '[]'); } catch (e) {}
  if (!Array.isArray(bak) || !bak.length) return 0;
  for (const w of bak) { await Store.put('waypoints', w).catch(() => {}); }
  S.waypoints = bak;
  return bak.length;
}

async function boot() {
  await Store.open();

  // Load persisted data.
  const saved = await Store.kvGet('settings', null).catch(() => null);
  if (saved) S.settings = { ...DEFAULT_SETTINGS, ...saved };
  if (!S.settings.layerV3) { S.settings.layer = 'vec'; S.settings.layerV3 = 1; saveSettings(); }     // v3.54: the graphic map became the default, once for everybody
  if (!S.settings.meStylePicked) S.settings.meStyle = 'arrow';      // the arrow, unless you picked another shape yourself
  // Safe start: if the last start never finished (the page crashed, e.g. out of memory on an
  // iPhone) or the address has ?safe, start without 3D and country maps, and say so.
  let crashed = false;
  try { crashed = /[?&]safe/.test(location.search) || (+localStorage.getItem('bootAt') > 0 && Date.now() - +localStorage.getItem('bootAt') < 120000); localStorage.setItem('bootAt', String(Date.now())); } catch (e) {}
  setTimeout(() => { try { localStorage.removeItem('bootAt'); } catch (e) {} }, 20000);
  window.SAFE_MODE = crashed;
  if (S.view === 'radar') S.view = 'map';
  if (!S.settings.noRadarSet) { S.settings.autoRadar = false; S.settings.noRadarSet = 1; if (S.view === 'radar') S.view = 'map'; saveSettings(); }   // v3.34.2: vector map, never the radar by itself
  if (!S.settings.nav2dSet) { S.settings.navTilt = false; S.settings.view3d = false; S.settings.nav2dSet = 1; saveSettings(); }   // v3.26: guidance in 2D by default
  if (crashed) {
    S.settings.view3d = false;
    setTimeout(() => UI.toast('⚠️ تعطّل التطبيق في المرة السابقة — بدأ الآن بوضع آمن: أُوقف العرض ثلاثي الأبعاد، وأُوقفت خرائط الدول مؤقتاً', 8000), 1500);
  }
  LG.setUI(S.settings.uiLang);
  Voice.init();
  {   // three independent reads at once instead of one after another (each is a database round trip)
    const [trk, wps, rgs] = await Promise.all([Store.getAll('tracks').catch(() => []), Store.getAll('waypoints').catch(() => []), Store.kvGet('regions', []).catch(() => [])]);
    S.tracks = trk; S.waypoints = wps; S.regions = rgs || [];
  }
  if (!S.waypoints.length) {
    const n = await restoreWpBackup();
    if (n) setTimeout(() => UI.toast(`✔ تمت استعادة ${n} موقع من النسخة الاحتياطية`), 1500);
  } else scheduleWpBackup();
  try { await CampClean.run(); } catch (e) {}
  await Recorder.restore();

  Waypoints.initForm();
  Radar.init();
  const mapOk = MapView.init();
  if (mapOk) try { OneWayArrows.init(); } catch (e) {}
  if (mapOk) try { Cams.init(); } catch (e) {}
  if (mapOk) try { GuideUI.init(); } catch (e) {}
  setTimeout(() => { try { Night.init(); } catch (e) {} }, 200);
  setTimeout(() => { try { View3D.apply(); } catch (e) {} }, 300);
  setTimeout(async () => {
    try { if (!window.SAFE_MODE) await Packs.init(); } catch (e) {}
    try { await Fuel.init(); Fuel.refreshUI(); } catch (e) {}
    try { if (Object.keys(Packs.installed).length && S.settings.layer === 'vec' && MapView.map) MapView.setVectorLayer(true); } catch (e) {}
  }, 500);
  bindUI();
  syncSettingsForm(); Fabs.init();
  setView(mapOk ? 'map' : 'radar', !mapOk);
  if (!mapOk) UI.toast('بدون خرائط: مكتبة الخرائط غير متوفرة دون اتصال (افتح التطبيق مرة مع الإنترنت)', 5000);
  MapView.renderAll();
  Recorder.refreshUI();
  setFollow(true);

  // Restore the last computed route and any route being navigated (iOS may have killed the page).
  $('#guide').hidden = true;
  S.lastPlan = await Store.kvGet('lastPlan', null).catch(() => null);
  const activePlan = await Store.kvGet('activePlan', null).catch(() => null);
  if (activePlan && activePlan.pts) Guide.setPlan(activePlan, true);

  // 1-second tick for the recording clock.
  setInterval(() => { if (S.rec.status !== 'idle') Recorder.refreshUI(); }, 1000);

  $('#app-version').textContent = `الإصدار ${APP_VERSION} · ${Store.useLS ? 'localStorage' : 'IndexedDB'} · الشاشة ${innerWidth}×${innerHeight} (${screen.width}×${screen.height} ×${(devicePixelRatio||1).toFixed(2)})${window.AndroidApp && AndroidApp.diag ? ' · ' + AndroidApp.diag() : ''}`;
  if (!window.isSecureContext) $('#start-hint').textContent = '⚠️ الصفحة ليست عبر HTTPS — لن يعمل GPS ولا العمل دون اتصال.';

  { const sv = $('#start-ver');               // version on the opening screen
    if (sv) { let av = ''; try { av = window.AndroidApp && AndroidApp.appVersion ? AndroidApp.appVersion() : ''; } catch (e) {}
      sv.textContent = 'الإصدار ' + APP_VERSION + (av && av !== APP_VERSION ? ' (التطبيق ' + av + ')' : '') + (window.AndroidApp ? ' · أندرويد' : ''); } }
  { const sv = $('#start-ver');               // newest version on GitHub, next to the installed one
    if (sv && navigator.onLine !== false) fetch(ApkUpdate.URL + '?u=' + Date.now(), { cache: 'no-store' }).then(r => r.json()).then(j => {
      if (!j || !j.v) return; const nw = ApkUpdate.newer(j.v, APP_VERSION);
      sv.textContent += nw ? ` · ⬆ يوجد إصدار أحدث ${j.v} (أغلق التطبيق وافتحه)` : ` · ✓ آخر إصدار`;
      const av2 = $('#app-version'); if (av2) av2.textContent += ` · آخر إصدار على GitHub: ${j.v}`;
    }).catch(() => {}); }
  registerSW();
  if (window.AndroidApp) document.body.classList.add('apk');
  setTimeout(() => {          // network things wait until the map is on screen — they never delay the first paint
    try { ApkUpdate.auto(); } catch (e) {}
    try { Share.start(); } catch (e) {}
    try { Radio.start(); } catch (e) {}
  }, 900);
  Quick.render(); try { Chat.mark(); } catch (e) {}
  FabFit.init();
  Vector.refreshUI();

  // Safari sometimes drops the map canvases (memory pressure → white screen). Look again when the app comes back,
  // and every few seconds while it is open; if the map has no tiles at all, rebuild the layer (at most once every 20 s).
  const Heal = {
    last: 0,
    tiles() { return document.querySelectorAll('.leaflet-tile-pane canvas, .leaflet-tile-pane img').length; },
    check(why) {
      try {
        const m = MapView.map; if (!m || S.view !== 'map' || document.visibilityState !== 'visible') return;
        m.invalidateSize(false);
        if (this.tiles() > 0 || Date.now() - this.last < 20000) return;
        if (navigator.onLine === false && !(MapView.vec || Vector.hasData)) return;       // nothing could be drawn anyway
        this.last = Date.now();
        if (S.settings.layer === 'vec' || MapView.vec) MapView.setVectorLayer(true, MapView.standIn); else MapView.setLayer(S.settings.layer, true, true);
      } catch (e) {}
    }
  };
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') setTimeout(() => Heal.check('vis'), 1200); });
  addEventListener('pageshow', () => setTimeout(() => Heal.check('show'), 1200));
  setInterval(() => Heal.check('tick'), 6000);

  // Back online: put the chosen map back if a stand-in was on screen (saved graphic map for streets, or photos for the graphic map).
  addEventListener('online', () => { try {
    if (!MapView.map) return;
    if (S.settings.layer === 'vec' && !MapView.vec) MapView.setVectorLayer(true);
    else if (S.settings.layer !== 'vec' && MapView.vec && MapView.standIn) MapView.setLayer(S.settings.layer, true);
  } catch (e) {} });

  // Installed app, started before: open straight onto the map (no start screen).
  try {
    const standalone = (window.matchMedia && matchMedia('(display-mode: standalone)').matches) || navigator.standalone === true;
    if (standalone && localStorage.getItem('dk_started') === '1' && S.settings.fastStart !== false && !window.SAFE_MODE && !S.started && !/[?&]slow/.test(location.search)) Actions.fastStart();
  } catch (e) {}

  // First run (or storage was wiped): add the bundled camping sites automatically.
  if (!(await Store.kvGet('sitesLoaded', false).catch(() => false))) {
    if (await GPX.loadBundled(true)) Store.kvSet('sitesLoaded', true).catch(() => {});
  }
}

document.addEventListener('DOMContentLoaded', boot);
