'use strict';
/* Sklad – mobilní apka pro katalogizaci zboží (frontend). Backend: Google Apps Script. */

const $ = (s, r = document) => r.querySelector(s);

function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === false || v === null || v === undefined) continue;
      if (k === 'class') el.className = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (v === true) el.setAttribute(k, '');
      else el.setAttribute(k, v);
    }
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid === null || kid === undefined || kid === false) continue;
    el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  return el;
}

const CZ = new Intl.Collator('cs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const debounce = (fn, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };
const crateLabel = (n) => 'H' + n;
const crateNums = () => S.crates.map((c) => c.n);
const crateInfo = (n) => S.crates.find((c) => c.n === n) || { n, name: '', note: '' };

/* ---------------- konfigurace a stav ---------------- */

const LS_CFG = 'sklad_cfg';
const LS_STATE = 'sklad_state';
const LS_CRATE = 'sklad_last_crate';
const LS_FILTER = 'sklad_filter_type';
const LS_LISTMODE = 'sklad_list_mode';
const lsGet = (k) => { try { return JSON.parse(localStorage.getItem(k)); } catch (e) { return null; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* plné úložiště */ } };

function normState(st) {
  st = st || {};
  return {
    items: (st.items || []).map((it) => Object.assign({ mat: '', note: '', crates: {}, dmg: [] }, it)),
    types: (st.types || []).map((t) => (typeof t === 'string' ? t : t && t.typ)).filter(Boolean),
    sizes: st.sizes || [],
    mats: st.mats || [],
    maxCrate: st.maxCrate || 32,
    crates: (st.crates && st.crates.length ? st.crates : Array.from({ length: st.maxCrate || 32 }, (_, i) => ({ n: i + 1 })))
      .map((c) => ({ n: Number(c.n), name: c.name || '', note: c.note || '' })).sort((a, b) => a.n - b.n),
    packs: (st.packs || []).map((p) => ({ name: p.name, dim: p.dim || '', qty: Number(p.qty) || 0, min: Number(p.min) || 0 })),
    listings: (st.listings || []).map((l) => ({ id: l.id, ean: l.ean, who: l.who || '', where: l.where || '', date: l.date || '', qty: Number(l.qty) || 0 })),
    whos: st.whos || [],
    wheres: st.wheres || []
  };
}

let cfg = lsGet(LS_CFG);
let S = normState(lsGet(LS_STATE));
let view = 'scan';
let mode = 1;                 // +1 příjem, -1 výdej
let busy = 0;                 // běžící požadavky
let overlays = 0;             // otevřené bottom sheety
let paused = false;           // skener pozastaven (zpracování kódu)
let lastCode = '', lastCodeAt = 0;
let batch = null;             // režim bedýnky: { crate, count, stack }
let pendingQty = 0;           // počet kusů předaný průvodci (režim bedýnky)
let listMode = ['crates', 'listed'].includes(localStorage.getItem(LS_LISTMODE)) ? localStorage.getItem(LS_LISTMODE) : 'items';
let filterTyp = localStorage.getItem(LS_FILTER) || '';
let lastLoad = 0;
const dmgThumbs = {};         // id fotky poškození -> dataURL (čerstvě pořízené)
const MAX_DMG = 5;
const thumbs4 = {};           // ean -> dataURL čerstvé fotky materiálu (štítku)
const thumbs3 = {};           // ean -> dataURL čerstvé fotky vnitřku
const thumbs2 = {};           // ean -> dataURL čerstvé fotky zezadu
const thumbs = {};            // ean -> dataURL čerstvě pořízené fotky (jen v paměti)

function parseHashCfg() {
  if (!location.hash || location.hash.length < 3) return;
  const p = new URLSearchParams(location.hash.slice(1));
  const u = p.get('u'), pin = p.get('p');
  if (u && pin && /^https:\/\/script\.google\.com\//.test(u)) {
    cfg = { url: u, pin };
    lsSet(LS_CFG, cfg);
  }
  history.replaceState(null, '', location.pathname + location.search);
}

function persist() {
  lsSet(LS_STATE, {
    items: S.items.map(({ _hay, ...r }) => r),
    types: S.types, sizes: S.sizes, mats: S.mats, maxCrate: S.maxCrate, crates: S.crates, packs: S.packs
  });
}

/* ---------------- API ---------------- */

async function rawApi(action, data) {
  if (!cfg) throw new Error('Apka není připojená.');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 60000);
  setBusy(1);
  try {
    let res;
    try {
      // text/plain => "jednoduchý" požadavek bez CORS preflightu (Apps Script ho nezvládá)
      res = await fetch(cfg.url, { method: 'POST', body: JSON.stringify(Object.assign({}, data, { action, pin: cfg.pin })), signal: ctrl.signal });
    } catch (e) {
      throw new Error(e.name === 'AbortError' ? 'Server neodpověděl včas.' : 'Nelze se připojit. Jsi online?');
    }
    let json;
    try { json = await res.json(); } catch (e) { throw new Error('Neplatná odpověď serveru. Zkontroluj adresu a nasazení skriptu.'); }
    if (!json.ok) {
      const err = new Error(json.error || 'Chyba serveru.');
      err.code = json.code;
      throw err;
    }
    return json;
  } finally {
    clearTimeout(timer);
    setBusy(-1);
  }
}

// Běžné volání čeká, až doběhnou zápisy na pozadí (aby se nepředbíhaly).
async function api(action, data) {
  await opQueue;
  return rawApi(action, data);
}

/* ---------------- zápisy na pozadí (okamžitá odezva) ---------------- */

let opQueue = Promise.resolve();
let opPending = 0;

function updateSync() {
  const el = $('#syncpill');
  if (!el) return;
  el.hidden = opPending === 0;
  el.textContent = '⏳ Ukládám… (' + opPending + ')';
}

function newRid() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 10); }

// Zápisy jdou na server jeden po druhém. Při výpadku sítě se opakují (server díky rid nic neprovede dvakrát).
function enqueue(action, data) {
  opPending++; updateSync();
  const payload = Object.assign({}, data, { rid: newRid() });
  const job = opQueue.then(async () => {
    for (let attempt = 0; ; attempt++) {
      try { return await rawApi(action, payload); } catch (e) {
        if (e.code || attempt >= 4) throw e;           // odpověď serveru (chyba) se neopakuje
        await sleep(1500 * (attempt + 1));
      }
    }
  });
  const done = job.finally(() => { opPending--; updateSync(); });
  opQueue = done.catch(() => {});
  return done;
}

// po chybě zápisu se načte skutečný stav ze serveru, aby se apka nerozešla s tabulkou
function resync() { opQueue = opQueue.then(() => loadState(true, true)).catch(() => {}); }
function opFail(e) { handleError(e); resync(); }
// odpověď serveru se zapíše do apky jen tehdy, když už nečekají další změny (jinak by přepsala novější stav)
function settle(item) { if (opPending === 0 && item) upsertItem(item); }
function settlePacks(list) {
  if (opPending !== 0 || !list) return;
  S.packs = normState({ packs: list }).packs;
  persist();
  if (view === 'packs') renderPacks();
}
window.addEventListener('beforeunload', (e) => { if (opPending > 0) { e.preventDefault(); e.returnValue = ''; } });

// místní (okamžitá) změna zboží
function applyLocal(ean, delta, crate, qty) {
  const base = S.items.find((x) => x.ean === ean);
  if (!base) return null;
  const it = Object.assign({}, base, { crates: Object.assign({}, base.crates) });
  qty = qty || 1;
  it.ks = Math.max(0, it.ks + delta * qty);
  if (crate) it.crates[crate] = Math.max(0, (it.crates[crate] || 0) + delta * qty);
  return upsertItem(it);
}

function applyMove(ean, from, to, qty) {
  const base = S.items.find((x) => x.ean === ean);
  if (!base) return null;
  const it = Object.assign({}, base, { crates: Object.assign({}, base.crates) });
  if (from) it.crates[from] = Math.max(0, (it.crates[from] || 0) - qty);
  if (to) it.crates[to] = (it.crates[to] || 0) + qty;
  return upsertItem(it);
}

function packDelta(name, d) {
  const p = S.packs.find((x) => x.name === name);
  if (p) { p.qty = Math.max(0, p.qty + d); persist(); if (view === 'packs') renderPacks(); }
}

// podobné zboží podle kódu (stejný kód bez posledních dvou číslic), stejně jako na serveru
function localSimilar(ean) {
  if (!/^\d{8,14}$/.test(ean)) return [];
  const prefix = ean.slice(0, ean.length - 2);
  return S.items.filter((it) => it.ean !== ean && it.ean.length === ean.length && /^\d+$/.test(it.ean) && it.ean.indexOf(prefix) === 0);
}

function setBusy(d) {
  busy += d;
  $('#loadbar').hidden = busy <= 0;
}

function handleError(e) {
  if (e && e.code === 'AUTH') {
    cfg = Object.assign({}, cfg, { pin: '' });
    lsSet(LS_CFG, cfg);
    toast('Špatné heslo. Zadej ho znovu v Nastavení.', true);
    showView('settings');
    return;
  }
  toast((e && e.message) || 'Něco se nepovedlo.', true);
}

async function loadState(silent, force) {
  if (!force && silent && opPending > 0) return false;
  try {
    const r = force ? await rawApi('state') : await api('state');
    S = normState(r.state);
    lastLoad = Date.now();
    persist();
    renderList();
    if (view === 'packs') renderPacks();
    return true;
  } catch (e) {
    if (!silent || e.code === 'AUTH') handleError(e);
    else toast('Aktuální data se nepodařilo načíst, zobrazuji uložená.', true);
    return false;
  }
}

// tichá obnova dat (např. když mezitím zakládal zboží druhý telefon)
function refreshIfStale() {
  if (cfg && cfg.pin && Date.now() - lastLoad > 30000 && busy === 0) loadState(true);
}

/* ---------------- pomocné funkce ---------------- */

let toastTimer;
function toast(msg, isErr) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = 'toast' + (isErr ? ' err' : '');
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, isErr ? 4500 : 2200);
}

function thumbUrl(it, size) {
  if (thumbs[it.ean]) return thumbs[it.ean];
  if (it.foto) return 'https://drive.google.com/thumbnail?id=' + encodeURIComponent(it.foto) + '&sz=w' + (size || 240);
  return '';
}

function thumbUrl2(it, size) {
  if (thumbs2[it.ean]) return thumbs2[it.ean];
  if (it.foto2) return 'https://drive.google.com/thumbnail?id=' + encodeURIComponent(it.foto2) + '&sz=w' + (size || 240);
  return '';
}

function thumbUrl3(it, size) {
  if (thumbs3[it.ean]) return thumbs3[it.ean];
  if (it.foto3) return 'https://drive.google.com/thumbnail?id=' + encodeURIComponent(it.foto3) + '&sz=w' + (size || 240);
  return '';
}

function thumbDmg(id, size) {
  if (dmgThumbs[id]) return dmgThumbs[id];
  if (id && !String(id).startsWith('tmp')) return 'https://drive.google.com/thumbnail?id=' + encodeURIComponent(id) + '&sz=w' + (size || 240);
  return '';
}

function thumbUrl4(it, size) {
  if (thumbs4[it.ean]) return thumbs4[it.ean];
  if (it.foto4) return 'https://drive.google.com/thumbnail?id=' + encodeURIComponent(it.foto4) + '&sz=w' + (size || 240);
  return '';
}

function thumbEl(it, size) {
  const url = thumbUrl(it, size);
  const box = h('div', { class: 'thumb' });
  if (url) {
    const img = h('img', { src: url, alt: '', loading: 'lazy', decoding: 'async', referrerpolicy: 'no-referrer' });
    img.addEventListener('error', () => { img.remove(); box.textContent = '🖼️'; });
    box.append(img);
  } else {
    box.textContent = '🖼️';
  }
  return box;
}

const itemName = (it) => it.typ + ' · ' + it.barva;
const cratesOf = (it) => Object.keys(it.crates || {}).map(Number).filter((c) => it.crates[c] > 0).sort((a, b) => a - b);
const cratesSum = (it) => cratesOf(it).reduce((a, c) => a + it.crates[c], 0);
const cratesText = (it) => cratesOf(it).map((c) => crateLabel(c) + '×' + it.crates[c]).join(' ');
const listingsOf = (ean) => S.listings.filter((l) => l.ean === ean);
const exposedSum = (ean) => listingsOf(ean).reduce((a, l) => a + l.qty, 0);
const czDate = (d) => { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(d || ''); return m ? Number(m[3]) + '. ' + Number(m[2]) + '. ' + m[1] : (d || ''); };
// jedna řádka do přehledu: „📣 2 ks · Vinted (Hnilda); 1 ks · Bazoš (Jana)“
const listingsText = (ean) => { const l = listingsOf(ean); return l.length ? '📣 ' + l.map((x) => x.qty + ' ks · ' + x.where + ' (' + x.who + ')').join('; ') : ''; };
function warnExposed(it) {
  const ex = exposedSum(it.ean);
  if (ex > it.ks) toast('Pozor: skladem je ' + it.ks + ' ks, ale vystaveno je ' + ex + ' ks. Sundej vystavení v detailu zboží.', true);
}
const subText = (it) => [it.mat, cratesText(it), it.ean].filter(Boolean).join(' · ');

function upsertItem(it) {
  const i = S.items.findIndex((x) => x.ean === it.ean);
  const merged = Object.assign({ mat: '', note: '', crates: {}, dmg: [] }, i >= 0 ? S.items[i] : {}, it);
  merged._hay = undefined;
  if (i >= 0) S.items[i] = merged; else S.items.push(merged);
  persist();
  renderList();
  return merged;
}

function removeItem(ean) {
  S.items = S.items.filter((x) => x.ean !== ean);
  persist();
  renderList();
}

function sizeIdx(v) { const i = S.sizes.indexOf(v); return i < 0 ? 999 : i; }

function sortedItems(list) {
  return list.slice().sort((a, b) =>
    CZ.compare(a.typ, b.typ) || CZ.compare(a.barva, b.barva) || sizeIdx(a.velikost) - sizeIdx(b.velikost) || (a.ean < b.ean ? -1 : a.ean > b.ean ? 1 : 0));
}

function matches(it, words) {
  if (!words.length) return true;
  if (!it._hay) it._hay = [it.typ, it.mat, it.barva, it.velikost, it.ean, it.note, cratesOf(it).map(crateLabel).join(' ')].join(' ').toLowerCase();
  for (let i = 0; i < words.length; i++) if (!it._hay.includes(words[i])) return false;
  return true;
}
const queryWords = (q) => String(q || '').toLowerCase().split(/\s+/).filter(Boolean);

/* ---------------- fotka ve velkém ---------------- */

function openPhoto(it, which) {
  const urls = [thumbUrl(it, 1600), thumbUrl2(it, 1600), thumbUrl3(it, 1600), thumbUrl4(it, 1600)];
  const names = ['zepředu', 'zezadu', 'vnitřek', 'materiál'];
  const idx = [0, 1, 2, 3].filter((i) => urls[i]);
  if (!idx.length) return;
  const start = Math.max(0, idx.indexOf(which));
  openGallery(idx.map((i) => urls[i]), idx.map((i) => names[i]), itemName(it) + ' · vel. ' + it.velikost, start);
}

// celoobrazovkové zobrazení fotek; při více fotkách jsou nahoře záložky
function openGallery(urls, names, title, start) {
  if (!urls.length) return;
  let cur = start || 0;
  overlays++;
  let closed = false;
  const close = () => { if (closed) return; closed = true; box.remove(); overlays--; kickScanner(); };
  const img = h('img', { src: urls[cur], alt: '', referrerpolicy: 'no-referrer' });
  img.addEventListener('error', () => { close(); toast('Fotku se nepodařilo načíst.', true); });
  const hint = h('div', { class: 'lb-hint' });
  const tabs = h('div', { class: 'lb-tabs' });
  const show = () => {
    img.src = urls[cur];
    hint.textContent = title + (urls.length > 1 ? ' · ' + names[cur] : '') + ' · dvěma prsty zvětšíš';
    tabs.querySelectorAll('button').forEach((b, i) => b.classList.toggle('on', i === cur));
  };
  if (urls.length > 1) {
    urls.forEach((u, i) => tabs.append(h('button', { type: 'button', onclick: () => { cur = i; show(); } }, names[i].charAt(0).toUpperCase() + names[i].slice(1))));
  }
  const box = h('div', { class: 'lightbox', onclick: (e) => { if (e.target === box) close(); } },
    img, tabs,
    h('button', { class: 'lb-close', type: 'button', 'aria-label': 'Zavřít', onclick: close }, '✕'),
    hint);
  show();
  $('#sheets').append(box);
}

/* ---------------- bottom sheets ---------------- */

function openSheet(content, opts) {
  opts = opts || {};
  const sheet = h('div', { class: 'sheet', role: 'dialog' }, content);
  const backdrop = h('div', { class: 'backdrop' }, sheet);
  let closed = false;
  const api_ = {
    el: sheet,
    close(runCb) {
      if (closed) return;
      closed = true;
      backdrop.remove();
      overlays--;
      if (runCb !== false && opts.onClose) opts.onClose();
      kickScanner();
    },
    replace(newContent) { sheet.replaceChildren(...[].concat(newContent).flat(Infinity).filter(Boolean)); sheet.scrollTop = 0; }
  };
  backdrop.addEventListener('pointerdown', (e) => { if (e.target === backdrop && !opts.sticky) api_.close(); });
  $('#sheets').append(backdrop);
  overlays++;
  return api_;
}

/* ---------------- skener ---------------- */

let stream = null, track = null, detector = null, zxReader = null, loopRun = 0, camStarting = false, torchOn = false;
let engine = '';
const WANTED = ['ean_13', 'ean_8', 'upc_a', 'upc_e', 'code_128', 'code_39', 'itf'];
const roiCanvas = document.createElement('canvas');

function camMsg(text) {
  const m = $('#cam-msg');
  m.textContent = text || '';
  m.hidden = !text;
}

// Kamera běží jen po klepnutí na „Spustit sken“ a po chvíli bez skenování se sama vypne (šetří baterii i zahřívání).
let camEnabled = false;
let lastActivity = 0;
const IDLE_MS = 15000, IDLE_BATCH_MS = 30000;

function scannerShouldRun() {
  return camEnabled && view === 'scan' && overlays === 0 && !document.hidden && cfg && cfg.pin;
}

function updateCamUI() {
  const b = $('#cam-start');
  if (b) b.hidden = !!stream || camStarting || view !== 'scan' || !cfg || !cfg.pin;
}

function kickScanner() {
  if (view !== 'scan' || document.hidden) camEnabled = false;   // po odchodu ze skeneru je nutné kameru znovu spustit
  if (scannerShouldRun()) { lastActivity = Date.now(); startCamera(); } else stopCamera();
  updateCamUI();
}

function idleStop() {
  camEnabled = false;
  stopCamera();
  updateCamUI();
  toast('Kamera se vypnula (nečinnost). Klepni na Spustit sken.');
}

// Čte se jen oblast uvnitř rámečku na obrazovce (méně pixelů = rychlejší, a nečtou se sousední štítky v bedně).
// Rámeček: .frame { inset: 22% 10% } uvnitř boxu s object-fit: cover.
function roiRect(video) {
  const vw = video.videoWidth, vh = video.videoHeight;
  const box = video.parentElement;
  const A = box.clientWidth / box.clientHeight, V = vw / vh;
  let fw = 1, fh = 1;
  if (V > A) fw = A / V; else fh = V / A;
  return {
    x: vw * (1 - fw) / 2 + 0.10 * fw * vw,
    y: vh * (1 - fh) / 2 + 0.22 * fh * vh,
    w: 0.80 * fw * vw,
    hh: 0.56 * fh * vh
  };
}

function grabRoi(video) {
  const r = roiRect(video);
  const sc = Math.min(1, 960 / r.w);
  roiCanvas.width = Math.max(1, Math.round(r.w * sc));
  roiCanvas.height = Math.max(1, Math.round(r.hh * sc));
  const ctx = roiCanvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(video, r.x, r.y, r.w, r.hh, 0, 0, roiCanvas.width, roiCanvas.height);
  return roiCanvas;
}

function initZx() {
  if (!window.ZXing) throw new Error('Skener kódů není v tomto prohlížeči k dispozici. Použij zadání kódu ručně.');
  const hints = new Map();
  const F = ZXing.BarcodeFormat;
  hints.set(ZXing.DecodeHintType.POSSIBLE_FORMATS, [F.EAN_13, F.EAN_8, F.UPC_A, F.UPC_E, F.CODE_128, F.CODE_39]);
  zxReader = new ZXing.MultiFormatReader();
  zxReader.setHints(hints);
  engine = 'zxing';
}

function zxDecode(canvas) {
  try {
    const bmp = new ZXing.BinaryBitmap(new ZXing.HybridBinarizer(new ZXing.HTMLCanvasElementLuminanceSource(canvas)));
    return zxReader.decodeWithState(bmp).getText();
  } catch (e) { return null; }
}

async function startCamera() {
  if (stream || camStarting) { paused = false; return; }
  camStarting = true;
  paused = false;
  camMsg('');
  try {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error('Prohlížeč nepodporuje kameru (je potřeba HTTPS).');
    }
    if ('BarcodeDetector' in window) {
      try {
        const sup = await BarcodeDetector.getSupportedFormats();
        const formats = WANTED.filter((f) => sup.includes(f));
        if (formats.length) { detector = new BarcodeDetector({ formats }); engine = 'builtin'; }
      } catch (e) { /* použije se záložní čtečka */ }
    }
    if (!detector) initZx();
    stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30 } }, audio: false
    });
    track = stream.getVideoTracks()[0] || null;
    const video = $('#video');
    video.srcObject = stream;
    await video.play().catch(() => {});
    tuneTrack();
    scanLoop(++loopRun);
  } catch (e) {
    camEnabled = false;
    stopCamera();
    camMsg(cameraErrorText(e));
  } finally {
    camStarting = false;
    updateCamUI();
  }
}

// plynulé automatické ostření a případně baterka
function tuneTrack() {
  const torchBtn = $('#btn-torch');
  torchBtn.hidden = true;
  if (!track || !track.getCapabilities) return;
  try {
    const caps = track.getCapabilities();
    if (caps.focusMode && caps.focusMode.includes('continuous')) {
      track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] }).catch(() => {});
    }
    torchBtn.hidden = !caps.torch;
    torchBtn.classList.toggle('on', false);
  } catch (e) { /* nepodporováno */ }
}

function cameraErrorText(e) {
  const n = e && e.name;
  if (n === 'NotAllowedError' || n === 'SecurityError') return 'Přístup ke kameře je zakázaný. Povol ho v nastavení prohlížeče (ikona zámku vedle adresy) a načti stránku znovu. Kód můžeš zadat ručně.';
  if (n === 'NotFoundError') return 'Kamera nebyla nalezena. Kód můžeš zadat ručně.';
  return (e && e.message) || 'Kameru se nepodařilo spustit.';
}

function stopCamera() {
  loopRun++;
  if (stream) { stream.getTracks().forEach((t) => t.stop()); stream = null; }
  track = null; detector = null; zxReader = null; torchOn = false;
  const v = $('#video');
  if (v) v.srcObject = null;
  const tb = $('#btn-torch');
  if (tb) { tb.hidden = true; tb.classList.remove('on'); }
}

function nextFrame(video) {
  return new Promise((res) => {
    let done = false;
    const f = () => { if (!done) { done = true; res(); } };
    if (video.requestVideoFrameCallback) video.requestVideoFrameCallback(f); else requestAnimationFrame(f);
    setTimeout(f, 120); // pojistka, kdyby snímek nepřišel
  });
}

async function scanLoop(id) {
  const video = $('#video');
  while (id === loopRun && stream) {
    if (paused || overlays > 0) { lastActivity = Date.now(); await sleep(80); continue; }
    if (Date.now() - lastActivity > (batch ? IDLE_BATCH_MS : IDLE_MS)) { idleStop(); return; }
    if (video.readyState < 2 || !video.videoWidth) { await sleep(80); continue; }
    let code = null;
    const canvas = grabRoi(video);
    try {
      if (detector) {
        const r = await detector.detect(canvas);
        if (r.length) code = r[0].rawValue;
      } else {
        code = zxDecode(canvas);
      }
    } catch (e) {
      // vestavěná čtečka v tomto telefonu nefunguje -> záložní
      if (detector && /NotSupported|not implemented|unavailable/i.test((e && e.name) + ' ' + (e && e.message))) {
        detector = null;
        try { initZx(); } catch (x) { camMsg(cameraErrorText(x)); return; }
      }
    }
    if (code) onCode(code);
    await nextFrame(video);
  }
}

function onCode(raw) {
  if (paused || overlays > 0 || view !== 'scan') return;
  const code = String(raw || '').trim();
  if (!code) return;
  lastActivity = Date.now();
  const now = Date.now();
  if (code === lastCode && now - lastCodeAt < 2500) return;
  lastCode = code; lastCodeAt = now;
  if (navigator.vibrate) navigator.vibrate(60);
  handleCode(code, mode);
}

/* ---------------- zpracování kódu ---------------- */

// Bedýnka se při skenu nevybírá: příjem jde do naposledy použité bedýnky, výdej z bedýnky, kde kus je.
// Změnit ji jde v okně s výsledkem. Vrací číslo bedýnky, 0 = bez bedýnky, null = není jasné (zeptat se).
function autoCrate(it, delta, last) {
  if (delta === 1) return last;
  const used = cratesOf(it);
  const unassigned = Math.max(0, it.ks - cratesSum(it));
  if (last && it.crates[last] > 0) return last;
  if (!used.length) return 0;
  if (used.length === 1 && unassigned === 0) return used[0];
  return null;
}

async function handleCode(ean, delta) {
  paused = true;
  try {
    if (batch && delta === 1) { await batchScan(ean); return; }
    const local = S.items.find((x) => x.ean === ean);
    // seznam zboží je v apce kompletní, takže neznámý kód poznáme hned (bez čekání na server)
    if (!local && lastLoad > 0) {
      if (delta === -1) { toast('Zboží s kódem ' + ean + ' neexistuje – nelze vydat.', true); paused = false; return; }
      showUnknown(ean, localSimilar(ean).map((x) => Object.assign({ mat: '', note: '', crates: {} }, x)));
      return;
    }
    const last = Number(localStorage.getItem(LS_CRATE)) || 0;
    let crate = 0;
    if (delta === 1) {
      crate = last;
    } else if (local && local.ks > 0) {
      const a = autoCrate(local, delta, last);
      if (a === null) {                              // výdej z víc bedýnek: nutné vybrat
        const c = await askCrate(local, delta);
        paused = true;
        if (c === null) { paused = false; return; }  // zrušeno
        crate = c;
      } else crate = a;
    }
    if (local && !(delta === -1 && local.ks < 1)) {
      // okamžitá odezva: změna se zobrazí hned, na server jde na pozadí
      const upd = applyLocal(ean, delta, crate, 1);
      if (delta === -1) warnExposed(upd);
      if (crate && delta === 1) localStorage.setItem(LS_CRATE, String(crate));
      const pending = enqueue('scan', { ean, delta, crate: crate || undefined });
      showResult(upd, delta, { crate, pending });
      return;
    }
    const r = await api('scan', { ean, delta, crate: crate || undefined });
    if (r.found) {
      const it = upsertItem(r.item);
      if (crate && delta === 1) localStorage.setItem(LS_CRATE, String(crate));
      showResult(it, delta, { blocked: !!r.blocked, crate, logRow: r.logRow });
      return;
    }
    if (delta === -1) {
      toast('Zboží s kódem ' + ean + ' neexistuje – nelze vydat.', true);
      paused = false;
      return;
    }
    showUnknown(ean, (r.similar || []).map((s) => Object.assign({ mat: '', note: '', crates: {} }, s)));
  } catch (e) {
    handleError(e);
    paused = false;
  }
}

// Výběr bedýnky H1–H32. Vrací číslo bedýnky, 0 = bez bedýnky, null = zrušeno.
function askCrate(it, delta) {
  return new Promise((resolve) => {
    const out = delta === -1;
    const used = cratesOf(it);
    const unassigned = Math.max(0, it.ks - cratesSum(it));
    const last = Number(localStorage.getItem(LS_CRATE)) || 0;
    // výdej: nabízí se jen bedýnky, kde kus je (+ „bez bedýnky“, pokud je nezařazený kus)
    if (out && !used.length) { resolve(0); return; }
    if (out && used.length === 1 && unassigned === 0) { resolve(used[0]); return; } // jediná možnost

    let done = false, sheet;
    const finish = (v) => { if (done) return; done = true; sheet.close(false); resolve(v); };
    const grid = h('div', { class: 'crate-grid' });
    const nums = out ? used : crateNums();
    nums.forEach((c) => {
      const n = it.crates[c] || 0;
      grid.append(h('button', { class: 'crate' + (n ? ' has' : ''), onclick: () => finish(c) },
        crateLabel(c), n ? h('small', null, '×' + n) : null));
    });
    const body = [
      h('h2', null, (out ? 'Výdej −1' : 'Příjem +1') + ': která bedýnka?'),
      h('div', { class: 'muted' }, itemName(it) + ' · vel. ' + it.velikost),
      (last && (!out || it.crates[last] > 0))
        ? h('button', { class: 'wide', style: 'margin:12px 0 4px;min-height:56px;font-size:20px', onclick: () => finish(last) }, 'Stejná jako minule: ' + crateLabel(last))
        : null,
      h('div', { style: 'margin:10px 0 6px', class: 'muted small' }, out ? 'Bedýnky, kde tento kus je:' : 'Vyber bedýnku:'),
      grid,
      (!out || unassigned > 0) ? h('button', { class: 'secondary wide', style: 'margin-top:10px', onclick: () => finish(0) }, 'Bez bedýnky') : null,
      h('button', { class: 'ghost wide', onclick: () => finish(null) }, 'Zrušit')
    ];
    sheet = openSheet(body, { sticky: true, onClose: () => { if (!done) { done = true; resolve(null); } } });
  });
}

function showResult(it, delta, o) {   // eslint-disable-line no-param-reassign
  const out = delta === -1;
  let done = o.blocked ? 0 : 1;               // kolik kusů tímto oknem přibylo/ubylo
  let logRows = o.logRow ? [o.logRow] : [];    // řádky v Pohybech (kvůli doplnění ceny / zrušení výdeje)
  let savedPrice = null;                       // cena za 1 ks zadaná při výdeji
  let pack = null;                             // uložený obal { name, qty }
  const timerBar = h('i');
  const ksEl = h('div', { class: 'ks' }, it.ks + ' ks');
  const deltaEl = h('div', { class: 'delta' + (out ? ' out' : '') }, o.blocked ? 'beze změny' : (out ? '−1 vydáno' : '+1 přijato'));
  const msg = h('div');
  let timer = null;
  let sheet;
  const stopTimer = () => { clearTimeout(timer); timerBar.classList.remove('run'); };

  // Změna se v okně ukáže hned; server ji dostane na pozadí. `ready` = první zápis na server doběhl
  // (pak známe řádky v Pohybech, které potřebuje cena, obal a vrácení zpět).
  let ready = Promise.resolve(true);
  const track = (p) => { ready = Promise.all([ready, p]).then(([ok]) => ok); };
  const withRows = (fn) => { ready.then((ok) => { if (ok) fn(); }); };
  if (o.pending) {
    ready = o.pending.then((r) => {
      if (r.blocked) { toast(r.note || 'Nelze odečíst.', true); upsertItem(r.item); if (sheet) sheet.close(); return false; }
      logRows = r.logRow ? [r.logRow] : [];
      settle(r.item);
      it = S.items.find((x) => x.ean === it.ean) || it;
      ksEl.textContent = it.ks + ' ks';
      renderCrate();
      return true;
    }, (e) => { opFail(e); if (sheet) sheet.close(); return false; });
  }

  // bedýnka: zobrazení a změna (přesun kusu) přímo v tomto okně
  const crateRow = h('div', { class: 'crate-row' });
  const renderCrate = () => {
    if (o.blocked) { crateRow.replaceChildren(); return; }
    const where = o.crate ? crateLabel(o.crate) + ' (' + (it.crates[o.crate] || 0) + ' ks)' : 'bez bedýnky';
    crateRow.replaceChildren(h('div', { class: 'row', style: 'margin-top:12px' },
      h('div', { style: 'font-weight:700' }, 'Bedýnka: ' + where),
      h('button', { class: 'fixed secondary', style: 'min-height:40px', onclick: showChange }, 'Změnit')));
  };
  const showChange = () => {
    stopTimer();
    const unassigned = Math.max(0, it.ks - cratesSum(it));
    const nums = out ? cratesOf(it).filter((c) => c !== o.crate)
      : crateNums().filter((c) => c !== o.crate);
    const noneOk = o.crate !== 0 && (!out || unassigned > 0);
    const apply = (c) => {
      // příjem: kus se přesune z aktuální bedýnky do vybrané; výdej: kus se „vezme“ z jiné bedýnky
      const from = out ? c : o.crate, to = out ? o.crate : c, qty = Math.max(1, done);
      if (from && (it.crates[from] || 0) < qty) { toast('V bedýnce ' + crateLabel(from) + ' není dost kusů.', true); renderCrate(); return; }
      it = applyMove(it.ean, from, to, qty);
      o.crate = c;
      if (c && !out) localStorage.setItem(LS_CRATE, String(c));
      renderCrate();
      enqueue('moveCrate', { ean: it.ean, from, to, qty }).then((r) => settle(r.item)).catch(opFail);
    };
    const grid = h('div', { class: 'crate-grid', style: 'margin-top:8px' }, nums.map((c) =>
      h('button', { class: 'crate' + (it.crates[c] ? ' has' : ''), onclick: () => apply(c) }, crateLabel(c), it.crates[c] ? h('small', null, '×' + it.crates[c]) : null)));
    crateRow.replaceChildren(
      h('div', { class: 'muted small', style: 'margin-top:12px' }, (out ? 'Z které bedýnky kus ve skutečnosti je?' : 'Do které bedýnky kus patří?') + (done > 1 ? ' (přesune se ' + done + ' ks)' : '')),
      grid,
      noneOk ? h('button', { class: 'secondary wide', style: 'margin-top:8px', onclick: () => apply(0) }, 'Bez bedýnky') : null,
      h('button', { class: 'ghost wide', onclick: renderCrate }, 'Zrušit'));
  };

  // další kusy najednou (stejné zboží, stejná bedýnka)
  const moreInp = h('input', { type: 'number', inputmode: 'numeric', min: '1', step: '1', value: '1', style: 'max-width:90px' });
  const moreBtn = h('button', { class: 'fixed secondary', style: 'min-height:46px', onclick: () => {
    stopTimer();
    const n = Math.max(1, Math.floor(Number(moreInp.value) || 1));
    if (out && it.ks < n) { toast('Skladem je jen ' + it.ks + ' ks.', true); return; }
    if (out && o.crate && (it.crates[o.crate] || 0) < n) { toast('V bedýnce ' + crateLabel(o.crate) + ' není dost kusů. Změň bedýnku.', true); return; }
    if (out && !o.crate && it.ks - cratesSum(it) < n) { toast('Tolik kusů mimo bedýnky není. Změň bedýnku.', true); return; }
    it = applyLocal(it.ean, out ? -1 : 1, o.crate, n);
    if (out) warnExposed(it);
    done += n;
    if (o.crate && !out) localStorage.setItem(LS_CRATE, String(o.crate));
    ksEl.textContent = it.ks + ' ks';
    deltaEl.textContent = (out ? '−' : '+') + done + (out ? ' vydáno' : ' přijato');
    moreInp.value = '1';
    renderCrate();
    const p = enqueue('scan', { ean: it.ean, delta: out ? -1 : 1, qty: n, crate: o.crate || undefined, price: out && savedPrice !== null ? savedPrice : undefined })
      .then((r) => {
        if (r.blocked) { toast(r.note || 'Nelze odečíst.', true); resync(); return; }
        if (r.logRow) logRows.push(r.logRow);
        settle(r.item);
      }).catch(opFail);
    track(p);
  } }, out ? 'Odečíst' : 'Přidat');
  const moreRow = o.blocked ? null : h('div', null,
    h('div', { class: 'muted small', style: 'margin-top:12px' }, out ? 'Odečíst další kusy:' : 'Přidat další kusy (stejné zboží):'),
    h('div', { class: 'row', style: 'margin-top:6px' }, moreInp, moreBtn));

  // cena za 1 ks při výdeji (nepovinná, ukládá se do listu Pohyby)
  const priceInp = h('input', { inputmode: 'decimal', autocomplete: 'off', placeholder: 'Kč za 1 ks', style: 'max-width:140px' });
  const priceMsg = h('div');
  const priceBtn = h('button', { class: 'fixed secondary', style: 'min-height:46px', onclick: () => {
    stopTimer();
    if (!done) { toast('Výdej je vrácený, cena se neukládá.', true); return; }
    const raw = priceInp.value.trim();
    let val = null;
    if (raw !== '') {
      val = Number(raw.replace(/\s+/g, '').replace(',', '.'));
      if (!isFinite(val) || val < 0 || val > 10000000) { toast('Cena musí být číslo od 0 do 10 000 000.', true); return; }
      val = Math.round(val * 100) / 100;
    }
    savedPrice = val;
    priceMsg.replaceChildren(h('div', { class: 'okbox' }, val === null ? 'Cena odstraněna.'
      : 'Cena uložena: ' + val + ' Kč/ks' + (done > 1 ? ' (celkem ' + Math.round(val * done * 100) / 100 + ' Kč)' : '')));
    withRows(() => {
      if (!logRows.length) return;
      enqueue('setPrice', { ean: it.ean, rows: logRows.slice(), price: raw }).catch(opFail);
    });
  } }, 'Uložit cenu');
  const priceRow = out && !o.blocked ? h('div', null,
    h('div', { class: 'muted small', style: 'margin-top:12px' }, 'Prodejní cena (nepovinné):'),
    h('div', { class: 'row', style: 'margin-top:6px' }, priceInp, priceBtn), priceMsg) : null;

  // obal použitý při výdeji (nepovinný; sníží zásobu obalů)
  const packSel = h('select', { style: 'flex:2' });
  const packQty = h('input', { type: 'number', inputmode: 'numeric', min: '1', step: '1', value: '1', style: 'max-width:80px' });
  const packMsg = h('div');
  const fillPackSel = () => {
    const cur = packSel.value;
    packSel.replaceChildren(h('option', { value: '' }, '— bez obalu —'),
      ...S.packs.map((p) => h('option', { value: p.name, disabled: p.qty < 1 && p.name !== cur }, p.name + (p.dim ? ' (' + p.dim + ')' : '') + ' · skladem ' + p.qty)));
    packSel.value = S.packs.some((p) => p.name === cur) ? cur : '';
  };
  fillPackSel();
  const refreshPacks = () => { fillPackSel(); if (view === 'packs') renderPacks(); };
  const packBtn = h('button', { class: 'fixed secondary', style: 'min-height:46px', onclick: () => {
    stopTimer();
    if (!done) { toast('Výdej je vrácený, obal se neukládá.', true); return; }
    const name = packSel.value;
    const n = Math.max(1, Math.floor(Number(packQty.value) || 1));
    if (name) {
      const p = S.packs.find((x) => x.name === name);
      const avail = p ? p.qty + (pack && pack.name === name ? pack.qty : 0) : 0;
      if (!p || n > avail) { toast('Obalů ' + name + ' je skladem jen ' + avail + '.', true); return; }
    }
    if (pack) packDelta(pack.name, pack.qty);           // dřívější obal se vrátí do zásoby
    if (name) packDelta(name, -n);
    pack = name ? { name, qty: n } : null;
    refreshPacks();
    packMsg.replaceChildren(h('div', { class: 'okbox' }, name ? 'Obal ' + name + ' × ' + n + ' (zásoba snížena).' : 'Obal odstraněn, zásoba vrácena.'));
    withRows(() => {
      if (!logRows.length) return;
      enqueue('setPack', { ean: it.ean, rows: logRows.slice(), pack: name, qty: n }).then((r) => { settlePacks(r.packs); fillPackSel(); }).catch(opFail);
    });
  } }, 'Uložit obal');
  const packRow = out && !o.blocked && S.packs.length ? h('div', null,
    h('div', { class: 'muted small', style: 'margin-top:12px' }, 'Obal (nepovinné, počet obalů výchozí 1):'),
    h('div', { class: 'row', style: 'margin-top:6px' }, packSel, packQty, packBtn), packMsg) : null;

  const resThumb = thumbEl(it, 160);
  if (it.foto || thumbs[it.ean]) { resThumb.style.cursor = 'zoom-in'; resThumb.addEventListener('click', () => openPhoto(it)); }
  const body = [
    h('div', { class: 'res' },
      resThumb,
      h('div', { class: 'main' },
        h('div', { class: 'name' }, itemName(it)),
        h('div', { class: 'muted' }, 'vel. ' + it.velikost + (it.mat ? ' · ' + it.mat : '')),
        h('div', { class: 'muted small' }, it.ean)),
      h('div', null, ksEl, deltaEl)),
    crateRow,
    priceRow,
    packRow,
    moreRow,
    it.note ? h('div', { class: 'warnbox' }, 'Poznámka: ' + it.note) : null,
    o.blocked ? h('div', { class: 'errbox' }, 'Stav je už 0 ks, nelze odečíst.') : null,
    msg,
    h('div', { class: 'timer' }, timerBar),
    h('div', { class: 'actions two' },
      h('button', {
        class: 'secondary', disabled: !!o.blocked,
        onclick: (ev) => {
          stopTimer();
          ev.currentTarget.disabled = true;
          const qty = Math.max(1, done);
          it = applyLocal(it.ean, -delta, o.crate, qty);
          if (pack) {                                    // obal se vrací do zásoby
            packDelta(pack.name, pack.qty); pack = null; refreshPacks();
            packMsg.replaceChildren(h('div', { class: 'okbox' }, 'Obal vrácen do zásoby.'));
          }
          done = 0;
          ksEl.textContent = it.ks + ' ks';
          deltaEl.textContent = 'vráceno zpět';
          msg.replaceChildren(h('div', { class: 'okbox' }, 'Poslední změna vrácena.'));
          renderCrate();
          withRows(() => {
            const rows = logRows.slice(); logRows = [];
            enqueue('scan', { ean: it.ean, delta: -delta, qty, crate: o.crate || undefined, cancelRows: out && rows.length ? rows : undefined })
              .then((r) => {
                if (r.blocked) { toast(r.note || 'Vrácení se nepovedlo.', true); resync(); return; }
                settle(r.item);
                settlePacks(r.packs);
              }).catch(opFail);
          });
        }
      }, 'Vrátit zpět'),
      h('button', { onclick: () => sheet.close() }, 'Skenovat dál'))
  ];
  renderCrate();
  sheet = openSheet(body, { onClose: () => { stopTimer(); } });
  sheet.el.addEventListener('pointerdown', stopTimer);
  // s poznámkou a při výdeji (pole Cena) se výsledek sám nezavírá
  if (!o.blocked && !it.note && !out) {
    timerBar.classList.add('run');
    timer = setTimeout(() => sheet.close(), 2500);
  }
}

function showUnknown(ean, similar) {
  let sheet;
  const close = () => sheet.close(false);
  const resume = () => { paused = false; };
  const body = [h('h2', null, 'Nový kód'), h('div', { class: 'muted' }, ean)];
  if (similar.length) {
    const s = similar[0];
    body.push(
      h('div', { class: 'warnbox' }, 'Kód je skoro stejný jako u existujícího zboží – může jít o jinou velikost.'),
      h('div', { class: 'item', onclick: () => { close(); startWizard({ ean, from: s }); } },
        thumbEl(s, 160),
        h('div', { class: 'main' }, h('div', { class: 'name' }, itemName(s)), h('div', { class: 'sub' }, 'vel. ' + s.velikost + ' · ' + s.ean))),
      similar.length > 1 ? h('div', { class: 'muted small' }, 'Dalších shodných kódů: ' + (similar.length - 1) + '.') : null,
      h('div', { class: 'actions' },
        h('button', { onclick: () => { close(); startWizard({ ean, from: s }); } }, 'Ano, použít jeho údaje'),
        h('button', { class: 'secondary', onclick: () => { close(); openPicker({ title: 'Vyber podobné zboží', onPick: (it) => startWizard({ ean, from: it }) }); } }, 'Ne, vybrat jiné zboží ze seznamu'),
        h('button', { class: 'secondary', onclick: () => { close(); startWizard({ ean }); } }, 'Ne, založit jako úplně nové'),
        h('button', { class: 'ghost', onclick: () => sheet.close() }, 'Zrušit')));
  } else {
    body.push(
      h('div', { class: 'muted', style: 'margin:8px 0' }, 'Toto zboží ještě není ve skladu.'),
      h('div', { class: 'actions' },
        h('button', { onclick: () => { close(); startWizard({ ean }); } }, 'Založit nové zboží'),
        h('button', { class: 'secondary', onclick: () => { close(); openPicker({ title: 'Je to jiná velikost? Vyber zboží', onPick: (it) => startWizard({ ean, from: it }) }); } }, 'Je to jiná velikost existujícího zboží…'),
        h('button', { class: 'ghost', onclick: () => sheet.close() }, 'Zrušit')));
  }
  sheet = openSheet(body, { onClose: resume, sticky: true });
}

/* ---------------- režim bedýnky (víc kusů do jedné bedýnky) ---------------- */

function batchQty() {
  const n = Math.floor(Number($('#batch-qty').value) || 1);
  return Math.min(10000, Math.max(1, n));
}

function updateBatchBar() {
  const bar = $('#batchbar');
  bar.hidden = !batch;
  $('#mode-seg').hidden = !!batch;
  $('#btn-batch').hidden = !!batch;
  if (!batch) return;
  $('#batch-title').textContent = '📦 Příjem do ' + crateLabel(batch.crate);
  $('#batch-count').textContent = 'přidáno ' + batch.count + ' ks';
  $('#batch-undo').disabled = !batch.stack.length;
}

async function batchScan(ean) {
  const qty = batchQty();
  const local = S.items.find((x) => x.ean === ean);
  if (local) {
    // okamžitá odezva: kus se přičte hned, na server jde na pozadí
    const it = applyLocal(ean, 1, batch.crate, qty);
    batch.count += qty;
    batch.stack.push({ ean, qty });
    $('#batch-qty').value = '1';
    updateBatchBar();
    toast('+' + qty + ' · ' + itemName(it) + ' ' + it.velikost + ' → ' + crateLabel(batch.crate) + ' (' + (it.crates[batch.crate] || 0) + ' ks)');
    paused = false;
    enqueue('scan', { ean, delta: 1, qty, crate: batch.crate }).then((r) => settle(r.item)).catch(opFail);
    return;
  }
  if (lastLoad > 0) {                                   // neznámý kód poznáme hned
    pendingQty = qty;
    showUnknown(ean, localSimilar(ean).map((x) => Object.assign({ mat: '', note: '', crates: {} }, x)));
    return;
  }
  const r = await api('scan', { ean, delta: 1, qty, crate: batch.crate });
  if (r.found) {
    const it = upsertItem(r.item);
    batch.count += qty;
    batch.stack.push({ ean, qty });
    $('#batch-qty').value = '1';
    updateBatchBar();
    toast('+' + qty + ' · ' + itemName(it) + ' ' + it.velikost + ' → ' + crateLabel(batch.crate) + ' (' + (it.crates[batch.crate] || 0) + ' ks)');
    paused = false;
    return;
  }
  pendingQty = qty;
  showUnknown(ean, (r.similar || []).map((x) => Object.assign({ mat: '', note: '', crates: {} }, x)));
}

function startBatch(crate) {
  batch = { crate, count: 0, stack: [] };
  mode = 1;                                   // režim bedýnky je vždy příjem
  document.querySelectorAll('#mode-seg button').forEach((x) => x.classList.toggle('on', x.dataset.delta === '1'));
  $('#mode-seg').classList.remove('out');
  localStorage.setItem(LS_CRATE, String(crate));
  $('#batch-qty').value = '1';
  updateBatchBar();
}

function endBatch() {
  if (!batch) return;
  const n = batch.count, c = batch.crate;
  batch = null;
  updateBatchBar();
  toast('Hotovo: ' + n + ' ks do ' + crateLabel(c));
}

function pickBatchCrate() {
  paused = true;
  const last = Number(localStorage.getItem(LS_CRATE)) || 0;
  const totals = {};
  S.items.forEach((it) => cratesOf(it).forEach((c) => { totals[c] = (totals[c] || 0) + it.crates[c]; }));
  let sheet;
  const grid = h('div', { class: 'crate-grid' }, crateNums().map((c) =>
    h('button', { class: 'crate' + (totals[c] ? ' has' : ''), onclick: () => { sheet.close(false); paused = false; startBatch(c); } },
      crateLabel(c), totals[c] ? h('small', null, totals[c] + ' ks') : null)));
  sheet = openSheet([
    h('h2', null, 'Do které bedýnky?'),
    h('div', { class: 'muted small' }, 'Každý další sken přidá kus do vybrané bedýnky, dokud režim neukončíš.'),
    last ? h('button', { class: 'wide', style: 'margin:12px 0 4px;min-height:52px', onclick: () => { sheet.close(false); paused = false; startBatch(last); } }, 'Stejná jako minule: ' + crateLabel(last)) : null,
    grid,
    h('button', { class: 'ghost wide', onclick: () => sheet.close() }, 'Zrušit')
  ], { onClose: () => { paused = false; } });
}

/* ---------------- výběr ze seznamu ---------------- */

const PICK_LIMIT = 40;

function openPicker(o) {
  let sheet;
  const listEl = h('div', { class: 'picker-list' });
  const q = h('input', { type: 'search', placeholder: 'Hledat typ, barvu, velikost…', autocomplete: 'off' });
  let limit = PICK_LIMIT;
  const draw = () => {
    const words = queryWords(q.value);
    const all = sortedItems(S.items.filter((it) => matches(it, words)));
    const items = all.slice(0, limit);
    const rows = items.map((it) =>
      h('div', { class: 'item', style: 'margin:0', onclick: () => { sheet.close(false); o.onPick(it); } },
        thumbEl(it, 160),
        h('div', { class: 'main' }, h('div', { class: 'name' }, itemName(it)), h('div', { class: 'sub' }, 'vel. ' + it.velikost + ' · ' + subText(it))),
        h('div', { class: 'badge' + (it.ks === 0 ? ' zero' : '') }, it.ks)));
    if (!rows.length) rows.push(h('div', { class: 'empty' }, 'Nic nenalezeno.'));
    if (all.length > limit) rows.push(h('button', { class: 'secondary', onclick: () => { limit += PICK_LIMIT; draw(); } }, 'Zobrazit dalších (' + (all.length - limit) + ')'));
    listEl.replaceChildren(...rows);
  };
  q.addEventListener('input', debounce(() => { limit = PICK_LIMIT; draw(); }, 120));
  sheet = openSheet([
    h('h2', null, o.title || 'Vyber zboží'),
    q, listEl,
    h('div', { class: 'actions' }, h('button', { class: 'secondary', onclick: () => sheet.close() }, 'Zavřít'))
  ], { onClose: o.onClose || (() => { paused = false; }) });
  draw();
  return sheet;
}

/* ---------------- průvodce založením ---------------- */

const NEW_TYPE = '__new__';

async function fileToDataUrl(file, max, quality) {
  let src, w, hgt;
  try {
    src = await createImageBitmap(file, { imageOrientation: 'from-image' });
    w = src.width; hgt = src.height;
  } catch (e) {
    src = await new Promise((res, rej) => {
      const img = new Image();
      img.onload = () => res(img); img.onerror = rej;
      img.src = URL.createObjectURL(file);
    });
    w = src.naturalWidth; hgt = src.naturalHeight;
  }
  const sc = Math.min(1, max / Math.max(w, hgt));
  const c = document.createElement('canvas');
  c.width = Math.round(w * sc); c.height = Math.round(hgt * sc);
  c.getContext('2d').drawImage(src, 0, 0, c.width, c.height);
  return c.toDataURL('image/jpeg', quality);
}

// barvy z existujícího zboží (nejčastější první), počítané lokálně = okamžitě
function knownColors() {
  const m = new Map();
  S.items.forEach((i) => {
    if (!i.barva) return;
    const k = i.barva.toLowerCase();
    const e = m.get(k) || { n: 0, forms: {} };
    e.n++; e.forms[i.barva] = (e.forms[i.barva] || 0) + 1;
    m.set(k, e);
  });
  return [...m.entries()].map(([k, e]) => ({
    key: k, n: e.n, label: Object.keys(e.forms).sort((a, b) => e.forms[b] - e.forms[a])[0]
  })).sort((a, b) => b.n - a.n || CZ.compare(a.label, b.label));
}

function nextLocalCode() {
  let max = 0;
  S.items.forEach((it) => { const m = /^BEZ-(\d+)$/.exec(it.ean); if (m) max = Math.max(max, Number(m[1])); });
  return 'BEZ-' + ('0000' + (max + 1)).slice(-4);
}

function startWizard(o) {
  paused = true;
  const from = o.from || null;
  const w = {
    step: 0, ean: o.ean || '', noCode: !!o.noCode,
    typ: from ? from.typ : '', newType: false,
    mat: from ? (from.mat || '') : '',
    barva: from ? from.barva : '', velikost: '',
    note: '', crate: Number(localStorage.getItem(LS_CRATE)) || 0,   // předvyplní naposledy použitou bedýnku
    photo: '', photoId: from && from.foto ? from.foto : '', fromThumb: from ? thumbUrl(from, 600) : '',
    photo2: '', photo2Id: from && from.foto2 ? from.foto2 : '', fromThumb2: from ? thumbUrl2(from, 600) : '', noPhoto2: false,
    photo3: '', photo3Id: from && from.foto3 ? from.foto3 : '', fromThumb3: from ? thumbUrl3(from, 600) : '',
    photo4: '', photo4Id: from && from.foto4 ? from.foto4 : '', fromThumb4: from ? thumbUrl4(from, 600) : '',
    dmg: [],
    noPhoto: false, qty: pendingQty || 1
  };
  pendingQty = 0;
  const STEPS = ['Typ', 'Barva a materiál', 'Velikost', 'Fotka', 'Potvrzení'];
  let sheet;
  let err = '';

  const dots = () => h('div', { class: 'dots' }, STEPS.map((_, i) => h('i', { class: i <= w.step ? 'on' : '' })));
  const head = () => [
    dots(),
    h('h2', null, (w.step + 1) + '/' + STEPS.length + ' · ' + STEPS[w.step]),
    h('div', { class: 'muted small' }, w.noCode ? 'Zboží bez kódu (dostane interní kód)' : 'Kód ' + w.ean),
    from && w.step === 0 ? h('div', { class: 'okbox' }, 'Předvyplněno podle: ' + itemName(from) + ' (vel. ' + from.velikost + '). Zvol jen novou velikost.') : null,
    err ? h('div', { class: 'errbox' }, err) : null
  ];

  const nav = (onNext, nextLabel) => h('div', { class: 'actions two' },
    h('button', { class: 'secondary', onclick: () => { err = ''; if (w.step === 0) sheet.close(); else { w.step--; draw(); } } }, w.step === 0 ? 'Zrušit' : 'Zpět'),
    h('button', { onclick: onNext }, nextLabel || 'Další'));

  const next = () => { err = ''; w.step++; draw(); };

  function stepType() {
    const sel = h('select', { id: 'w-typ' },
      h('option', { value: '' }, '— vyber typ —'),
      S.types.map((t) => h('option', { value: t }, t)),
      h('option', { value: NEW_TYPE }, '➕ Nový typ…'));
    sel.value = w.newType ? NEW_TYPE : w.typ;
    const newBox = h('div', { hidden: !w.newType },
      h('label', null, 'Název nového typu'),
      h('input', { id: 'w-newtyp', value: w.newType ? w.typ : '', placeholder: 'např. Mikina' }));
    sel.addEventListener('change', () => { newBox.hidden = sel.value !== NEW_TYPE; });
    return [h('label', null, 'Typ'), sel, newBox, nav(() => {
      if (sel.value === NEW_TYPE) {
        const n = $('#w-newtyp').value.trim();
        if (!n) { err = 'Vyplň název nového typu.'; return draw(); }
        const dup = S.types.find((t) => t.toLowerCase() === n.toLowerCase());
        w.newType = !dup; w.typ = dup || n;
      } else if (!sel.value) { err = 'Vyber typ zboží.'; return draw(); }
      else { w.newType = false; w.typ = sel.value; }
      next();
    })];
  }

  function stepColor() {
    const colors = knownColors();
    const inp = h('input', { id: 'w-barva', value: w.barva, placeholder: 'např. černá', autocomplete: 'off', autocapitalize: 'none' });
    const chipBox = h('div', { class: 'chips' });
    const drawChips = () => {
      const q = inp.value.trim().toLowerCase();
      const list = colors.filter((c) => !q || c.key.includes(q)).slice(0, 14);
      chipBox.replaceChildren(...list.map((c) =>
        h('button', { type: 'button', class: 'chip' + (c.key === q ? ' on' : ''), onclick: () => { inp.value = c.label; drawChips(); } }, c.label)));
    };
    inp.addEventListener('input', drawChips);
    drawChips();
    const matSel = matPicker(w.mat, 'w-mat');
    return [
      h('label', null, 'Barva'), inp, chipBox,
      [h('label', null, 'Materiál (nepovinné)'), matSel.box],
      nav(() => {
        let v = inp.value.trim();
        if (!v) { err = 'Vyplň barvu.'; return draw(); }
        const known = colors.find((c) => c.key === v.toLowerCase());
        w.barva = known ? known.label : v;     // sjednotí velká/malá písmena s existující barvou
        w.mat = matSel.get();
        next();
      })];
  }

  function stepSize() {
    const sel = h('select', { id: 'w-vel' },
      h('option', { value: '' }, '— vyber velikost —'),
      S.sizes.map((s) => h('option', { value: s }, s)));
    sel.value = w.velikost;
    return [h('label', null, 'Velikost'), sel,
      h('div', { class: 'muted small' }, 'Seznam velikostí se spravuje v Google Sheetu, list „Velikosti“.'),
      nav(() => {
        if (!sel.value) { err = 'Vyber velikost.'; return draw(); }
        w.velikost = sel.value; next();
      })];
  }

  function stepPhoto() {
    const file = h('input', { type: 'file', accept: 'image/*', capture: 'environment', hidden: true });
    const prev = h('img', { class: 'photo-prev', alt: '', referrerpolicy: 'no-referrer' });
    const shown = () => w.photo || (w.photoId ? w.fromThumb : '');
    const msgEl = h('div', { class: 'muted', style: 'margin:8px 0' });
    const refresh = () => {
      const u = shown();
      prev.style.display = u ? 'block' : 'none';
      if (u) prev.src = u;
      msgEl.textContent = w.photo ? 'Nová fotka je připravená.' : (w.photoId ? 'Použije se stejná fotka jako u předvyplněného zboží. Můžeš vyfotit novou.' : (w.noPhoto ? 'Zboží bude bez fotky.' : 'Vyfoť zboží.'));
    };
    file.addEventListener('change', async () => {
      const f = file.files && file.files[0];
      if (!f) return;
      try {
        setBusy(1);
        w.photo = await fileToDataUrl(f, 1000, 0.7);
        w.noPhoto = false;
        refresh();
      } catch (e) { err = 'Fotku se nepodařilo zpracovat.'; draw(); }
      finally { setBusy(-1); }
    });
    refresh();
    // volitelné další fotky (zezadu, vnitřek)
    const extra = (n, label, labelCap) => {
      const k = 'photo' + n, kid = k + 'Id', kth = 'fromThumb' + n;
      const f = h('input', { type: 'file', accept: 'image/*', capture: 'environment', hidden: true });
      const pv = h('img', { class: 'photo-prev', alt: '', referrerpolicy: 'no-referrer' });
      const mg = h('div', { class: 'muted small', style: 'margin:6px 0' });
      const b = h('button', { class: 'secondary wide', type: 'button', onclick: () => f.click() });
      const d = h('button', { class: 'ghost wide', type: 'button', onclick: () => { w[k] = ''; w[kid] = ''; rf(); } }, 'Odebrat fotku (' + label + ')');
      const rf = () => {
        const u = w[k] || (w[kid] ? w[kth] : '');
        pv.style.display = u ? 'block' : 'none';
        if (u) pv.src = u;
        d.style.display = u ? '' : 'none';
        b.textContent = u ? '📷 Vyfotit znovu (' + label + ')' : '📷 Přidat fotku (' + label + ')';
        mg.textContent = w[k] ? 'Fotka (' + label + ') je připravená.' : (w[kid] ? 'Použije se stejná fotka (' + label + ') jako u předvyplněného zboží.' : 'Fotka (' + label + ') je nepovinná.');
      };
      f.addEventListener('change', async () => {
        const fl = f.files && f.files[0];
        if (!fl) return;
        try { setBusy(1); w[k] = await fileToDataUrl(fl, 1000, 0.7); rf(); }
        catch (e) { err = 'Fotku se nepodařilo zpracovat.'; draw(); }
        finally { setBusy(-1); }
      });
      rf();
      return h('div', { class: 'photo2' }, h('label', { style: 'margin-top:0' }, 'Fotka ' + label + ' (nepovinné)'), pv, mg, f, b, d);
    };
    // fotky poškození (nepovinné, až MAX_DMG; nekopírují se z jiného zboží)
    const fileD = h('input', { type: 'file', accept: 'image/*', capture: 'environment', hidden: true });
    const dmgBox = h('div', { class: 'photo2' });
    const rfD = () => {
      dmgBox.replaceChildren(
        h('label', { style: 'margin-top:0' }, 'Fotky poškození (nepovinné, ' + w.dmg.length + '/' + MAX_DMG + ')'),
        w.dmg.length ? h('div', { class: 'dmg-grid' }, w.dmg.map((u, i) => h('div', { class: 'dmg-cell' },
          h('img', { src: u, alt: '' }),
          h('button', { type: 'button', class: 'dmg-x', 'aria-label': 'Odebrat', onclick: () => { w.dmg.splice(i, 1); rfD(); } }, '✕')))) : null,
        fileD,
        w.dmg.length < MAX_DMG ? h('button', { class: 'secondary wide', type: 'button', onclick: () => fileD.click() }, '📷 Přidat fotku poškození') : null);
    };
    fileD.addEventListener('change', async () => {
      const fl = fileD.files && fileD.files[0];
      fileD.value = '';
      if (!fl || w.dmg.length >= MAX_DMG) return;
      try { setBusy(1); w.dmg.push(await fileToDataUrl(fl, 1000, 0.7)); rfD(); }
      catch (e) { err = 'Fotku se nepodařilo zpracovat.'; draw(); }
      finally { setBusy(-1); }
    });
    rfD();
    const back = [extra(2, 'zezadu'), extra(3, 'vnitřek'), extra(4, 'materiál (štítek)'), dmgBox];
    return [prev, msgEl, file,
      h('button', { class: 'secondary wide', onclick: () => file.click() }, w.photo || w.photoId ? '📷 Vyfotit znovu' : '📷 Vyfotit'),
      back,
      !w.photo && !w.photoId ? h('button', { class: 'ghost wide', onclick: () => { w.noPhoto = true; next(); } }, 'Pokračovat bez fotky') : null,
      nav(() => {
        if (!w.photo && !w.photoId) { err = 'Vyfoť zboží, nebo pokračuj bez fotky.'; return draw(); }
        next();
      })];
  }

  function stepConfirm() {
    const u = w.photo || (w.photoId ? w.fromThumb : '');
    const noteArea = h('textarea', { placeholder: 'Poznámka k tomuto zboží (nepovinné)', maxlength: '500' }, w.note);
    noteArea.addEventListener('input', () => { w.note = noteArea.value; });
    const crateSel = h('select', null,
      h('option', { value: '0' }, '— bez bedýnky —'),
      crateNums().map((n) => h('option', { value: String(n) }, crateLabel(n) + (crateInfo(n).name ? ' · ' + crateInfo(n).name : ''))));
    crateSel.value = String(w.crate || 0);
    crateSel.addEventListener('change', () => { w.crate = Number(crateSel.value); });
    const qtyInp = h('input', { type: 'number', inputmode: 'numeric', min: '1', step: '1', value: String(w.qty) });
    qtyInp.addEventListener('input', () => { w.qty = Math.min(10000, Math.max(1, Math.floor(Number(qtyInp.value) || 1))); });
    return [
      u ? h('img', { class: 'photo-prev', src: u, alt: '', referrerpolicy: 'no-referrer' }) : null,
      h('dl', { class: 'kv' },
        h('dt', null, 'Typ'), h('dd', null, w.typ + (w.newType ? ' (nový)' : '')),
        w.mat ? [h('dt', null, 'Materiál'), h('dd', null, w.mat)] : null,
        h('dt', null, 'Barva'), h('dd', null, w.barva),
        h('dt', null, 'Velikost'), h('dd', null, w.velikost),
        h('dt', null, 'Kód'), h('dd', null, w.noCode ? '(interní kód přidělí systém)' : w.ean),
        h('dt', null, 'Skladem'), h('dd', null, h('div', { class: 'row' }, qtyInp, h('span', { class: 'fixed' }, 'ks')))),
      h('label', null, 'Bedýnka (nepovinné)'), crateSel,
      h('label', null, 'Poznámka (nepovinné)'), noteArea,
      nav((ev) => {
        // okamžitá odezva: zboží se v apce založí hned, fotka a data jdou na server na pozadí
        const code = w.noCode ? nextLocalCode() : w.ean;
        if (S.items.some((x) => x.ean === code)) { err = 'Zboží s kódem ' + code + ' už existuje.'; draw(); return; }
        const payload = {
          ean: w.ean, noCode: w.noCode, typ: w.typ, mat: w.mat, barva: w.barva, velikost: w.velikost,
          note: w.note.trim(), crate: w.crate || undefined, ks: w.qty,
          photo: w.photo || undefined, photoId: !w.photo && w.photoId ? w.photoId : undefined,
          photo2: w.photo2 || undefined, photo2Id: !w.photo2 && w.photo2Id ? w.photo2Id : undefined,
          photo3: w.photo3 || undefined, photo3Id: !w.photo3 && w.photo3Id ? w.photo3Id : undefined,
          photo4: w.photo4 || undefined, photo4Id: !w.photo4 && w.photo4Id ? w.photo4Id : undefined,
          damage: w.dmg.length ? w.dmg.slice() : undefined
        };
        if (!S.types.includes(w.typ)) S.types.push(w.typ);
        if (w.photo) thumbs[code] = w.photo;
        if (w.photo2) thumbs2[code] = w.photo2;
        if (w.photo3) thumbs3[code] = w.photo3;
        if (w.photo4) thumbs4[code] = w.photo4;
        const tmpDmg = w.dmg.map((u, i) => { const id = 'tmp' + Date.now() + '_' + i; dmgThumbs[id] = u; return id; });
        if (w.crate) localStorage.setItem(LS_CRATE, String(w.crate));
        const it = upsertItem({ ean: code, typ: w.typ, mat: w.mat, barva: w.barva, velikost: w.velikost, ks: w.qty,
          crates: w.crate ? { [w.crate]: w.qty } : {}, note: w.note.trim(), foto: !w.photo && w.photoId ? w.photoId : '', foto2: !w.photo2 && w.photo2Id ? w.photo2Id : '', foto3: !w.photo3 && w.photo3Id ? w.photo3Id : '', foto4: !w.photo4 && w.photo4Id ? w.photo4Id : '', dmg: tmpDmg, updated: '' });
        toast('Založeno: ' + itemName(it) + ', ' + it.velikost + ' (' + it.ks + ' ks)');
        if (batch && w.crate === batch.crate) { batch.count += it.ks; updateBatchBar(); }
        sheet.close();
        enqueue('create', payload).then((r) => {
          if (r.types) S.types = r.types;
          (r.item.dmg || []).forEach((id, i) => { if (tmpDmg[i] && dmgThumbs[tmpDmg[i]]) dmgThumbs[id] = dmgThumbs[tmpDmg[i]]; });
          if (r.item.ean !== code) {                     // server přidělil jiný interní kód
            if (thumbs[code]) { thumbs[r.item.ean] = thumbs[code]; delete thumbs[code]; }
            if (thumbs2[code]) { thumbs2[r.item.ean] = thumbs2[code]; delete thumbs2[code]; }
            if (thumbs3[code]) { thumbs3[r.item.ean] = thumbs3[code]; delete thumbs3[code]; }
            if (thumbs4[code]) { thumbs4[r.item.ean] = thumbs4[code]; delete thumbs4[code]; }
            removeItem(code); upsertItem(r.item);
          } else if (opPending === 0) upsertItem(r.item);
          else upsertItem({ ean: code, foto: r.item.foto, foto2: r.item.foto2 || '', foto3: r.item.foto3 || '', foto4: r.item.foto4 || '', dmg: r.item.dmg || [], updated: r.item.updated });
        }).catch((e) => {
          removeItem(code); delete thumbs[code]; delete thumbs2[code]; delete thumbs3[code]; delete thumbs4[code];
          toast('Zboží ' + itemName(it) + ' (' + it.velikost + ') se nepodařilo uložit: ' + ((e && e.message) || 'chyba') + ' Založ ho prosím znovu.', true);
          resync();
        });
      }, 'Založit')
    ];
  }

  function draw() {
    const stepFn = [stepType, stepColor, stepSize, stepPhoto, stepConfirm][w.step];
    sheet.replace([head(), stepFn()]);
  }

  sheet = openSheet([], { onClose: () => { paused = false; }, sticky: true });
  draw();
}

/* ---------------- přehled ---------------- */

const LIST_LIMIT = 80;
let listLimit = LIST_LIMIT;

function renderList() {
  const listEl = $('#list');
  if (!listEl) return;
  document.querySelectorAll('#list-seg button').forEach((b) => b.classList.toggle('on', b.dataset.lv === listMode));
  $('#list-filters').hidden = listMode !== 'items';
  if (listMode === 'crates') { renderCrates(); return; }
  if (listMode === 'listed') { renderListed(); return; }
  const sel = $('#filter-type');
  sel.replaceChildren(h('option', { value: '' }, 'Všechny typy'), ...S.types.map((t) => h('option', { value: t }, t)));
  // zvolený typ se pamatuje (i po zavření apky); dokud nejsou načtené typy, nic se nemaže
  sel.value = S.types.includes(filterTyp) ? filterTyp : '';

  const total = S.items.reduce((a, i) => a + i.ks, 0);
  $('#totals').textContent = S.items.length + ' položek · ' + total + ' ks celkem';

  const words = queryWords($('#search').value);
  const typ = sel.value;
  const all = sortedItems(S.items.filter((it) => (!typ || it.typ === typ) && matches(it, words)));
  if (!all.length) {
    listEl.replaceChildren(h('div', { class: 'empty' }, S.items.length ? 'Nic nenalezeno.' : 'Sklad je zatím prázdný. Naskenuj první kus.'));
    return;
  }
  const sums = {};
  all.forEach((x) => { sums[x.typ] = (sums[x.typ] || 0) + x.ks; });
  const shown = all.slice(0, listLimit);
  const out = [];
  let curTyp = null;
  shown.forEach((it) => {
    if (it.typ !== curTyp) {
      curTyp = it.typ;
      out.push(h('div', { class: 'group-h' }, h('span', null, curTyp), h('span', null, sums[curTyp] + ' ks')));
    }
    out.push(h('div', { class: 'item', onclick: () => openDetail(it.ean) },
      thumbEl(it, 160),
      h('div', { class: 'main' },
        h('div', { class: 'name' }, it.barva + ' · vel. ' + it.velikost),
        h('div', { class: 'sub' }, subText(it)),
        listingsOf(it.ean).length ? h('div', { class: 'sub listed' }, listingsText(it.ean)) : null),
      h('div', { class: 'badge' + (it.ks === 0 ? ' zero' : '') }, it.ks)));
  });
  if (all.length > shown.length) {
    out.push(h('div', { style: 'padding:8px 12px' }, h('button', { class: 'secondary wide', onclick: () => { listLimit += LIST_LIMIT; renderList(); } },
      'Zobrazit dalších (' + (all.length - shown.length) + ')')));
  }
  listEl.replaceChildren(...out);
}

/* ---------------- obaly ---------------- */

function packNumInput(value, ph) {
  return h('input', { type: 'number', inputmode: 'numeric', min: '0', step: '1', value: value === undefined ? '' : String(value), placeholder: ph || '' });
}

function renderPacks() {
  const box = $('#view-packs');
  if (!box) return;
  const low = (p) => p.min > 0 && p.qty < p.min;
  const total = S.packs.reduce((a, p) => a + p.qty, 0);
  const cards = S.packs.map((p) =>
    h('div', { class: 'pack-card' + (low(p) ? ' low' : '') },
      h('div', { class: 'pk-main' },
        h('div', { class: 'pk-name' }, p.name, h('span', { class: 'muted small' }, p.dim ? '  ' + p.dim : '')),
        h('div', { class: 'muted small' }, p.min > 0 ? 'minimum ' + p.min + ' ks' + (low(p) ? ' · POD MINIMEM' : '') : 'minimum nenastaveno')),
      h('div', { class: 'pk-qty' }, p.qty, h('small', null, ' ks')),
      h('div', { class: 'pk-btns' },
        h('button', { class: 'fixed', onclick: () => packStock(p) }, '＋ Naskladnit'),
        h('button', { class: 'fixed secondary', onclick: () => packEdit(p) }, 'Upravit'))));
  box.replaceChildren(
    h('header', { class: 'list-head' }, h('div', { class: 'totals' }, 'Obaly · ' + total + ' ks celkem')),
    S.packs.length ? h('div', { class: 'pack-list' }, cards) : h('div', { class: 'empty' }, 'Zatím žádné obaly. Přidej první velikost.'),
    h('div', { style: 'padding:8px 16px 24px' }, h('button', { class: 'secondary wide', onclick: packNew }, '＋ Přidat novou velikost obalu')));
}

function packNumInputValue(v) { const n = Number(String(v).replace(/\s+/g, '')); return n; }

function packStock(p) {
  let sheet;
  const qty = packNumInput('', 'počet kusů');
  qty.min = '1';
  const quick = h('div', { class: 'chips' }, [10, 50, 100, 200].map((n) => h('button', { class: 'chip', onclick: () => { qty.value = String(n); } }, '+' + n)));
  const go = h('button', { class: 'wide', style: 'margin-top:12px', onclick: () => {
    const n = Math.floor(packNumInputValue(qty.value) || 0);
    if (n < 1) { toast('Zadej počet kusů, které přibyly.', true); return; }
    packDelta(p.name, n);
    toast('Naskladněno ' + n + ' ks (' + p.name + ').');
    sheet.close();
    enqueue('packAdd', { name: p.name, qty: n }).then((r) => settlePacks(r.packs)).catch(opFail);
  } }, 'Naskladnit');
  sheet = openSheet([
    h('h2', null, 'Naskladnit obal ' + p.name), h('div', { class: 'muted' }, 'Teď skladem: ' + p.qty + ' ks. Zadané kusy se k nim přičtou.'),
    h('label', null, 'Kolik kusů přibylo'), qty, quick, go,
    h('button', { class: 'ghost wide', onclick: () => sheet.close() }, 'Zrušit')]);
}

function packEdit(p) {
  let sheet;
  const qty = packNumInput(p.qty), min = packNumInput(p.min || '', 'bez upozornění');
  const dim = h('input', { value: p.dim, maxlength: '40', placeholder: 'např. 35 × 45 cm' });
  sheet = openSheet([
    h('h2', null, 'Upravit obal ' + p.name),
    h('label', null, 'Skladem (přesný počet)'), qty,
    h('div', { class: 'muted small' }, 'Přepíše aktuální stav (oprava inventury). Pro přibývající kusy použij Naskladnit.'),
    h('label', null, 'Rozměr'), dim,
    h('label', null, 'Minimum (upozornění při nižší zásobě)'), min,
    h('button', { class: 'wide', style: 'margin-top:14px', onclick: () => {
      const q = qty.value === '' ? null : packNumInputValue(qty.value);
      const m = min.value === '' ? 0 : packNumInputValue(min.value);
      if ((q !== null && (!isFinite(q) || q < 0 || Math.floor(q) !== q)) || !isFinite(m) || m < 0 || Math.floor(m) !== m) { toast('Počet musí být celé číslo od 0.', true); return; }
      const cur = S.packs.find((x) => x.name === p.name);
      if (cur) { if (q !== null) cur.qty = q; cur.dim = dim.value.trim(); cur.min = m; persist(); if (view === 'packs') renderPacks(); }
      toast('Uloženo.');
      sheet.close();
      enqueue('packSet', { name: p.name, qty: qty.value, dim: dim.value, min: min.value }).then((r) => settlePacks(r.packs)).catch(opFail);
    } }, 'Uložit'),
    h('button', { class: 'ghost wide', onclick: () => sheet.close() }, 'Zrušit')]);
}

function packNew() {
  let sheet;
  const name = h('input', { maxlength: '20', placeholder: 'např. XXL', autocomplete: 'off' });
  const dim = h('input', { maxlength: '40', placeholder: 'např. 50 × 60 cm' });
  const qty = packNumInput('0'), min = packNumInput('', 'bez upozornění');
  sheet = openSheet([
    h('h2', null, 'Nová velikost obalu'),
    h('label', null, 'Název'), name, h('label', null, 'Rozměr'), dim,
    h('label', null, 'Počáteční počet kusů'), qty, h('label', null, 'Minimum (nepovinné)'), min,
    h('button', { class: 'wide', style: 'margin-top:14px', onclick: () => {
      const nm = name.value.trim();
      const q = qty.value === '' ? 0 : packNumInputValue(qty.value);
      const m = min.value === '' ? 0 : packNumInputValue(min.value);
      if (!nm) { toast('Zadej název velikosti obalu.', true); return; }
      if (S.packs.some((x) => x.name.toLowerCase() === nm.toLowerCase())) { toast('Obal ' + nm + ' už existuje.', true); return; }
      if (!isFinite(q) || q < 0 || Math.floor(q) !== q || !isFinite(m) || m < 0 || Math.floor(m) !== m) { toast('Počet musí být celé číslo od 0.', true); return; }
      S.packs.push({ name: nm, dim: dim.value.trim(), qty: q, min: m }); persist(); renderPacks();
      toast('Obal přidán.');
      sheet.close();
      enqueue('packNew', { name: nm, dim: dim.value, qty: qty.value, min: min.value }).then((r) => settlePacks(r.packs)).catch(opFail);
    } }, 'Přidat'),
    h('button', { class: 'ghost wide', onclick: () => sheet.close() }, 'Zrušit')]);
}

/* ---------------- přehled bedýnek ---------------- */

// c -> [{ it, n }]; klíč 0 = kusy mimo bedýnky
function crateContents() {
  const m = { 0: [] };
  S.items.forEach((it) => {
    cratesOf(it).forEach((c) => { (m[c] = m[c] || []).push({ it, n: it.crates[c] }); });
    const un = it.ks - cratesSum(it);
    if (un > 0) m[0].push({ it, n: un });
  });
  return m;
}

// Přehled → Vystavené: zboží vystavené k prodeji, seskupené podle místa; u každého kdo, kolik ks, od kdy a bedýnky
function renderListed() {
  const rows = S.listings.map((l) => ({ l, it: S.items.find((x) => x.ean === l.ean) })).filter((r) => r.it);
  const places = {};
  rows.forEach((r) => { (places[r.l.where] = places[r.l.where] || []).push(r); });
  const names = Object.keys(places).sort((a, b) => a.localeCompare(b, 'cs'));
  const total = rows.reduce((a, r) => a + r.l.qty, 0);
  $('#totals').textContent = rows.length ? total + ' ks vystaveno · ' + rows.length + ' vystavení · ' + names.length + (names.length === 1 ? ' místo' : names.length < 5 ? ' místa' : ' míst') : 'Nic není vystaveno';
  if (!rows.length) {
    $('#list').replaceChildren(h('div', { class: 'empty' }, 'Zatím není nic vystaveno. Vystavení přidáš v detailu zboží (tlačítko 📣 Vystavit).'));
    return;
  }
  const out = [];
  names.forEach((n) => {
    const g = places[n].sort((a, b) => String(b.l.date).localeCompare(String(a.l.date)) || a.it.typ.localeCompare(b.it.typ, 'cs'));
    out.push(h('div', { class: 'group-h' }, h('span', null, n), h('span', null, g.reduce((a, r) => a + r.l.qty, 0) + ' ks')));
    g.forEach(({ l, it }) => out.push(h('div', { class: 'item', onclick: () => openDetail(it.ean) },
      thumbEl(it, 160),
      h('div', { class: 'main' },
        h('div', { class: 'name' }, it.typ + ' · ' + it.barva + ' · vel. ' + it.velikost),
        h('div', { class: 'sub' }, 'Vystavil: ' + l.who + ' · od ' + czDate(l.date)),
        h('div', { class: 'sub' }, 'Bedýnky: ' + (cratesText(it) || 'bez bedýnky'))),
      h('div', { class: 'badge' }, l.qty))));
  });
  $('#list').replaceChildren(...out);
}

function renderCrates() {
  const m = crateContents();
  const nums = Object.keys(m).map(Number).filter((c) => c > 0 && m[c].length).sort((a, b) => a - b);
  const sum = (c) => m[c].reduce((a, x) => a + x.n, 0);
  const inCrates = nums.reduce((a, c) => a + sum(c), 0);
  $('#totals').textContent = nums.length + ' bedýnek · ' + inCrates + ' ks v bedýnkách' + (m[0].length ? ' · ' + sum(0) + ' ks bez bedýnky' : '');
  const empty = crateNums().filter((c) => !m[c] || !m[c].length);
  const card = (c) => h('button', { class: 'crate-card' + (c === 0 ? ' none' : ''), onclick: () => openCrate(c) },
    h('div', { class: 'cc-name' }, c === 0 ? 'Bez bedýnky' : crateLabel(c)),
    c > 0 && crateInfo(c).name ? h('div', { class: 'cc-sub' }, crateInfo(c).name) : null,
    h('div', { class: 'cc-ks' }, sum(c) + ' ks'),
    h('div', { class: 'cc-sub' }, m[c].length + (m[c].length === 1 ? ' položka' : m[c].length < 5 ? ' položky' : ' položek')));
  const out = [h('button', { class: 'secondary wide', style: 'margin-bottom:10px', onclick: () => openCrateForm(null) }, '➕ Nová bedýnka')];
  if (!nums.length && !m[0].length) out.push(h('div', { class: 'empty' }, 'Zatím není nic ve skladu.'));
  else out.push(h('div', { class: 'crate-cards' }, nums.map(card), m[0].length ? card(0) : null));
  if (empty.length) {
    out.push(h('div', { class: 'muted small', style: 'padding:12px 0 6px' }, 'Prázdné bedýnky (klepnutím upravíš nebo smažeš):'));
    out.push(h('div', { class: 'empty-crates' }, empty.map((c) => h('button', { class: 'secondary mini', onclick: () => openCrate(c) }, crateLabel(c) + (crateInfo(c).name ? ' · ' + crateInfo(c).name : '')))));
  }
  $('#list').replaceChildren(...out);
}

// formulář nové (c = null) nebo upravované bedýnky: číslo, název, poznámka; smazat jde jen prázdnou
function openCrateForm(c, done) {
  const cur = c ? crateInfo(c) : null;
  const next = crateNums().reduce((m, n) => Math.max(m, n), 0) + 1;
  const num = h('input', { type: 'number', inputmode: 'numeric', min: '1', max: '9999', step: '1', placeholder: String(next) });
  const name = h('input', { type: 'text', maxlength: '40', placeholder: 'např. Mikiny zima', value: cur ? cur.name : '' });
  const note = h('textarea', { maxlength: '200', rows: '2', placeholder: 'např. police vlevo' }, cur ? cur.note : '');
  const errBox = h('div');
  let sheet;
  const fail = (e) => { errBox.replaceChildren(h('div', { class: 'errbox' }, (e && e.message) || 'Chyba.')); };
  const save = async () => {
    try {
      let r;
      if (c) r = await api('crateEdit', { num: c, name: name.value, note: note.value });
      else r = await api('crateNew', { num: num.value.trim() === '' ? undefined : num.value, name: name.value, note: note.value });
      S.crates = normState({ crates: r.crates }).crates; persist();
      toast(c ? 'Bedýnka uložena.' : 'Vytvořena bedýnka ' + crateLabel(r.n) + '.');
      sheet.close();
      if (done) done();
      if (view === 'list') renderList();
    } catch (e) { if (e && e.code === 'AUTH') handleError(e); else fail(e); }
  };
  const del = async () => {
    try {
      const r = await api('crateDelete', { num: c });
      S.crates = normState({ crates: r.crates }).crates; persist();
      toast('Bedýnka ' + crateLabel(c) + ' smazána.');
      sheet.close();
      if (done) done();
      if (view === 'list') renderList();
    } catch (e) { if (e && e.code === 'AUTH') handleError(e); else fail(e); }
  };
  sheet = openSheet([
    h('h2', null, c ? 'Upravit bedýnku ' + crateLabel(c) : 'Nová bedýnka'),
    c ? null : h('label', null, 'Číslo (prázdné = další volné: H' + next + ')'),
    c ? null : num,
    h('label', null, 'Název (nepovinné)'), name,
    h('label', null, 'Poznámka (nepovinné)'), note,
    errBox,
    h('div', { class: 'actions' },
      h('button', { class: 'secondary', onclick: () => sheet.close() }, 'Zrušit'),
      h('button', { onclick: save }, c ? 'Uložit' : 'Vytvořit')),
    c ? h('button', { class: 'ghost wide', style: 'color:#b91c1c', onclick: del }, 'Smazat bedýnku (jen prázdnou)') : null
  ], { sticky: true });
}

function openCrate(c) {
  let sheet, moving = null;
  const draw = () => {
    const m = crateContents();
    const rows = m[c] || [];
    const total = rows.reduce((a, x) => a + x.n, 0);
    if (moving) { drawMove(); return; }
    const sorted = rows.slice().sort((a, b) => sortedItems([a.it, b.it])[0] === a.it ? -1 : 1);
    sheet.replace([
      h('h2', null, c === 0 ? 'Zboží bez bedýnky' : 'Bedýnka ' + crateLabel(c)),
      h('div', { class: 'muted' }, (c > 0 && crateInfo(c).name ? crateInfo(c).name + ' · ' : '') + total + ' ks · ' + rows.length + ' položek'),
      c > 0 && crateInfo(c).note ? h('div', { class: 'muted small' }, crateInfo(c).note) : null,
      h('div', { class: 'picker-list' }, sorted.length ? sorted.map((x) =>
        h('div', { class: 'item', style: 'margin:0', onclick: () => openDetail(x.it.ean, { onClose: () => { if (sheet) draw(); } }) },
          thumbEl(x.it, 160),
          h('div', { class: 'main' },
            h('div', { class: 'name' }, itemName(x.it)),
            h('div', { class: 'sub' }, 'vel. ' + x.it.velikost + (x.it.mat ? ' · ' + x.it.mat : '') + ' · ' + x.it.ean + (x.it.ks !== x.n ? ' · celkem ' + x.it.ks + ' ks' : ''))),
          h('div', { class: 'col' },
            h('div', { class: 'badge' }, x.n),
            h('button', { class: 'fixed secondary mini', onclick: (ev) => { ev.stopPropagation(); moving = x; draw(); } }, 'Přesunout')))
      ) : h('div', { class: 'empty' }, 'Bedýnka je prázdná.')),
      h('div', { class: 'actions' },
        c > 0 ? h('button', { class: 'secondary', onclick: () => openCrateForm(c, () => { if (!S.crates.some((x) => x.n === c)) sheet.close(); else draw(); }) }, 'Upravit bedýnku') : null,
        h('button', { class: 'secondary', onclick: () => sheet.close() }, 'Zavřít'))
    ]);
  };
  const drawMove = () => {
    const x = moving;
    const cur = (crateContents()[c] || []).find((r) => r.it.ean === x.it.ean);
    if (!cur) { moving = null; draw(); return; }
    const qty = h('input', { type: 'number', inputmode: 'numeric', min: '1', max: String(cur.n), step: '1', value: String(cur.n) });
    const go = async (to) => {
      const n = Math.floor(Number(qty.value) || 0);
      if (n < 1 || n > cur.n) { toast('Počet musí být 1 až ' + cur.n + '.', true); return; }
      try {
        const r = await api('moveCrate', { ean: x.it.ean, from: c, to, qty: n });
        upsertItem(r.item);
        toast('Přesunuto ' + n + ' ks → ' + (to ? crateLabel(to) : 'bez bedýnky'));
        moving = null; draw();
      } catch (e) { handleError(e); }
    };
    const grid = h('div', { class: 'crate-grid' }, crateNums().filter((n) => n !== c).map((n) =>
      h('button', { class: 'crate' + (x.it.crates[n] ? ' has' : ''), onclick: () => go(n) }, crateLabel(n), x.it.crates[n] ? h('small', null, '×' + x.it.crates[n]) : null)));
    sheet.replace([
      h('h2', null, 'Přesunout z ' + (c === 0 ? 'nezařazených' : crateLabel(c))),
      h('div', { class: 'muted' }, itemName(x.it) + ' · vel. ' + x.it.velikost),
      h('label', null, 'Kolik kusů (max. ' + cur.n + ')'), qty,
      h('label', null, 'Do které bedýnky?'), grid,
      c !== 0 ? h('button', { class: 'secondary wide', style: 'margin-top:10px', onclick: () => go(0) }, 'Bez bedýnky') : null,
      h('button', { class: 'ghost wide', onclick: () => { moving = null; draw(); } }, 'Zpět')
    ]);
  };
  sheet = openSheet([], { onClose: () => { if (view === 'list') renderList(); } });
  draw();
}

// editor rozdělení po bedýnkách v detailu zboží
function crateEditor(it, onSaved) {
  const cr = Object.assign({}, it.crates);
  const box = h('div');
  const status = h('div');
  const rows = h('div');
  const addSel = h('select', null, crateNums().map((n) => h('option', { value: String(n) }, crateLabel(n) + (crateInfo(n).name ? ' · ' + crateInfo(n).name : ''))));
  const addNum = h('input', { type: 'number', inputmode: 'numeric', min: '1', step: '1', value: '1', style: 'max-width:90px' });
  const sum = () => Object.values(cr).reduce((a, n) => a + n, 0);
  const draw = () => {
    const nums = Object.keys(cr).map(Number).sort((a, b) => a - b);
    rows.replaceChildren(...nums.map((c) => {
      const inp = h('input', { type: 'number', inputmode: 'numeric', min: '0', step: '1', value: String(cr[c]), style: 'max-width:90px' });
      inp.addEventListener('input', () => { cr[c] = Math.max(0, Math.floor(Number(inp.value) || 0)); upd(); });
      return h('div', { class: 'row', style: 'margin-bottom:6px' },
        h('div', { class: 'fixed', style: 'min-width:56px;font-weight:700' }, crateLabel(c)), inp,
        h('button', { class: 'fixed secondary', style: 'min-height:40px', onclick: () => { delete cr[c]; draw(); } }, '✕'));
    }));
    upd();
  };
  const upd = () => {
    const un = it.ks - sum();
    status.replaceChildren(h('div', { class: un < 0 ? 'errbox' : 'muted small' },
      un < 0 ? 'Součet v bedýnkách (' + sum() + ') je větší než celkový počet (' + it.ks + ').' : 'V bedýnkách: ' + sum() + ' ks · bez bedýnky: ' + un + ' ks'));
  };
  draw();
  box.append(
    h('label', null, 'Rozdělení po bedýnkách'),
    rows, status,
    h('div', { class: 'row', style: 'margin-top:8px' }, addSel, addNum,
      h('button', { class: 'fixed secondary', onclick: () => {
        const c = Number(addSel.value);
        cr[c] = (cr[c] || 0) + Math.max(1, Math.floor(Number(addNum.value) || 1));
        draw();
      } }, 'Přidat')),
    h('button', { class: 'secondary wide', style: 'margin-top:8px', onclick: async (ev) => {
      const b = ev.currentTarget; b.disabled = true;
      try {
        const r = await api('setCrates', { ean: it.ean, crates: cr });
        upsertItem(r.item);
        toast('Bedýnky uloženy.');
        onSaved();
      } catch (e) { b.disabled = false; handleError(e); }
    } }, 'Uložit bedýnky'));
  return box;
}

// výběr z číselníku (jména / místa) s možností „➕ Nové…“; get() vrací zvolený text ('' = nic)
function namePicker(list, current, newLabel, ph) {
  const sel = h('select');
  const fill = (val) => {
    sel.replaceChildren(h('option', { value: '' }, '— vyber —'), ...list.map((m) => h('option', { value: m }, m)), h('option', { value: '__new__' }, newLabel));
    sel.value = list.includes(val) ? val : '';
  };
  fill(current);
  const nameIn = h('input', { type: 'text', maxlength: '40', placeholder: ph, style: 'display:none;margin-top:6px' });
  sel.addEventListener('change', () => { nameIn.style.display = sel.value === '__new__' ? 'block' : 'none'; if (sel.value === '__new__') nameIn.focus(); });
  return { box: h('div', null, sel, nameIn), get: () => (sel.value === '__new__' ? nameIn.value.trim() : sel.value) };
}

const LS_WHO = 'sklad_last_who', LS_WHERE = 'sklad_last_where';

// Vystaveno: kdo, kde, kdy a kolik kusů; evidence se ukládá do listu Vystavení
function listingSection(it, redraw) {
  const list = listingsOf(it.ean);
  const ex = exposedSum(it.ean);
  const rows = list.map((l) => h('div', { class: 'listing-row' },
    h('div', null, h('b', null, l.qty + ' ks'), ' · ' + l.where + ' · ' + l.who, h('div', { class: 'muted small' }, 'od ' + czDate(l.date))),
    h('button', { class: 'ghost fixed', onclick: async (ev) => {
      const b = ev.currentTarget; b.disabled = true;
      try { const r = await api('listRemove', { id: l.id }); S.listings = normState({ listings: r.listings }).listings; persist(); renderList(); toast('Sundáno z vystavení.'); redraw(); }
      catch (e) { b.disabled = false; handleError(e); }
    } }, 'Sundat')));
  const free = Math.max(it.ks - ex, 0);
  const whoP = namePicker(S.whos, localStorage.getItem(LS_WHO) || '', '➕ Nové jméno…', 'jméno, kdo vystavil');
  const whereP = namePicker(S.wheres, localStorage.getItem(LS_WHERE) || '', '➕ Nové místo…', 'např. Vinted');
  const qty = h('input', { type: 'number', inputmode: 'numeric', min: '1', step: '1', value: '1' });
  const date = h('input', { type: 'date', value: new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10) });
  const msg = h('div', { class: 'muted small', style: 'min-height:1.2em' });
  const form = h('div', { class: 'listing-form', style: 'display:none' },
    h('label', null, 'Kdo vystavil'), whoP.box,
    h('label', null, 'Kde'), whereP.box,
    h('div', { class: 'row' }, h('div', null, h('label', null, 'Kolik ks'), qty), h('div', null, h('label', null, 'Kdy'), date)),
    msg,
    h('button', { onclick: async (ev) => {
      const b = ev.currentTarget;
      const who = whoP.get(), where = whereP.get();
      if (!who) { msg.textContent = 'Vyber nebo zadej, kdo vystavil.'; return; }
      if (!where) { msg.textContent = 'Vyber nebo zadej, kde je zboží vystaveno.'; return; }
      b.disabled = true;
      try {
        const r = await api('listAdd', { ean: it.ean, who, where, qty: Number(qty.value), date: date.value });
        S.listings = normState({ listings: r.listings }).listings; S.whos = r.whos; S.wheres = r.wheres; persist();
        localStorage.setItem(LS_WHO, who); localStorage.setItem(LS_WHERE, where);
        renderList(); toast('Vystaveno.'); redraw();
      } catch (e) { b.disabled = false; if (e && e.code === 'AUTH') handleError(e); else msg.textContent = (e && e.message) || 'Chyba.'; }
    } }, 'Uložit vystavení'));
  const open = h('button', { class: 'secondary', disabled: free > 0 ? undefined : 'disabled', onclick: () => { form.style.display = 'block'; open.style.display = 'none'; box.append(form); } }, '📣 Vystavit' + (free > 0 ? '' : ' (nic volného)'));
  const box = h('div', { class: 'listing-box' },
    h('h3', null, 'Vystaveno' + (ex ? ': ' + ex + ' ks' : '')),
    rows.length ? rows : h('div', { class: 'muted small' }, 'Zatím nikde nevystaveno.'),
    open);
  return box;
}

function openDetail(ean, opts) {
  let sheet;
  let view = 'detail';
  const find = () => S.items.find((x) => x.ean === ean);
  const draw = () => {
    view = 'detail';
    const it = find();
    if (!it) { sheet.close(); return; }
    const big = thumbUrl(it, 800);
    const bigs = [thumbUrl(it, 800), thumbUrl2(it, 800), thumbUrl3(it, 800), thumbUrl4(it, 800)];
    const capt = ['Zepředu', 'Zezadu', 'Vnitřek', 'Materiál'];
    const have = [0, 1, 2, 3].filter((x) => bigs[x]);
    const mkImg = (x) => h('img', { class: 'photo-prev zoomable', src: bigs[x], alt: '', referrerpolicy: 'no-referrer', onclick: () => openPhoto(it, x), onerror: (ev) => { ev.target.style.display = 'none'; } });
    const num = h('input', { type: 'number', inputmode: 'numeric', min: '0', step: '1', value: String(it.ks) });
    const adjust = async (d, btn) => {
      btn.disabled = true;
      try {
        let crate = 0;
        if (!(d === -1 && it.ks <= 0)) {
          const c = await askCrate(it, d);
          if (c === null) { btn.disabled = false; return; }
          crate = c;
        }
        const r = await api('scan', { ean, delta: d, crate: crate || undefined });
        if (r.blocked) toast('Stav je už 0 ks.', true);
        if (crate) localStorage.setItem(LS_CRATE, String(crate));
        upsertItem(r.item);
        draw();
      } catch (e) { btn.disabled = false; handleError(e); }
    };
    const minus = h('button', { class: 'secondary', onclick: (ev) => adjust(-1, ev.currentTarget) }, '−');
    const plus = h('button', { onclick: (ev) => adjust(1, ev.currentTarget) }, '+');
    sheet.replace([
      have.length > 1
        ? h('div', { class: 'photo-pair' }, have.map((x) => h('div', null, mkImg(x), h('div', { class: 'cap' }, capt[x]))))
        : (have.length ? mkImg(have[0]) : null),
      have.length ? h('div', { class: 'muted small', style: 'text-align:center;margin-top:4px' }, '🔍 Klepnutím otevřeš fotku ve velkém') : null,
      h('h2', { style: 'margin-top:12px' }, itemName(it)),
      dmgSection(it),
      listingSection(it, draw),
      h('dl', { class: 'kv' },
        h('dt', null, 'Velikost'), h('dd', null, it.velikost),
        it.mat ? [h('dt', null, 'Materiál'), h('dd', null, it.mat)] : null,
        h('dt', null, 'Kód'), h('dd', null, it.ean),
        h('dt', null, 'Bedýnky'), h('dd', null, cratesText(it) || '—'),
        h('dt', null, 'Poznámka'), h('dd', null, it.note || '—')),
      h('div', { class: 'stepper' }, minus, h('div', { class: 'num' }, it.ks), plus),
      h('label', null, 'Opravit celkový počet kusů'),
      h('div', { class: 'row' }, num,
        h('button', { class: 'fixed secondary', onclick: async (ev) => {
          const b = ev.currentTarget; b.disabled = true;
          try { const r = await api('setCount', { ean, count: Number(num.value) }); upsertItem(r.item); toast('Počet uložen.'); draw(); }
          catch (e) { b.disabled = false; handleError(e); }
        } }, 'Uložit')),
      crateEditor(it, draw),
      h('div', { class: 'actions' },
        h('button', { class: 'secondary', onclick: () => drawEdit() }, 'Upravit zboží / fotku / poznámku'),
        h('button', { class: 'secondary', onclick: () => openAd(it) }, '📣 Inzerát (text a fotky)'),
        h('button', { class: 'ghost', onclick: () => sheet.close() }, 'Zavřít'))
    ]);
  };

  // sekce Poškození v detailu: náhledy + přidání další fotky (ukládá se na pozadí)
  const dmgSection = (it) => {
    const ids = it.dmg || [];
    const file = h('input', { type: 'file', accept: 'image/*', capture: 'environment', hidden: true });
    file.addEventListener('change', async () => {
      const fl = file.files && file.files[0];
      file.value = '';
      if (!fl) return;
      try {
        setBusy(1);
        const url = await fileToDataUrl(fl, 1000, 0.7);
        const cur = find();
        if (!cur || (cur.dmg || []).length >= MAX_DMG) return;
        const tmp = 'tmp' + Date.now();
        dmgThumbs[tmp] = url;
        const ean0 = cur.ean;
        upsertItem({ ean: ean0, dmg: (cur.dmg || []).concat([tmp]) });
        draw();
        enqueue('addDamage', { ean: ean0, photo: url }).then((r) => {
          dmgThumbs[r.id] = url;
          const now = S.items.find((x) => x.ean === ean0);
          if (now) upsertItem({ ean: ean0, dmg: (now.dmg || []).map((x) => (x === tmp ? r.id : x)) });
          if (sheet && sheet.el.isConnected && view === 'detail') draw();
        }).catch((e) => {
          const now = S.items.find((x) => x.ean === ean0);
          if (now) upsertItem({ ean: ean0, dmg: (now.dmg || []).filter((x) => x !== tmp) });
          toast('Fotku poškození se nepodařilo uložit: ' + ((e && e.message) || 'chyba'), true);
          resync();
        });
      } catch (e) { toast('Fotku se nepodařilo zpracovat.', true); }
      finally { setBusy(-1); }
    });
    const urls = ids.map((id) => thumbDmg(id, 1600));
    return h('div', { class: 'photo2' },
      h('div', { class: 'muted small' }, 'Poškození (' + ids.length + '/' + MAX_DMG + ')'),
      ids.length ? h('div', { class: 'dmg-grid' }, ids.map((id, i) => h('div', { class: 'dmg-cell' },
        h('img', { src: thumbDmg(id, 400), alt: '', referrerpolicy: 'no-referrer', class: 'zoomable',
          onclick: () => openGallery(urls, ids.map((_, k) => 'poškození ' + (k + 1)), itemName(it) + ' · vel. ' + it.velikost, i),
          onerror: (ev) => { ev.target.style.display = 'none'; } })))) : null,
      file,
      ids.length < MAX_DMG ? h('button', { class: 'secondary wide', type: 'button', style: 'margin-top:8px', onclick: () => file.click() }, '📷 Přidat fotku poškození') : null);
  };

  const drawEdit = () => {
    view = 'edit';
    const it = find();
    const e = { photo: '', removePhoto: false, photo2: '', removePhoto2: false, photo3: '', removePhoto3: false, photo4: '', removePhoto4: false, removeDmg: [] };
    const typSel = h('select', null, S.types.map((t) => h('option', { value: t }, t)));
    typSel.value = it.typ;
    const eanInp = h('input', { value: it.ean, autocomplete: 'off', inputmode: 'text' });
    const barva = h('input', { value: it.barva });
    const velSel = h('select', null, S.sizes.map((s) => h('option', { value: s }, s)));
    velSel.value = it.velikost;
    const matSel = matPicker(it.mat);
    const noteArea = h('textarea', { maxlength: '500', placeholder: 'Poznámka k tomuto zboží' }, it.note || '');
    const prev = h('img', { class: 'photo-prev', alt: '', style: 'display:none', referrerpolicy: 'no-referrer' });
    const showPrev = () => { const u = e.photo || (e.removePhoto ? '' : thumbUrl(it, 800)); prev.style.display = u ? 'block' : 'none'; if (u) prev.src = u; };
    showPrev();
    const file = h('input', { type: 'file', accept: 'image/*', capture: 'environment', hidden: true });
    file.addEventListener('change', async () => {
      const f = file.files && file.files[0]; if (!f) return;
      try { setBusy(1); e.photo = await fileToDataUrl(f, 1000, 0.7); e.removePhoto = false; showPrev(); }
      catch (x) { toast('Fotku se nepodařilo zpracovat.', true); } finally { setBusy(-1); }
    });
    const extra = (n, label) => {
      const k = 'photo' + n, rk = 'removePhoto' + n, tu = [null, null, thumbUrl2, thumbUrl3, thumbUrl4][n];
      const pv = h('img', { class: 'photo-prev', alt: '', style: 'display:none', referrerpolicy: 'no-referrer' });
      const f = h('input', { type: 'file', accept: 'image/*', capture: 'environment', hidden: true });
      const b = h('button', { class: 'secondary wide', style: 'margin-top:8px', type: 'button', onclick: () => f.click() });
      const d = h('button', { class: 'ghost wide', type: 'button', onclick: () => { e[k] = ''; e[rk] = true; sp(); } }, 'Odebrat fotku (' + label + ')');
      const sp = () => {
        const u = e[k] || (e[rk] ? '' : tu(it, 800));
        pv.style.display = u ? 'block' : 'none'; if (u) pv.src = u;
        d.style.display = u ? '' : 'none';
        b.textContent = u ? '📷 Nová fotka (' + label + ')' : '📷 Přidat fotku (' + label + ')';
      };
      sp();
      f.addEventListener('change', async () => {
        const fl = f.files && f.files[0]; if (!fl) return;
        try { setBusy(1); e[k] = await fileToDataUrl(fl, 1000, 0.7); e[rk] = false; sp(); }
        catch (x) { toast('Fotku se nepodařilo zpracovat.', true); } finally { setBusy(-1); }
      });
      return h('div', { class: 'photo2' }, h('label', { style: 'margin-top:0' }, 'Fotka ' + label + ' (nepovinné)'), pv, f, b, d);
    };
    const extra2 = extra(2, 'zezadu'), extra3 = extra(3, 'vnitřek'), extra4 = extra(4, 'materiál (štítek)');
    const dmgEdit = h('div', { class: 'photo2' });
    const rfDe = () => {
      const ids = (it.dmg || []).filter((id) => !e.removeDmg.includes(id));
      dmgEdit.replaceChildren(
        h('label', { style: 'margin-top:0' }, 'Fotky poškození (' + ids.length + '/' + MAX_DMG + ')'),
        ids.length ? h('div', { class: 'dmg-grid' }, ids.map((id) => h('div', { class: 'dmg-cell' },
          h('img', { src: thumbDmg(id, 400), alt: '', referrerpolicy: 'no-referrer' }),
          h('button', { type: 'button', class: 'dmg-x', 'aria-label': 'Odebrat', onclick: () => { e.removeDmg.push(id); rfDe(); } }, '✕')))) : h('div', { class: 'muted small' }, 'Žádné. Nové přidáš v detailu zboží.'));
    };
    rfDe();
    const errBox = h('div');
    sheet.replace([
      h('h2', null, 'Upravit zboží'),
      h('label', { style: 'margin-top:0' }, 'Typ'), typSel,
      [h('label', null, 'Materiál'), matSel.box],
      h('label', null, 'Barva'), barva,
      h('label', null, 'Velikost'), velSel,
      h('label', null, 'Fotka zepředu'),
      prev, file,
      h('button', { class: 'secondary wide', style: 'margin-top:8px', onclick: () => file.click() }, '📷 Nová fotka'),
      extra2, extra3, extra4, dmgEdit,
      h('label', null, 'Poznámka (jen k tomuto EAN)'), noteArea,
      h('label', null, 'Kód (EAN)'), eanInp,
      h('div', { class: 'muted small' }, 'Změní se jen kód. Stav, fotka a bedýnky zůstanou. Kód musí být nový.'),
      errBox,
      h('div', { class: 'actions' },
        h('button', { onclick: async (ev) => {
          const b = ev.currentTarget; b.disabled = true;
          try {
            const newEan = eanInp.value.trim();
            const payload = { ean, newEan: newEan || undefined, typ: typSel.value, barva: barva.value.trim(), velikost: velSel.value, note: noteArea.value.trim(), photo: e.photo || undefined, photo2: e.photo2 || undefined, removePhoto2: e.removePhoto2 && !e.photo2 ? true : undefined, photo3: e.photo3 || undefined, removePhoto3: e.removePhoto3 && !e.photo3 ? true : undefined, photo4: e.photo4 || undefined, removePhoto4: e.removePhoto4 && !e.photo4 ? true : undefined, removeDmg: e.removeDmg.filter((x) => !String(x).startsWith('tmp')).length ? e.removeDmg.filter((x) => !String(x).startsWith('tmp')) : undefined };
            payload.mat = matSel.get();
            const r = await api('update', payload);
            S.types = r.types;
            if (r.item.ean !== ean) {          // změnil se kód: přesunout záznam i náhled
              S.items = S.items.filter((x) => x.ean !== ean);
              if (thumbs[ean]) { thumbs[r.item.ean] = thumbs[ean]; delete thumbs[ean]; }
              if (thumbs2[ean]) { thumbs2[r.item.ean] = thumbs2[ean]; delete thumbs2[ean]; }
              if (thumbs3[ean]) { thumbs3[r.item.ean] = thumbs3[ean]; delete thumbs3[ean]; }
              if (thumbs4[ean]) { thumbs4[r.item.ean] = thumbs4[ean]; delete thumbs4[ean]; }
              ean = r.item.ean;
            }
            if (e.photo) thumbs[ean] = e.photo;
            if (e.photo2) thumbs2[ean] = e.photo2;
            else if (e.removePhoto2) delete thumbs2[ean];
            if (e.photo3) thumbs3[ean] = e.photo3;
            else if (e.removePhoto3) delete thumbs3[ean];
            if (e.photo4) thumbs4[ean] = e.photo4;
            else if (e.removePhoto4) delete thumbs4[ean];
            upsertItem(r.item);
            toast('Uloženo.');
            draw();
          } catch (x) { b.disabled = false; errBox.replaceChildren(h('div', { class: 'errbox' }, x.message)); if (x.code === 'AUTH') { sheet.close(); handleError(x); } }
        } }, 'Uložit změny'),
        h('button', { class: 'secondary', onclick: () => draw() }, 'Zpět'),
        h('button', { class: 'danger', onclick: () => confirmDelete(it) }, 'Smazat zboží…'))
    ]);
  };

  const confirmDelete = (it) => {
    view = 'del';
    sheet.replace([
      h('h2', null, 'Smazat zboží?'),
      h('div', null, itemName(it) + ', vel. ' + it.velikost + ' (' + it.ks + ' ks)'),
      h('div', { class: 'warnbox' }, 'Položka se odstraní ze skladu. Pohyb zůstane v listu Pohyby.'),
      h('div', { class: 'actions two' },
        h('button', { class: 'secondary', onclick: () => draw() }, 'Ne'),
        h('button', { class: 'danger', onclick: async (ev) => {
          const b = ev.currentTarget; b.disabled = true;
          try { await api('delete', { ean }); removeItem(ean); toast('Smazáno.'); sheet.close(); }
          catch (e) { b.disabled = false; handleError(e); }
        } }, 'Ano, smazat'))
    ]);
  };

  sheet = openSheet([], opts && opts.onClose ? { onClose: opts.onClose } : undefined);
  draw();
}

async function doExport() {
  const btn = $('#btn-export');
  btn.disabled = true;
  try {
    const r = await api('export');
    let sheet;
    sheet = openSheet([
      h('h2', null, 'Export hotový'),
      h('div', { class: 'okbox' }, 'V Google Sheetu vznikl list „' + r.name + '“ (' + r.rows + ' řádků): Typ, Materiál, Barva, EAN, Velikost, Celkem ks, Bedýnky, Poznámka.'),
      h('div', { class: 'actions' },
        h('a', { href: r.url, target: '_blank', rel: 'noopener' }, h('button', { class: 'wide' }, 'Otevřít Google Sheet')),
        h('button', { class: 'secondary', onclick: () => sheet.close() }, 'Zavřít'))
    ]);
  } catch (e) { handleError(e); }
  finally { btn.disabled = false; }
}

/* ---------------- nastavení ---------------- */

function renderSetup() {
  const root = $('#view-setup');
  const url = h('input', { type: 'url', placeholder: 'https://script.google.com/macros/s/…/exec', value: (cfg && cfg.url) || '', autocomplete: 'off' });
  const pin = h('input', { type: 'password', placeholder: 'Heslo (PIN z kódu skriptu)', autocomplete: 'current-password' });
  const err = h('div');
  root.replaceChildren(h('div', { class: 'pad' },
    h('h1', null, 'Sklad'),
    h('p', { class: 'muted' }, 'Zadej adresu webové aplikace (Apps Script) a heslo. Stačí jednou, uloží se do tohoto telefonu.'),
    h('label', null, 'Adresa API'), url,
    h('label', null, 'Heslo'), pin, err,
    h('div', { class: 'actions', style: 'display:grid;gap:8px;margin-top:16px' },
      h('button', { onclick: async (ev) => {
        const u = url.value.trim(), p = pin.value;
        if (!/^https:\/\/script\.google\.com\/.+\/exec$/.test(u)) { err.replaceChildren(h('div', { class: 'errbox' }, 'Adresa musí začínat https://script.google.com/ a končit /exec.')); return; }
        if (!p) { err.replaceChildren(h('div', { class: 'errbox' }, 'Zadej heslo.')); return; }
        const b = ev.currentTarget; b.disabled = true;
        cfg = { url: u, pin: p };
        try {
          const r = await api('state');
          lsSet(LS_CFG, cfg);
          S = normState(r.state); lastLoad = Date.now(); persist();
          boot();
        } catch (e) {
          cfg = lsGet(LS_CFG);
          err.replaceChildren(h('div', { class: 'errbox' }, e.code === 'AUTH' ? 'Špatné heslo.' : e.message));
          b.disabled = false;
        }
      } }, 'Připojit'))));
}

function renderSettings() {
  const root = $('#view-settings');
  const pinInp = h('input', { type: 'password', placeholder: 'Nové heslo', autocomplete: 'off' });
  const total = S.items.reduce((a, i) => a + i.ks, 0);
  const engineText = engine === 'builtin' ? 'vestavěná čtečka telefonu (rychlá)' : engine === 'zxing' ? 'záložní čtečka ZXing (pomalejší)' : 'zatím nespuštěna';
  root.replaceChildren(h('div', { class: 'pad' },
    h('h2', null, 'Nastavení'),
    h('div', { class: 'okbox' }, cfg && cfg.pin ? 'Připojeno k API.' : 'Heslo chybí – zadej ho níže.'),
    h('div', { class: 'muted small' }, 'V paměti: ' + S.items.length + ' položek, ' + total + ' ks.'),
    h('div', { class: 'muted small' }, 'Čtečka kódů: ' + engineText + '.'),
    h('label', null, 'Heslo'), pinInp,
    h('div', { class: 'actions', style: 'display:grid;gap:8px;margin-top:12px' },
      h('button', { onclick: async () => {
        if (!pinInp.value) { toast('Zadej heslo.', true); return; }
        cfg = Object.assign({}, cfg, { pin: pinInp.value }); lsSet(LS_CFG, cfg);
        if (await loadState()) { toast('Heslo uloženo, data načtena.'); renderSettings(); }
      } }, 'Uložit heslo'),
      h('button', { class: 'secondary', onclick: async () => { if (await loadState()) toast('Data obnovena.'); } }, 'Obnovit data ze serveru'),
      h('button', { class: 'danger', onclick: () => {
        if (!confirm('Odpojit apku od tohoto telefonu? Data v Google Sheetu zůstanou.')) return;
        localStorage.removeItem(LS_CFG); localStorage.removeItem(LS_STATE); localStorage.removeItem(LS_CRATE);
        cfg = null; S = normState(null); boot();
      } }, 'Odpojit tento telefon')),
    h('p', { class: 'muted small', style: 'margin-top:24px' }, 'Seznamy typů, velikostí a materiálů i všechna data najdeš v Google Sheetu (listy Zboží, Typy, Velikosti, Materiály, Pohyby).')));
}

/* ---------------- navigace a start ---------------- */

function showView(name) {
  view = name;
  if (name !== 'scan') camEnabled = false;
  ['scan', 'list', 'packs', 'settings', 'setup'].forEach((v) => { $('#view-' + v).hidden = v !== name; });
  document.querySelectorAll('#nav button').forEach((b) => b.classList.toggle('on', b.dataset.view === name));
  if (name === 'settings') renderSettings();
  if (name === 'list') renderList();
  if (name === 'packs') renderPacks();
  if (name === 'scan') refreshIfStale();
  kickScanner();
}

function boot() {
  if (!cfg || !cfg.url) {
    $('#nav').hidden = true;
    stopCamera();
    renderSetup();
    showView('setup');
    return;
  }
  $('#nav').hidden = false;
  if (!cfg.pin) { showView('settings'); return; }
  showView(view === 'setup' ? 'scan' : view);
  loadState(true);
}

/* ---------------- číselná pole s tlačítky − / + ---------------- */

// Každé <input type=number> se po vložení do stránky obalí tlačítky − a +. Jde dál psát číslo ručně.
/* ---------------- inzerát: text ke zkopírování + stažení fotek ---------------- */

const slug = (t) => String(t).normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '').toLowerCase();

// Rod a druh známých typů zboží (kvůli správným koncovkám v textu); neznámý typ dostane neutrální větu.
// m = rod mužský, f = ženský, n = střední, p = množné číslo; 'bag' = nepoužité místo nenošené
const TYP_GENDER = {
  mikina: 'f', bunda: 'f', vesta: 'f', košile: 'f', čepice: 'f', sukně: 'f', kšiltovka: 'f', mikina2: 'f', blůza: 'f', halenka: 'f', bluza: 'f',
  rolák: 'm', svetr: 'm', kabát: 'm', šátek: 'm', pulovr: 'm', župan: 'm', overal: 'm', plášť: 'm', šál: 'm', top: 'm', kardigan: 'm', cardigan: 'm',
  tričko: 'n', triko: 'n', tílko: 'n', body: 'n', polo: 'n', pyžamo: 'n', 'polo tričko': 'n', 'tričko s dlouhým rukávem': 'n',
  kalhoty: 'p', tepláky: 'p', kraťasy: 'p', džíny: 'p', legíny: 'p', šaty: 'p', ponožky: 'p', rukavice: 'p', šortky: 'p', punčocháče: 'p', plavky: 'p', 'softshellové kalhoty': 'p',
  kabelka: 'f_bag', taška: 'f_bag', ledvinka: 'f_bag', batoh: 'm_bag', šusťáky: 'p'
};

function accNoun(typ, g) {
  const t = typ.toLowerCase();
  if (g === 'f') {
    if (/ice$/.test(t)) return t.replace(/ice$/, 'ici');
    if (/(ile|íle)$/.test(t)) return t.replace(/e$/, 'i');
    if (/ně$/.test(t)) return t.replace(/ě$/, 'i');
    if (/e$/.test(t)) return t.replace(/e$/, 'i');
    if (/a$/.test(t)) return t.replace(/a$/, 'u');
  }
  return t;
}

// „černá“ -> „černé“ (v černé barvě); barva, kterou nelze takto skloňovat (khaki, bordó), se nechá beze změny
function colourLoc(b) {
  const c = String(b || '').trim().toLowerCase();
  if (!c) return '';
  if (/á(?![\p{L}])/u.test(c)) return (/^v/.test(c) ? 've ' : 'v ') + c.replace(/á(?![\p{L}])/gu, 'é') + ' barvě';
  return 'v barvě ' + c;
}

// Věta s oslovením a nabídkou; tvary podle druhu zboží
function adIntro(it) {
  const typ = (it.typ || '').trim();
  const g = TYP_GENDER[typ.toLowerCase()];
  const size = it.velikost ? ' ve velikosti ' + it.velikost : '';
  const col = it.barva ? ' ' + colourLoc(it.barva) : '';
  let adj;
  if (g) {
    const base = g.replace('_bag', '');
    const bag = /_bag$/.test(g);
    const nenos = bag ? 'nepoužit' : 'nenošen';
    const a = { f: ['novou', nenos + 'ou'], m: ['nový', nenos + 'ý'], n: ['nové', nenos + 'é'], p: ['nové', nenos + 'é'] }[base];
    adj = a[0] + ', nikdy ' + a[1] + ' ' + accNoun(typ, base);
    if (bag && base === 'm') adj = 'nový, nikdy nepoužitý ' + typ.toLowerCase();
    return 'Dobrý den, nabízím k prodeji ' + adj + col + size + '.';
  }
  return 'Dobrý den, nabízím k prodeji nové, nikdy nenošené zboží' + (typ ? ' (' + typ.toLowerCase() + ')' : '') + col + size + '.';
}

// Titulek inzerátu (samostatné pole)
function adTitle(it) {
  const typ = it.typ || 'Zboží';
  return typ + (it.barva ? ' ' + it.barva.toLowerCase() : '') + (it.velikost ? ', vel. ' + it.velikost : '');
}

// Text inzerátu: oslovení a nabídka, potom parametry zboží a obecná část. Před kopírováním jde text v okně upravit.
function adText(it) {
  const typ = it.typ || 'Zboží';
  const lines = [adIntro(it) + ' Fotografie zachycují skutečný stav zboží.', ''];
  lines.push('Typ: ' + typ);
  if (it.barva) lines.push('Barva: ' + it.barva);
  if (it.velikost) lines.push('Velikost: ' + it.velikost);
  if (it.mat) lines.push('Materiál: ' + it.mat);
  lines.push('');
  if ((it.dmg || []).length) { lines.push('Na zboží jsou drobné vady, které jsou vidět na přiložených fotkách.'); lines.push(''); }
  lines.push('Zboží bylo delší dobu uskladněno, proto je doporučeno jej před prvním použitím vyprat.');
  lines.push('');
  lines.push('V případě dotazů se neváhejte ozvat.');
  return lines.join('\n');
}

async function copyToClipboard(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch (e) { /* záloha níže */ }
  const ta = h('textarea', { style: 'position:fixed;opacity:0;top:0' }, text);
  document.body.append(ta);
  ta.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
  ta.remove();
  return ok;
}

// vrátí data URL fotky: čerstvě pořízená je v paměti, ostatní se stáhnou přes backend
async function photoData(it, id, fresh) {
  if (fresh && fresh.startsWith('data:')) return fresh;
  const r = await api('getPhoto', { ean: it.ean, id });
  return r.data;
}

async function downloadPhotos(it, list, setMsg) {
  let n = 0;
  for (const p of list) {
    setMsg('Stahuji ' + (n + 1) + ' z ' + list.length + '…');
    const data = await photoData(it, p.id, p.fresh);
    const blob = await (await fetch(data)).blob();
    const ext = blob.type === 'image/png' ? 'png' : (blob.type === 'image/webp' ? 'webp' : 'jpg');
    const a = h('a', { href: URL.createObjectURL(blob), download: p.name + '.' + ext, style: 'display:none' });
    document.body.append(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 4000);
    n++;
    await new Promise((res) => setTimeout(res, 500));
  }
  return n;
}

function openAd(it) {
  const base = slug([it.typ, it.barva, it.velikost].filter(Boolean).join(' ')) || 'zbozi';
  const main = [];
  [['foto', 'zepredu', thumbs[it.ean]], ['foto2', 'zezadu', thumbs2[it.ean]], ['foto3', 'vnitrek', thumbs3[it.ean]], ['foto4', 'material', thumbs4[it.ean]]]
    .forEach(([k, nm, fresh]) => { if (it[k] || fresh) main.push({ id: it[k], name: base + '-' + nm, fresh }); });
  const dmgs = (it.dmg || []).map((id, i) => ({ id, name: base + '-poskozeni-' + (i + 1), fresh: dmgThumbs[id] }));
  const title = h('input', { type: 'text', value: adTitle(it), style: 'width:100%' });
  const ta = h('textarea', { rows: '14', style: 'width:100%' }, adText(it));
  const msg = h('div', { class: 'muted small', style: 'margin:6px 0;min-height:1.2em' });
  let busy = false;
  const run = async (btn, list, label) => {
    if (busy) return;
    busy = true; btn.disabled = true;
    try { const n = await downloadPhotos(it, list, (t) => { msg.textContent = t; }); msg.textContent = 'Staženo ' + n + ' ' + label + ' (složka Stažené).'; }
    catch (e) { msg.textContent = 'Stahování selhalo: ' + ((e && e.message) || 'chyba'); }
    finally { busy = false; btn.disabled = false; }
  };
  const copyTitleBtn = h('button', { class: 'secondary', onclick: async () => { msg.textContent = (await copyToClipboard(title.value)) ? 'Titulek zkopírován.' : 'Kopírování se nepovedlo, označ titulek a zkopíruj ručně.'; } }, '📋 Kopírovat titulek');
  const copyBtn = h('button', { onclick: async () => { msg.textContent = (await copyToClipboard(ta.value)) ? 'Text zkopírován.' : 'Kopírování se nepovedlo, označ text a zkopíruj ručně.'; } }, '📋 Kopírovat text');
  const mainBtn = h('button', { class: 'secondary', disabled: main.length ? undefined : 'disabled', onclick: (e) => run(e.currentTarget, main, 'fotek') }, '⬇ Stáhnout základní fotky (' + main.length + ')');
  const dmgBtn = h('button', { class: 'secondary', disabled: dmgs.length ? undefined : 'disabled', onclick: (e) => run(e.currentTarget, dmgs, 'fotek poškození') }, '⬇ Stáhnout fotky poškození (' + dmgs.length + ')');
  const sheet = openSheet([
    h('h2', null, 'Inzerát'),
    h('div', { class: 'muted small' }, 'Titulek i text můžeš před kopírováním upravit.'),
    h('div', { class: 'muted small' }, 'Titulek'), title, copyTitleBtn,
    h('div', { class: 'muted small', style: 'margin-top:10px' }, 'Text'), ta, copyBtn, msg, mainBtn, dmgBtn,
    h('div', { class: 'actions' }, h('button', { class: 'ghost', onclick: () => sheet.close() }, 'Zavřít'))
  ], { sticky: true });
}

/* ---------------- materiál: rozbalovací seznam s možností přidat nový ---------------- */

const NEW_MAT = '__new__';

// Vrací { box, get }: box je výběr + (po zvolení „Nový materiál…“) pole pro název. get() vrací vybraný materiál ('' = žádný).
function matPicker(current, id) {
  const sel = h('select', id ? { id } : null);
  const fill = (val) => {
    sel.replaceChildren(h('option', { value: '' }, '— bez materiálu —'),
      ...S.mats.map((m) => h('option', { value: m }, m)),
      h('option', { value: NEW_MAT }, '➕ Nový materiál…'));
    sel.value = S.mats.includes(val) ? val : '';
  };
  fill(current);
  const nameIn = h('input', { type: 'text', maxlength: '60', placeholder: 'např. 70% bavlna, 30% polyester' });
  const msg = h('div', { class: 'muted small' });
  const addBtn = h('button', { type: 'button', class: 'secondary', onclick: async () => {
    const v = nameIn.value.trim();
    if (!v) { msg.textContent = 'Zadej název materiálu.'; return; }
    try {
      const r = await api('matNew', { name: v });
      S.mats = r.mats; persist();
      nameIn.value = ''; msg.textContent = '';
      row.style.display = 'none';
      fill(r.name);
      toast('Materiál přidán: ' + r.name);
    } catch (e) { if (e && e.code === 'AUTH') handleError(e); else msg.textContent = (e && e.message) || 'Chyba.'; }
  } }, 'Přidat');
  const row = h('div', { style: 'display:none;margin-top:8px' }, nameIn, h('div', { style: 'display:flex;gap:8px;margin-top:6px' }, addBtn,
    h('button', { type: 'button', class: 'ghost', onclick: () => { row.style.display = 'none'; sel.value = ''; } }, 'Zrušit')), msg);
  sel.addEventListener('change', () => { row.style.display = sel.value === NEW_MAT ? 'block' : 'none'; if (sel.value === NEW_MAT) nameIn.focus(); });
  return { box: h('div', null, sel, row), get: () => (sel.value === NEW_MAT ? '' : sel.value) };
}

function wrapNumber(inp) {
  if (inp.dataset.stepped || !inp.parentNode) return;
  inp.dataset.stepped = '1';
  const get = () => (inp.value === '' ? NaN : Number(inp.value));
  const bump = (d) => {
    const min = inp.min === '' ? -Infinity : Number(inp.min), max = inp.max === '' ? Infinity : Number(inp.max);
    let v = get();
    if (!isFinite(v)) v = d > 0 ? (isFinite(min) ? min - 1 : 0) : (isFinite(min) ? min + 1 : 0);
    v = Math.min(max, Math.max(min, Math.round(v) + d));
    inp.value = String(v);
    inp.dispatchEvent(new Event('input', { bubbles: true }));
    inp.dispatchEvent(new Event('change', { bubbles: true }));
  };
  const mk = (txt, d, label) => h('button', { type: 'button', class: 'secondary numbtn', 'aria-label': label, tabindex: '-1', onclick: () => bump(d) }, txt);
  const wrap = h('span', { class: 'numstep' });
  const mw = parseInt(inp.style.maxWidth, 10);
  if (mw) { wrap.style.maxWidth = (mw + 100) + 'px'; inp.style.maxWidth = ''; }
  inp.parentNode.insertBefore(wrap, inp);
  wrap.append(mk('−', -1, 'Méně'), inp, mk('+', 1, 'Více'));
}

function watchNumbers() {
  const scan = (root) => {
    if (root.nodeType !== 1) return;
    if (root.matches && root.matches('input[type=number]')) wrapNumber(root);
    root.querySelectorAll && root.querySelectorAll('input[type=number]').forEach(wrapNumber);
  };
  new MutationObserver((muts) => muts.forEach((m) => m.addedNodes.forEach(scan))).observe(document.body, { childList: true, subtree: true });
  scan(document.body);
}

function init() {
  watchNumbers();
  parseHashCfg();

  document.querySelectorAll('#nav button').forEach((b) => b.addEventListener('click', () => showView(b.dataset.view)));
  $('#mode-seg').addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    mode = Number(b.dataset.delta);
    document.querySelectorAll('#mode-seg button').forEach((x) => x.classList.toggle('on', x === b));
    $('#mode-seg').classList.toggle('out', mode === -1);
  });
  $('#manual-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const inp = $('#manual-code');
    const code = inp.value.trim();
    if (!code) return;
    inp.value = '';
    inp.blur();
    lastCode = ''; paused = true;
    handleCode(code, mode);
  });
  $('#btn-pick').addEventListener('click', () => {
    paused = true;
    openPicker({
      title: mode === 1 ? 'Přidat 1 ks – vyber zboží' : 'Odečíst 1 ks – vyber zboží',
      onPick: (it) => handleCode(it.ean, mode)
    });
  });
  $('#btn-nocode').addEventListener('click', () => startWizard({ noCode: true }));
  $('#btn-nocode-pick').addEventListener('click', () => {
    paused = true;
    openPicker({ title: 'Vyber zboží, ze kterého převzít typ, barvu, materiál a fotku', onPick: (it) => startWizard({ noCode: true, from: it }) });
  });
  $('#btn-torch').addEventListener('click', async () => {
    if (!track) return;
    try {
      await track.applyConstraints({ advanced: [{ torch: !torchOn }] });
      torchOn = !torchOn;
      $('#btn-torch').classList.toggle('on', torchOn);
    } catch (e) { toast('Baterku se nepodařilo zapnout.', true); }
  });
  const rerender = debounce(() => { listLimit = LIST_LIMIT; renderList(); }, 150);
  $('#search').addEventListener('input', rerender);
  $('#filter-type').addEventListener('change', () => {
    filterTyp = $('#filter-type').value;
    try { localStorage.setItem(LS_FILTER, filterTyp); } catch (e) { /* nic */ }
    listLimit = LIST_LIMIT; renderList();
  });
  $('#list-seg').addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    listMode = b.dataset.lv;
    try { localStorage.setItem(LS_LISTMODE, listMode); } catch (err) { /* nic */ }
    renderList();
  });
  $('#btn-batch').addEventListener('click', pickBatchCrate);
  $('#cam-start').addEventListener('click', () => { camEnabled = true; kickScanner(); });
  $('#batch-end').addEventListener('click', endBatch);
  $('#batch-undo').addEventListener('click', () => {
    if (!batch || !batch.stack.length) return;
    const last = batch.stack[batch.stack.length - 1];
    const cur = S.items.find((x) => x.ean === last.ean);
    if (!cur || (cur.crates[batch.crate] || 0) < last.qty || cur.ks < last.qty) { toast('Poslední kus už nejde vrátit (změnil se stav).', true); return; }
    const it = applyLocal(last.ean, -1, batch.crate, last.qty);
    batch.stack.pop(); batch.count -= last.qty;
    toast('Vráceno: −' + last.qty + ' · ' + itemName(it) + ' ' + it.velikost);
    updateBatchBar();
    enqueue('scan', { ean: last.ean, delta: -1, qty: last.qty, crate: batch.crate }).then((r) => {
      if (r.blocked) { toast(r.note || 'Nelze vrátit.', true); resync(); return; }
      settle(r.item);
    }).catch(opFail);
  });
  $('#btn-refresh').addEventListener('click', async () => { if (await loadState()) toast('Obnoveno.'); });
  $('#btn-export').addEventListener('click', doExport);
  document.addEventListener('visibilitychange', () => { kickScanner(); if (!document.hidden && view === 'scan') refreshIfStale(); });

  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
  boot();
}

init();
