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

/* ---------------- konfigurace a stav ---------------- */

const LS_CFG = 'sklad_cfg';
const LS_STATE = 'sklad_state';
const LS_CRATE = 'sklad_last_crate';
const lsGet = (k) => { try { return JSON.parse(localStorage.getItem(k)); } catch (e) { return null; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* plné úložiště */ } };

function normState(st) {
  st = st || {};
  return {
    items: (st.items || []).map((it) => Object.assign({ mat: '', note: '', crates: {} }, it)),
    types: (st.types || []).map((t) => (typeof t === 'string' ? t : t && t.typ)).filter(Boolean),
    sizes: st.sizes || [],
    mats: st.mats || [],
    maxCrate: st.maxCrate || 32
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
let lastLoad = 0;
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
    types: S.types, sizes: S.sizes, mats: S.mats, maxCrate: S.maxCrate
  });
}

/* ---------------- API ---------------- */

async function api(action, data) {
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

async function loadState(silent) {
  try {
    const r = await api('state');
    S = normState(r.state);
    lastLoad = Date.now();
    persist();
    renderList();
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
const subText = (it) => [it.mat, cratesText(it), it.ean].filter(Boolean).join(' · ');

function upsertItem(it) {
  const i = S.items.findIndex((x) => x.ean === it.ean);
  const merged = Object.assign({ mat: '', note: '', crates: {} }, i >= 0 ? S.items[i] : {}, it);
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

function scannerShouldRun() {
  return view === 'scan' && overlays === 0 && !document.hidden && cfg && cfg.pin;
}

function kickScanner() {
  if (scannerShouldRun()) startCamera(); else stopCamera();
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
    stopCamera();
    camMsg(cameraErrorText(e));
  } finally {
    camStarting = false;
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
    if (paused || video.readyState < 2 || !video.videoWidth) { await sleep(80); continue; }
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
  const now = Date.now();
  if (code === lastCode && now - lastCodeAt < 2500) return;
  lastCode = code; lastCodeAt = now;
  if (navigator.vibrate) navigator.vibrate(60);
  handleCode(code, mode);
}

/* ---------------- zpracování kódu ---------------- */

async function handleCode(ean, delta) {
  paused = true;
  try {
    // zboží známe lokálně -> hned se zeptáme na bedýnku (bez čekání na server)
    const local = S.items.find((x) => x.ean === ean);
    let crate = 0;
    if (local && !(delta === -1 && local.ks <= 0)) {
      const c = await askCrate(local, delta);
      paused = true;
      if (c === null) { paused = false; return; }   // zrušeno
      crate = c;
    }
    const r = await api('scan', { ean, delta, crate: crate || undefined });
    if (r.found) {
      const it = upsertItem(r.item);
      if (crate) localStorage.setItem(LS_CRATE, String(crate));
      showResult(it, delta, { blocked: !!r.blocked, crate });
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
    const nums = out ? used : Array.from({ length: S.maxCrate }, (_, i) => i + 1);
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

function showResult(it, delta, o) {
  const out = delta === -1;
  const timerBar = h('i');
  const ksEl = h('div', { class: 'ks' }, it.ks + ' ks');
  const deltaEl = h('div', { class: 'delta' + (out ? ' out' : '') }, o.blocked ? 'beze změny' : (out ? '−1 vydáno' : '+1 přijato'));
  const msg = h('div');
  const crateLine = o.crate && !o.blocked ? h('div', { class: 'muted small' }, crateLabel(o.crate) + ': ' + (it.crates[o.crate] || 0) + ' ks v bedýnce') : null;
  let timer = null;
  let sheet;
  const stopTimer = () => { clearTimeout(timer); timerBar.classList.remove('run'); };
  const body = [
    h('div', { class: 'res' },
      thumbEl(it, 160),
      h('div', { class: 'main' },
        h('div', { class: 'name' }, itemName(it)),
        h('div', { class: 'muted' }, 'vel. ' + it.velikost + (it.mat ? ' · ' + it.mat : '')),
        h('div', { class: 'muted small' }, it.ean),
        crateLine),
      h('div', null, ksEl, deltaEl)),
    it.note ? h('div', { class: 'warnbox' }, 'Poznámka: ' + it.note) : null,
    o.blocked ? h('div', { class: 'errbox' }, 'Stav je už 0 ks, nelze odečíst.') : null,
    msg,
    h('div', { class: 'timer' }, timerBar),
    h('div', { class: 'actions two' },
      h('button', {
        class: 'secondary', disabled: !!o.blocked,
        onclick: async (ev) => {
          stopTimer();
          const b = ev.currentTarget; b.disabled = true;
          try {
            const r = await api('scan', { ean: it.ean, delta: -delta, crate: o.crate || undefined });
            const u = upsertItem(r.item);
            ksEl.textContent = u.ks + ' ks';
            deltaEl.textContent = 'vráceno zpět';
            msg.replaceChildren(h('div', { class: 'okbox' }, 'Poslední změna vrácena.'));
          } catch (e) { handleError(e); b.disabled = false; }
        }
      }, 'Vrátit zpět'),
      h('button', { onclick: () => sheet.close() }, 'Skenovat dál'))
  ];
  sheet = openSheet(body, { onClose: () => { stopTimer(); } });
  sheet.el.addEventListener('pointerdown', stopTimer);
  // s poznámkou se výsledek sám nezavírá, ať stihneš přečíst
  if (!o.blocked && !it.note) {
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

function startWizard(o) {
  paused = true;
  const from = o.from || null;
  const w = {
    step: 0, ean: o.ean || '', noCode: !!o.noCode,
    typ: from ? from.typ : '', newType: false,
    mat: from ? (from.mat || '') : '',
    barva: from ? from.barva : '', velikost: '',
    note: '', crate: 0,
    photo: '', photoId: from && from.foto ? from.foto : '', fromThumb: from ? thumbUrl(from, 600) : '',
    noPhoto: false
  };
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
    const matSel = S.mats.length ? h('select', { id: 'w-mat' },
      h('option', { value: '' }, '— bez materiálu —'),
      S.mats.map((m) => h('option', { value: m }, m))) : null;
    if (matSel) matSel.value = S.mats.includes(w.mat) ? w.mat : '';
    return [
      h('label', null, 'Barva'), inp, chipBox,
      matSel ? [h('label', null, 'Materiál (nepovinné)'), matSel] : null,
      nav(() => {
        let v = inp.value.trim();
        if (!v) { err = 'Vyplň barvu.'; return draw(); }
        const known = colors.find((c) => c.key === v.toLowerCase());
        w.barva = known ? known.label : v;     // sjednotí velká/malá písmena s existující barvou
        w.mat = matSel ? matSel.value : '';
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
    const prev = h('img', { class: 'photo-prev', alt: '' });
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
    return [prev, msgEl, file,
      h('button', { class: 'secondary wide', onclick: () => file.click() }, w.photo || w.photoId ? '📷 Vyfotit znovu' : '📷 Vyfotit'),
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
      Array.from({ length: S.maxCrate }, (_, i) => h('option', { value: String(i + 1) }, crateLabel(i + 1))));
    crateSel.value = String(w.crate || 0);
    crateSel.addEventListener('change', () => { w.crate = Number(crateSel.value); });
    return [
      u ? h('img', { class: 'photo-prev', src: u, alt: '' }) : null,
      h('dl', { class: 'kv' },
        h('dt', null, 'Typ'), h('dd', null, w.typ + (w.newType ? ' (nový)' : '')),
        w.mat ? [h('dt', null, 'Materiál'), h('dd', null, w.mat)] : null,
        h('dt', null, 'Barva'), h('dd', null, w.barva),
        h('dt', null, 'Velikost'), h('dd', null, w.velikost),
        h('dt', null, 'Kód'), h('dd', null, w.noCode ? '(interní kód přidělí systém)' : w.ean),
        h('dt', null, 'Skladem'), h('dd', null, '1 ks')),
      h('label', null, 'Bedýnka (nepovinné)'), crateSel,
      h('label', null, 'Poznámka (nepovinné)'), noteArea,
      nav(async (ev) => {
        const btn = ev.currentTarget; btn.disabled = true;
        try {
          const r = await api('create', {
            ean: w.ean, noCode: w.noCode, typ: w.typ, mat: w.mat, barva: w.barva, velikost: w.velikost,
            note: w.note.trim(), crate: w.crate || undefined,
            photo: w.photo || undefined, photoId: !w.photo && w.photoId ? w.photoId : undefined
          });
          S.types = r.types;
          const it = Object.assign({}, r.item);
          if (w.photo) { thumbs[it.ean] = w.photo; }
          if (w.crate) localStorage.setItem(LS_CRATE, String(w.crate));
          upsertItem(it);
          toast('Založeno: ' + itemName(it) + ', ' + it.velikost + ' (1 ks)');
          sheet.close();
        } catch (e) {
          btn.disabled = false;
          err = e.message || 'Založení se nepovedlo.';
          if (e.code === 'AUTH') { sheet.close(); handleError(e); return; }
          draw();
        }
      }, 'Založit (1 ks)')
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
  const sel = $('#filter-type');
  const cur = sel.value;
  sel.replaceChildren(h('option', { value: '' }, 'Všechny typy'), ...S.types.map((t) => h('option', { value: t }, t)));
  sel.value = S.types.includes(cur) ? cur : '';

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
        h('div', { class: 'sub' }, subText(it))),
      h('div', { class: 'badge' + (it.ks === 0 ? ' zero' : '') }, it.ks)));
  });
  if (all.length > shown.length) {
    out.push(h('div', { style: 'padding:8px 12px' }, h('button', { class: 'secondary wide', onclick: () => { listLimit += LIST_LIMIT; renderList(); } },
      'Zobrazit dalších (' + (all.length - shown.length) + ')')));
  }
  listEl.replaceChildren(...out);
}

// editor rozdělení po bedýnkách v detailu zboží
function crateEditor(it, onSaved) {
  const cr = Object.assign({}, it.crates);
  const box = h('div');
  const status = h('div');
  const rows = h('div');
  const addSel = h('select', null, Array.from({ length: S.maxCrate }, (_, i) => h('option', { value: String(i + 1) }, crateLabel(i + 1))));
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

function openDetail(ean) {
  let sheet;
  const find = () => S.items.find((x) => x.ean === ean);
  const draw = () => {
    const it = find();
    if (!it) { sheet.close(); return; }
    const big = thumbUrl(it, 800);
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
      big ? h('img', { class: 'photo-prev', src: big, alt: '', referrerpolicy: 'no-referrer', onerror: (e) => { e.target.style.display = 'none'; } }) : null,
      h('h2', { style: 'margin-top:12px' }, itemName(it)),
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
        h('button', { class: 'ghost', onclick: () => sheet.close() }, 'Zavřít'))
    ]);
  };

  const drawEdit = () => {
    const it = find();
    const e = { photo: '', removePhoto: false };
    const typSel = h('select', null, S.types.map((t) => h('option', { value: t }, t)));
    typSel.value = it.typ;
    const barva = h('input', { value: it.barva });
    const velSel = h('select', null, S.sizes.map((s) => h('option', { value: s }, s)));
    velSel.value = it.velikost;
    const matSel = h('select', null, h('option', { value: '' }, '— bez materiálu —'), S.mats.map((m) => h('option', { value: m }, m)));
    matSel.value = S.mats.includes(it.mat) ? it.mat : '';
    const noteArea = h('textarea', { maxlength: '500', placeholder: 'Poznámka k tomuto zboží' }, it.note || '');
    const prev = h('img', { class: 'photo-prev', alt: '', style: 'display:none' });
    const showPrev = () => { const u = e.photo || (e.removePhoto ? '' : thumbUrl(it, 800)); prev.style.display = u ? 'block' : 'none'; if (u) prev.src = u; };
    showPrev();
    const file = h('input', { type: 'file', accept: 'image/*', capture: 'environment', hidden: true });
    file.addEventListener('change', async () => {
      const f = file.files && file.files[0]; if (!f) return;
      try { setBusy(1); e.photo = await fileToDataUrl(f, 1000, 0.7); e.removePhoto = false; showPrev(); }
      catch (x) { toast('Fotku se nepodařilo zpracovat.', true); } finally { setBusy(-1); }
    });
    const errBox = h('div');
    sheet.replace([
      h('h2', null, 'Upravit zboží'),
      h('div', { class: 'muted small' }, it.ean),
      prev, file,
      h('button', { class: 'secondary wide', style: 'margin-top:8px', onclick: () => file.click() }, '📷 Nová fotka'),
      h('label', null, 'Typ'), typSel,
      S.mats.length ? [h('label', null, 'Materiál'), matSel] : null,
      h('label', null, 'Barva'), barva,
      h('label', null, 'Velikost'), velSel,
      h('label', null, 'Poznámka (jen k tomuto EAN)'), noteArea,
      errBox,
      h('div', { class: 'actions' },
        h('button', { onclick: async (ev) => {
          const b = ev.currentTarget; b.disabled = true;
          try {
            const payload = { ean, typ: typSel.value, barva: barva.value.trim(), velikost: velSel.value, note: noteArea.value.trim(), photo: e.photo || undefined };
            if (S.mats.length) payload.mat = matSel.value;
            const r = await api('update', payload);
            S.types = r.types;
            if (e.photo) thumbs[ean] = e.photo;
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

  sheet = openSheet([]);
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
  ['scan', 'list', 'settings', 'setup'].forEach((v) => { $('#view-' + v).hidden = v !== name; });
  document.querySelectorAll('#nav button').forEach((b) => b.classList.toggle('on', b.dataset.view === name));
  if (name === 'settings') renderSettings();
  if (name === 'list') renderList();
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

function init() {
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
  $('#filter-type').addEventListener('change', () => { listLimit = LIST_LIMIT; renderList(); });
  $('#btn-refresh').addEventListener('click', async () => { if (await loadState()) toast('Obnoveno.'); });
  $('#btn-export').addEventListener('click', doExport);
  document.addEventListener('visibilitychange', () => { kickScanner(); if (!document.hidden && view === 'scan') refreshIfStale(); });

  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
  boot();
}

init();
