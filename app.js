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

/* ---------------- konfigurace a stav ---------------- */

const LS_CFG = 'sklad_cfg';
const LS_STATE = 'sklad_state';
const lsGet = (k) => { try { return JSON.parse(localStorage.getItem(k)); } catch (e) { return null; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* plné úložiště */ } };

let cfg = lsGet(LS_CFG);
let S = lsGet(LS_STATE) || { items: [], types: [], sizes: [] };
let view = 'scan';
let mode = 1;                 // +1 příjem, -1 výdej
let busy = 0;                 // běžící požadavky
let overlays = 0;             // otevřené bottom sheety
let paused = false;           // skener pozastaven (zpracování kódu)
let lastCode = '', lastCodeAt = 0;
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
  lsSet(LS_STATE, { items: S.items.map(({ _thumb, ...r }) => r), types: S.types, sizes: S.sizes });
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
    S = r.state;
    persist();
    renderList();
    return true;
  } catch (e) {
    if (!silent || e.code === 'AUTH') handleError(e);
    else toast('Aktuální data se nepodařilo načíst, zobrazuji uložená.', true);
    return false;
  }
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
  if (it._thumb) return it._thumb;
  if (thumbs[it.ean]) return thumbs[it.ean];
  if (it.foto) return 'https://drive.google.com/thumbnail?id=' + encodeURIComponent(it.foto) + '&sz=w' + (size || 240);
  return '';
}

function thumbEl(it, size) {
  const url = thumbUrl(it, size);
  const box = h('div', { class: 'thumb' });
  if (url) {
    const img = h('img', { src: url, alt: '', loading: 'lazy', referrerpolicy: 'no-referrer' });
    img.addEventListener('error', () => { img.remove(); box.textContent = '🖼️'; });
    box.append(img);
  } else {
    box.textContent = '🖼️';
  }
  return box;
}

const itemName = (it) => it.typ + ' · ' + it.barva;

function upsertItem(it) {
  const i = S.items.findIndex((x) => x.ean === it.ean);
  const merged = Object.assign({}, i >= 0 ? S.items[i] : {}, it);
  if (i >= 0) S.items[i] = merged; else S.items.push(merged);
  // info je společné pro celý typ
  S.items.forEach((x) => { if (x.typ === merged.typ && merged.info !== undefined) x.info = merged.info; });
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
    a.typ.localeCompare(b.typ, 'cs') || a.barva.localeCompare(b.barva, 'cs') || sizeIdx(a.velikost) - sizeIdx(b.velikost) || a.ean.localeCompare(b.ean));
}

function matches(it, q) {
  if (!q) return true;
  const hay = [it.typ, it.barva, it.velikost, it.ean].join(' ').toLowerCase();
  return q.toLowerCase().split(/\s+/).filter(Boolean).every((w) => hay.includes(w));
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

let stream = null, detector = null, zxingReader = null, loopTimer = null, camStarting = false;
const WANTED = ['ean_13', 'ean_8', 'upc_a', 'upc_e', 'code_128', 'code_39', 'itf'];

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

async function startCamera() {
  if (stream || zxingReader || camStarting) { paused = false; return; }
  camStarting = true;
  paused = false;
  camMsg('');
  try {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error('Prohlížeč nepodporuje kameru (je potřeba HTTPS).');
    }
    const video = $('#video');
    if ('BarcodeDetector' in window) {
      let formats = WANTED;
      try {
        const sup = await BarcodeDetector.getSupportedFormats();
        formats = WANTED.filter((f) => sup.includes(f));
      } catch (e) { /* necháme výchozí */ }
      if (formats.length) detector = new BarcodeDetector({ formats });
    }
    if (detector) {
      stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false
      });
      video.srcObject = stream;
      await video.play().catch(() => {});
      detectLoop();
    } else if (window.ZXing) {
      const hints = new Map();
      hints.set(ZXing.DecodeHintType.POSSIBLE_FORMATS, [
        ZXing.BarcodeFormat.EAN_13, ZXing.BarcodeFormat.EAN_8, ZXing.BarcodeFormat.UPC_A,
        ZXing.BarcodeFormat.UPC_E, ZXing.BarcodeFormat.CODE_128, ZXing.BarcodeFormat.CODE_39]);
      zxingReader = new ZXing.BrowserMultiFormatReader(hints, 150);
      zxingReader.decodeFromConstraints(
        { video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } } },
        video,
        (result) => { if (result) onCode(result.getText()); }
      ).catch((e) => { zxingReader = null; camMsg(cameraErrorText(e)); });
    } else {
      throw new Error('Skener kódů není v tomto prohlížeči k dispozici. Použij zadání kódu ručně.');
    }
  } catch (e) {
    stopCamera();
    camMsg(cameraErrorText(e));
  } finally {
    camStarting = false;
  }
}

function cameraErrorText(e) {
  const n = e && e.name;
  if (n === 'NotAllowedError' || n === 'SecurityError') return 'Přístup ke kameře je zakázaný. Povol ho v nastavení prohlížeče (ikona zámku vedle adresy) a načti stránku znovu. Kód můžeš zadat ručně.';
  if (n === 'NotFoundError') return 'Kamera nebyla nalezena. Kód můžeš zadat ručně.';
  return (e && e.message) || 'Kameru se nepodařilo spustit.';
}

function stopCamera() {
  clearTimeout(loopTimer);
  loopTimer = null;
  if (stream) { stream.getTracks().forEach((t) => t.stop()); stream = null; }
  if (zxingReader) { try { zxingReader.reset(); } catch (e) { /* nic */ } zxingReader = null; }
  detector = null;
  const v = $('#video');
  if (v) v.srcObject = null;
}

function detectLoop() {
  if (!stream || !detector) return;
  const video = $('#video');
  const tick = async () => {
    if (!stream || !detector) return;
    if (!paused && video.readyState >= 2) {
      try {
        const codes = await detector.detect(video);
        if (codes.length && !paused) onCode(codes[0].rawValue);
      } catch (e) { /* snímek se nepovedl, zkusíme další */ }
    }
    loopTimer = setTimeout(tick, 120);
  };
  tick();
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
    const r = await api('scan', { ean, delta });
    if (r.found) {
      const it = upsertItem(r.item);
      if (r.blocked) showResult(it, delta, { blocked: true });
      else showResult(it, delta, {});
      return;
    }
    if (delta === -1) {
      toast('Zboží s kódem ' + ean + ' neexistuje – nelze vydat.', true);
      paused = false;
      return;
    }
    showUnknown(ean, r.similar || []);
  } catch (e) {
    handleError(e);
    paused = false;
  }
}

function showResult(it, delta, o) {
  const out = delta === -1;
  const timerBar = h('i');
  const ksEl = h('div', { class: 'ks' }, it.ks + ' ks');
  const deltaEl = h('div', { class: 'delta' + (out ? ' out' : '') }, o.blocked ? 'beze změny' : (out ? '−1 vydáno' : '+1 přijato'));
  const msg = h('div');
  let timer = null;
  let sheet;
  const stopTimer = () => { clearTimeout(timer); timerBar.classList.remove('run'); };
  const body = [
    h('div', { class: 'res' },
      thumbEl(it, 160),
      h('div', { class: 'main' },
        h('div', { class: 'name' }, itemName(it)),
        h('div', { class: 'muted' }, 'vel. ' + it.velikost),
        h('div', { class: 'muted small' }, it.ean)),
      h('div', null, ksEl, deltaEl)),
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
            const r = await api('scan', { ean: it.ean, delta: -delta });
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
  if (!o.blocked) {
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
      similar.length > 1 ? h('div', { class: 'muted small' }, 'Dalších shodných kódů: ' + (similar.length - 1) + ' (jde o stejný typ, barvu se ověří v průvodci).') : null,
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

function openPicker(o) {
  let sheet;
  const listEl = h('div', { class: 'picker-list' });
  const q = h('input', { type: 'search', placeholder: 'Hledat typ, barvu, velikost…', autocomplete: 'off' });
  const draw = () => {
    const items = sortedItems(S.items.filter((it) => matches(it, q.value)));
    listEl.replaceChildren(...(items.length ? items.map((it) =>
      h('div', { class: 'item', style: 'margin:0', onclick: () => { sheet.close(false); o.onPick(it); } },
        thumbEl(it, 160),
        h('div', { class: 'main' }, h('div', { class: 'name' }, itemName(it)), h('div', { class: 'sub' }, 'vel. ' + it.velikost + ' · ' + it.ean)),
        h('div', { class: 'badge' + (it.ks === 0 ? ' zero' : '') }, it.ks))) : [h('div', { class: 'empty' }, 'Nic nenalezeno.')]));
  };
  q.addEventListener('input', draw);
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

function startWizard(o) {
  paused = true;
  const from = o.from || null;
  const w = {
    step: 0, ean: o.ean || '', noCode: !!o.noCode,
    typ: from ? from.typ : '', newType: false, typeInfo: '',
    barva: from ? from.barva : '', velikost: '',
    photo: '', photoId: from && from.foto ? from.foto : '', fromThumb: from ? thumbUrl(from, 600) : '',
    noPhoto: false
  };
  const STEPS = ['Typ', 'Barva', 'Velikost', 'Fotka', 'Potvrzení'];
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
      S.types.map((t) => h('option', { value: t.typ }, t.typ)),
      h('option', { value: NEW_TYPE }, '➕ Nový typ…'));
    sel.value = w.newType ? NEW_TYPE : w.typ;
    const newBox = h('div', { hidden: !w.newType },
      h('label', null, 'Název nového typu'),
      h('input', { id: 'w-newtyp', value: w.newType ? w.typ : '', placeholder: 'např. Mikina' }),
      h('label', null, 'Dodatečné info k typu (nepovinné, platí pro všechny barvy a velikosti)'),
      h('textarea', { id: 'w-info' }, w.typeInfo));
    const infoBox = h('div', { class: 'muted small', style: 'margin-top:8px' });
    const showInfo = () => {
      const t = S.types.find((x) => x.typ === sel.value);
      infoBox.textContent = t && t.info ? 'Info k typu: ' + t.info : '';
    };
    sel.addEventListener('change', () => {
      newBox.hidden = sel.value !== NEW_TYPE;
      showInfo();
    });
    showInfo();
    return [h('label', null, 'Typ'), sel, infoBox, newBox, nav(() => {
      if (sel.value === NEW_TYPE) {
        const n = $('#w-newtyp').value.trim();
        if (!n) { err = 'Vyplň název nového typu.'; return draw(); }
        const dup = S.types.find((t) => t.typ.toLowerCase() === n.toLowerCase());
        w.newType = !dup; w.typ = dup ? dup.typ : n; w.typeInfo = dup ? '' : $('#w-info').value.trim();
      } else if (!sel.value) { err = 'Vyber typ zboží.'; return draw(); }
      else { w.newType = false; w.typ = sel.value; w.typeInfo = ''; }
      next();
    })];
  }

  function stepColor() {
    const colors = [...new Set(S.items.map((i) => i.barva).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'cs'));
    const inp = h('input', { id: 'w-barva', list: 'w-colors', value: w.barva, placeholder: 'např. černá', autocomplete: 'off' });
    return [h('label', null, 'Barva'), inp,
      h('datalist', { id: 'w-colors' }, colors.map((c) => h('option', { value: c }))),
      nav(() => {
        const v = inp.value.trim();
        if (!v) { err = 'Vyplň barvu.'; return draw(); }
        w.barva = v; next();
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
    const refresh = () => {
      const u = shown();
      prev.style.display = u ? 'block' : 'none';
      if (u) prev.src = u;
      msgEl.textContent = w.photo ? 'Nová fotka je připravená.' : (w.photoId ? 'Použije se stejná fotka jako u předvyplněného zboží. Můžeš vyfotit novou.' : (w.noPhoto ? 'Zboží bude bez fotky.' : 'Vyfoť zboží.'));
    };
    const msgEl = h('div', { class: 'muted', style: 'margin:8px 0' });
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
    const info = w.newType ? w.typeInfo : ((S.types.find((t) => t.typ === w.typ) || {}).info || '');
    const u = w.photo || (w.photoId ? w.fromThumb : '');
    return [
      u ? h('img', { class: 'photo-prev', src: u, alt: '' }) : null,
      h('dl', { class: 'kv' },
        h('dt', null, 'Typ'), h('dd', null, w.typ + (w.newType ? ' (nový)' : '')),
        h('dt', null, 'Barva'), h('dd', null, w.barva),
        h('dt', null, 'Velikost'), h('dd', null, w.velikost),
        h('dt', null, 'Kód'), h('dd', null, w.noCode ? '(interní kód přidělí systém)' : w.ean),
        info ? [h('dt', null, 'Info k typu'), h('dd', null, info)] : null,
        h('dt', null, 'Skladem'), h('dd', null, '1 ks')),
      nav(async (ev) => {
        const btn = ev.currentTarget; btn.disabled = true;
        try {
          const r = await api('create', {
            ean: w.ean, noCode: w.noCode, typ: w.typ, typeInfo: w.typeInfo, barva: w.barva, velikost: w.velikost,
            photo: w.photo || undefined, photoId: !w.photo && w.photoId ? w.photoId : undefined
          });
          S.types = r.types;
          const it = Object.assign({}, r.item);
          if (w.photo) { thumbs[it.ean] = w.photo; }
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

function renderList() {
  const listEl = $('#list');
  if (!listEl) return;
  const sel = $('#filter-type');
  const cur = sel.value;
  sel.replaceChildren(h('option', { value: '' }, 'Všechny typy'), ...S.types.map((t) => h('option', { value: t.typ }, t.typ)));
  sel.value = S.types.some((t) => t.typ === cur) ? cur : '';

  const total = S.items.reduce((a, i) => a + i.ks, 0);
  $('#totals').textContent = S.items.length + ' položek · ' + total + ' ks celkem';

  const q = $('#search').value;
  const typ = sel.value;
  const items = sortedItems(S.items.filter((it) => (!typ || it.typ === typ) && matches(it, q)));
  if (!items.length) {
    listEl.replaceChildren(h('div', { class: 'empty' }, S.items.length ? 'Nic nenalezeno.' : 'Sklad je zatím prázdný. Naskenuj první kus.'));
    return;
  }
  const out = [];
  let curTyp = null;
  items.forEach((it) => {
    if (it.typ !== curTyp) {
      curTyp = it.typ;
      const sum = items.filter((x) => x.typ === curTyp).reduce((a, x) => a + x.ks, 0);
      out.push(h('div', { class: 'group-h' }, h('span', null, curTyp), h('span', null, sum + ' ks')));
    }
    out.push(h('div', { class: 'item', onclick: () => openDetail(it.ean) },
      thumbEl(it, 160),
      h('div', { class: 'main' },
        h('div', { class: 'name' }, it.barva + ' · vel. ' + it.velikost),
        h('div', { class: 'sub' }, it.ean)),
      h('div', { class: 'badge' + (it.ks === 0 ? ' zero' : '') }, it.ks)));
  });
  listEl.replaceChildren(...out);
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
        const r = await api('scan', { ean, delta: d });
        if (r.blocked) toast('Stav je už 0 ks.', true);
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
        h('dt', null, 'Kód'), h('dd', null, it.ean),
        h('dt', null, 'Info k typu'), h('dd', null, it.info || '—')),
      h('div', { class: 'stepper' }, minus, h('div', { class: 'num' }, it.ks), plus),
      h('label', null, 'Opravit počet kusů'),
      h('div', { class: 'row' }, num,
        h('button', { class: 'fixed secondary', onclick: async (ev) => {
          const b = ev.currentTarget; b.disabled = true;
          try { const r = await api('setCount', { ean, count: Number(num.value) }); upsertItem(r.item); toast('Počet uložen.'); draw(); }
          catch (e) { b.disabled = false; handleError(e); }
        } }, 'Uložit')),
      h('div', { class: 'actions' },
        h('button', { class: 'secondary', onclick: () => drawEdit() }, 'Upravit zboží / typ / fotku'),
        h('button', { class: 'ghost', onclick: () => sheet.close() }, 'Zavřít'))
    ]);
  };

  const drawEdit = () => {
    const it = find();
    const e = { barva: it.barva, velikost: it.velikost, typ: it.typ, photo: '', removePhoto: false, info: it.info || '' };
    const typSel = h('select', null, S.types.map((t) => h('option', { value: t.typ }, t.typ)));
    typSel.value = it.typ;
    const barva = h('input', { value: it.barva });
    const velSel = h('select', null, S.sizes.map((s) => h('option', { value: s }, s)));
    velSel.value = it.velikost;
    const infoArea = h('textarea', null, e.info);
    typSel.addEventListener('change', () => { const t = S.types.find((x) => x.typ === typSel.value); infoArea.value = t ? t.info : ''; });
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
      h('label', null, 'Dodatečné info k typu (platí pro všechny barvy a velikosti)'), infoArea,
      h('label', null, 'Barva'), barva,
      h('label', null, 'Velikost'), velSel,
      errBox,
      h('div', { class: 'actions' },
        h('button', { onclick: async (ev) => {
          const b = ev.currentTarget; b.disabled = true;
          try {
            const r = await api('update', { ean, typ: typSel.value, barva: barva.value.trim(), velikost: velSel.value, photo: e.photo || undefined });
            if (infoArea.value.trim() !== (r.item.info || '')) {
              const t = await api('updateType', { typ: typSel.value, info: infoArea.value.trim() });
              S.types = t.types; r.item.info = infoArea.value.trim();
            } else S.types = r.types;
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
      h('div', { class: 'okbox' }, 'V Google Sheetu vznikl list „' + r.name + '“ (' + r.rows + ' řádků): Typ, Barva, EAN, Velikost, Celkem ks, Dodatečné info.'),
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
          S = r.state; persist();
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
  root.replaceChildren(h('div', { class: 'pad' },
    h('h2', null, 'Nastavení'),
    h('div', { class: 'okbox' }, cfg && cfg.pin ? 'Připojeno k API.' : 'Heslo chybí – zadej ho níže.'),
    h('div', { class: 'muted small' }, 'V paměti: ' + S.items.length + ' položek, ' + total + ' ks.'),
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
        localStorage.removeItem(LS_CFG); localStorage.removeItem(LS_STATE);
        cfg = null; S = { items: [], types: [], sizes: [] }; boot();
      } }, 'Odpojit tento telefon')),
    h('p', { class: 'muted small', style: 'margin-top:24px' }, 'Seznamy typů a velikostí, i všechna data, najdeš v Google Sheetu (listy Zboží, Typy, Velikosti, Pohyby).')));
}

/* ---------------- navigace a start ---------------- */

function showView(name) {
  view = name;
  ['scan', 'list', 'settings', 'setup'].forEach((v) => { $('#view-' + v).hidden = v !== name; });
  document.querySelectorAll('#nav button').forEach((b) => b.classList.toggle('on', b.dataset.view === name));
  if (name === 'settings') renderSettings();
  if (name === 'list') renderList();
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
  $('#search').addEventListener('input', renderList);
  $('#filter-type').addEventListener('change', renderList);
  $('#btn-refresh').addEventListener('click', async () => { if (await loadState()) toast('Obnoveno.'); });
  $('#btn-export').addEventListener('click', doExport);
  document.addEventListener('visibilitychange', kickScanner);

  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
  boot();
}

init();
