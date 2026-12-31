import * as pdfjsLib from './vendor/pdfjs/pdf.min.mjs';
pdfjsLib.GlobalWorkerOptions.workerSrc = './vendor/pdfjs/pdf.worker.min.mjs';
const HS = window.HebSearch;
const $ = id => document.getElementById(id);

// ---------- מצב ----------
const S = {
  kind: null,          // 'pdf' | 'doc'
  file: null, fileKey: '', pdf: null, numPages: 0,
  pages: [],           // לכל עמוד: {w,h (ב-scale 1), el, canvas, rendered, renderTask, text:{items,index}|null, ocr:{words,index}|null, scanned}
  scale: 1, zoomMode: 'width',
  results: [], cur: -1, query: '',
  extractDone: 0, ocrCancel: false, modelVer: null,
};

// ---------- הודעות סטטוס ----------
let statusTimer = null;
function status(text, opts = {}) {
  // בזמן זיהוי, הודעות אחרות לא מסתירות את שורת ההתקדמות ואת כפתור הביטול
  if (S.ocrRunning && !opts.ocr) return;
  const box = $('status');
  if (!text) { box.style.display = 'none'; return; }
  box.style.display = 'block';
  $('statusText').textContent = text;
  $('statusCancel').hidden = !opts.cancel;
  $('statusCancel').onclick = opts.cancel || null;
  const bar = box.querySelector('.bar');
  bar.hidden = opts.progress == null;
  if (opts.progress != null) bar.firstElementChild.style.width = (opts.progress * 100).toFixed(1) + '%';
  clearTimeout(statusTimer);
  if (opts.hide) statusTimer = setTimeout(() => status(''), opts.hide);
}

// ---------- פתיחת קובץ ----------
async function openFile(file) {
  if (!file) return;
  closeDoc();
  S.file = file;
  S.fileKey = `${file.name}|${file.size}|${file.lastModified || 0}`;
  $('fname').textContent = file.name;
  document.title = file.name + ' – קורא ספרים';
  $('drop').style.display = 'none';
  const name = file.name.toLowerCase();
  try {
    if (name.endsWith('.pdf') || file.type === 'application/pdf') await openPdf(file);
    else if (name.endsWith('.docx')) await openDocx(file);
    else if (name.endsWith('.txt') || file.type.startsWith('text/')) await openTxt(file);
    else if (name.endsWith('.doc')) { showDropMsg('קובצי וורד ישנים (doc) לא נפתחים כאן. אפשר לשמור אותם בוורד כ-docx ולפתוח שוב.'); }
    else showDropMsg('סוג הקובץ הזה לא נתמך. אפשר לפתוח PDF, docx או txt.');
  } catch (e) {
    console.error(e);
    showDropMsg('לא הצלחתי לפתוח את הקובץ: ' + (e && e.message || e));
  }
  $('btnPrint').disabled = !S.kind;
  $('btnShare').disabled = !S.kind;
}
function showDropMsg(msg) {
  $('drop').style.display = 'flex';
  $('drop').querySelector('div:nth-child(2)').textContent = msg;
}
function closeDoc() {
  S.ocrCancel = true;
  if (S.pdf) { try { S.pdf.destroy(); } catch {} }
  Object.assign(S, { kind: null, pdf: null, numPages: 0, pages: [], results: [], cur: -1, extractDone: 0 });
  $('pages').innerHTML = '';
  $('results').innerHTML = '';
  $('outline').innerHTML = '<div class="empty">אין מסמך פתוח.</div>';
  $('searchInfo').textContent = '';
  $('btnOcr').disabled = true;
  status('');
}

// ---------- PDF ----------
async function openPdf(file) {
  S.kind = 'pdf';
  const data = new Uint8Array(await file.arrayBuffer());
  S.pdfBytes = data.slice(0);
  status('פותח את הקובץ…');
  const pdf = await pdfjsLib.getDocument({
    data, cMapUrl: './vendor/pdfjs/cmaps/', cMapPacked: true,
    standardFontDataUrl: './vendor/pdfjs/standard_fonts/', isEvalSupported: false,
  }).promise;
  S.pdf = pdf; S.numPages = pdf.numPages;
  $('pageCount').textContent = '/ ' + pdf.numPages;
  const p1 = await pdf.getPage(1);
  const v1 = p1.getViewport({ scale: 1 });
  for (let i = 0; i < pdf.numPages; i++) S.pages.push({ w: v1.width, h: v1.height, sized: i === 0, rendered: 0, text: null, ocr: null, scanned: false });
  buildPageEls();
  applyZoom(S.zoomMode);
  setupObserver();
  status('');
  loadOutline();
  extractAllText();
}

function buildPageEls() {
  const frag = document.createDocumentFragment();
  S.pages.forEach((p, i) => {
    const el = document.createElement('div');
    el.className = 'page'; el.dataset.i = i;
    el.innerHTML = `<div class="pnum">${i + 1}</div>`;
    p.el = el; frag.appendChild(el);
  });
  $('pages').appendChild(frag);
}

function layoutPages() {
  S.pages.forEach(p => {
    p.el.style.width = Math.floor(p.w * S.scale) + 'px';
    p.el.style.height = Math.floor(p.h * S.scale) + 'px';
  });
}

function fitScale(mode) {
  const main = $('main');
  const p = S.pages[currentPage() - 1] || S.pages[0];
  if (!p) return 1;
  const availW = main.clientWidth - 40, availH = main.clientHeight - 30;
  if (mode === 'width') return Math.max(0.2, availW / p.w);
  if (mode === 'page') return Math.max(0.2, Math.min(availW / p.w, availH / p.h));
  return +mode;
}

function applyZoom(mode, keepPage = true) {
  if (S.kind === 'doc') { applyDocZoom(mode); return; }
  if (!S.pages.length) return;
  const pg = keepPage ? currentPage() : 1;
  const main = $('main');
  const p = S.pages[pg - 1];
  const rel = p && p.el ? (main.scrollTop - p.el.offsetTop) / (p.el.offsetHeight || 1) : 0;
  S.zoomMode = mode;
  S.scale = fitScale(mode);
  setZoomSel();
  layoutPages();
  S.pages.forEach(pp => { pp.rendered = 0; });
  if (p) main.scrollTop = p.el.offsetTop + rel * p.el.offsetHeight;
  renderVisible();
}
function setZoomSel() {
  const sel = $('zoomSel');
  const val = String(S.zoomMode);
  if ([...sel.options].some(o => o.value === val && !o.hidden)) sel.value = val;
  else { const c = sel.querySelector('[value=custom]'); c.hidden = false; c.textContent = Math.round(S.scale * 100) + '%'; sel.value = 'custom'; }
}
function zoomStep(dir) {
  const steps = [0.25, 0.33, 0.5, 0.67, 0.75, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5];
  const cur = S.kind === 'doc' ? (S.docScale || 1) : S.scale;
  let next = dir > 0 ? steps.find(s => s > cur + 0.01) : [...steps].reverse().find(s => s < cur - 0.01);
  if (!next) return;
  applyZoom(String(next));
}

// עמוד נוכחי לפי הגלילה
function currentPage() {
  if (!S.pages.length) return 1;
  const top = $('main').scrollTop + 60;
  let lo = 0, hi = S.pages.length - 1;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (S.pages[mid].el.offsetTop <= top) lo = mid; else hi = mid - 1; }
  return lo + 1;
}
function goPage(n, yFrac) {
  n = Math.max(1, Math.min(S.numPages, n | 0));
  const p = S.pages[n - 1]; if (!p) return;
  $('main').scrollTop = p.el.offsetTop - 10 + (yFrac ? yFrac * p.el.offsetHeight - $('main').clientHeight / 3 : 0);
  $('pageNum').value = n;
}

// ---------- ציור עמודים ----------
let observer = null;
function setupObserver() {
  observer = new IntersectionObserver(() => renderVisible(), { root: $('main'), rootMargin: '600px 0px' });
  S.pages.forEach(p => observer.observe(p.el));
}
let renderQueued = false;
// דפדוף מהיר: קודם תצוגה מהירה באיכות נמוכה, ואחרי שהדפדוף נעצר מחדדים
let hiTimer = null;
function renderVisible() {
  if (renderQueued) return; renderQueued = true;
  requestAnimationFrame(() => {
    renderQueued = false;
    if (S.kind !== 'pdf') return;
    const main = $('main'), vTop = main.scrollTop, vBot = vTop + main.clientHeight;
    const top = vTop - 1200, bot = vBot + 1200;
    S.pages.forEach((p, i) => {
      const t = p.el.offsetTop, b = t + p.el.offsetHeight;
      const near = b > top && t < bot;
      if (near && !p.low && p.rendered !== S.scale) renderLow(i);
      else if (!near && (p.rendered || p.low) && (t > bot + 4000 || b < top - 4000)) unrenderPage(i);
    });
    $('pageNum').value = currentPage();
    clearTimeout(hiTimer);
    hiTimer = setTimeout(() => {
      const vt = main.scrollTop - 300, vb = main.scrollTop + main.clientHeight + 300;
      S.pages.forEach((p, i) => {
        const t = p.el.offsetTop, b = t + p.el.offsetHeight;
        const vis = b > vt && t < vb;
        if (vis && p.rendered !== S.scale) renderPage(i);
        else if (!vis && p.renderTask) { try { p.renderTask.cancel(); } catch {} p.renderTask = null; p.rendered = 0; }
      });
    }, 160);
  });
}
// תצוגה מהירה: ציור קטן שנמתח לגודל הדף
const lowQueue = []; let lowBusy = false;
function renderLow(i) {
  const p = S.pages[i]; if (p.low || p.lowQueued) return;
  p.lowQueued = true; lowQueue.push(i); pumpLow();
}
async function pumpLow() {
  if (lowBusy) return; lowBusy = true;
  const pdf = S.pdf;
  while (lowQueue.length) {
    // קודם העמוד הקרוב ביותר לעמוד הנוכחי
    const cp = currentPage() - 1;
    lowQueue.sort((a, b) => Math.abs(a - cp) - Math.abs(b - cp));
    const i = lowQueue.shift(); const p = S.pages[i];
    if (!p || S.pdf !== pdf) break;
    p.lowQueued = false;
    if (p.low || p.rendered === S.scale) continue;
    try {
      const page = await pdf.getPage(i + 1);
      const v1 = page.getViewport({ scale: 1 });
      const ls = Math.min(1, 420 / v1.width);
      const vp = page.getViewport({ scale: ls });
      const c = document.createElement('canvas'); c.width = Math.ceil(vp.width); c.height = Math.ceil(vp.height); c.className = 'lowc';
      await page.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise;
      if (S.pdf !== pdf) break;
      if (p.rendered !== S.scale || !p.el.querySelector('canvas:not(.lowc)')) {
        p.el.querySelectorAll('canvas.lowc').forEach(n => n.remove());
        p.el.insertBefore(c, p.el.firstChild);
      }
      p.low = true;
    } catch (e) {}
  }
  lowBusy = false;
}
function unrenderPage(i) {
  const p = S.pages[i];
  if (p.renderTask) { try { p.renderTask.cancel(); } catch {} p.renderTask = null; }
  p.el.querySelectorAll('canvas,.textLayer,.hlLayer').forEach(n => n.remove());
  p.rendered = 0; p.low = false;
}
async function renderPage(i) {
  const p = S.pages[i];
  const scale = S.scale;
  p.rendered = scale;
  if (p.renderTask) { try { p.renderTask.cancel(); } catch {} }
  let page;
  try { page = await S.pdf.getPage(i + 1); } catch { return; }
  if (!p.sized) {
    const v = page.getViewport({ scale: 1 });
    p.sized = true;
    if (Math.abs(v.width - p.w) > 1 || Math.abs(v.height - p.h) > 1) { p.w = v.width; p.h = v.height; p.el.style.width = Math.floor(p.w * scale) + 'px'; p.el.style.height = Math.floor(p.h * scale) + 'px'; }
  }
  const viewport = page.getViewport({ scale });
  // חדות: מציירים לפי צפיפות המסך, עד גבול של כ-16 מיליון פיקסלים לעמוד
  let dpr = Math.min(window.devicePixelRatio || 1, 3);
  const maxPx = 16e6;
  if (viewport.width * viewport.height * dpr * dpr > maxPx) dpr = Math.max(0.5, Math.sqrt(maxPx / (viewport.width * viewport.height)));
  const canvas = document.createElement('canvas');
  canvas.width = Math.floor(viewport.width * dpr); canvas.height = Math.floor(viewport.height * dpr);
  const task = page.render({ canvasContext: canvas.getContext('2d'), viewport, transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : null });
  p.renderTask = task;
  try { await task.promise; } catch (e) { return; }
  if (p.rendered !== scale) return;
  p.el.querySelectorAll('canvas:not(.lowc),.textLayer,.hlLayer').forEach(n => n.remove());
  p.el.appendChild(canvas);
  // שכבת טקסט לבחירה והעתקה
  try {
    const tc = p.textContent || await page.getTextContent();
    const tl = document.createElement('div'); tl.className = 'textLayer';
    tl.style.setProperty('--scale-factor', scale);
    p.el.appendChild(tl);
    const layer = new pdfjsLib.TextLayer({ textContentSource: tc, container: tl, viewport });
    await layer.render();
  } catch (e) { /* לא חיוני */ }
  addOcrLayer(i);
  const hl = document.createElement('div'); hl.className = 'hlLayer'; p.el.appendChild(hl);
  p.renderTask = null;
  drawHighlights(i);
}
// שכבת טקסט שקופה מעל דף סרוק, כדי שאפשר יהיה לסמן ולהעתיק את מה שזוהה
function addOcrLayer(i) {
  const p = S.pages[i];
  p.el.querySelectorAll('.ocrLayer').forEach(n => n.remove());
  if (!p.ocr || !p.ocr.words.length || !p.rendered) return;
  const sc = S.scale, L = document.createElement('div'); L.className = 'ocrLayer';
  for (const w of p.ocr.words) {
    const sp = document.createElement('span');
    const h = (w.y1 - w.y0) * sc;
    sp.textContent = w.t + (w.eol ? '' : ' ');
    sp.style.cssText = `left:${w.x0 * sc}px;top:${w.y0 * sc}px;width:${(w.x1 - w.x0) * sc}px;height:${h}px;font-size:${h * 0.85}px;line-height:${h}px`;
    L.appendChild(sp);
  }
  const hl = p.el.querySelector('.hlLayer');
  p.el.insertBefore(L, hl || null);
}

// ---------- העתקה בסדר הנכון ----------
const HEB = /[\u0590-\u05FF]/g, FINAL_START = /(^|\s)[םןץףך][\u05D0-\u05EA]/, FINAL_END = /[םןץףך](\s|$)/;
function fixReversed(t) {
  // טקסט עברי שנשמר בקובץ הפוך: אות סופית בתחילת מילה ולא בסופה
  if (FINAL_START.test(t) && !FINAL_END.test(t)) return [...t].reverse().join('');
  return t;
}
function orderText(items) {
  if (!items.length) return '';
  items.sort((a, b) => a.pg - b.pg || a.top - b.top);
  const lines = [];
  for (const it of items) {
    const ln = lines[lines.length - 1];
    if (ln && ln.pg === it.pg && Math.abs(it.top - ln.top) < Math.max(ln.h, it.h) * 0.5) ln.items.push(it);
    else lines.push({ pg: it.pg, top: it.top, h: it.h, items: [it] });
  }
  return lines.map(ln => {
    const txt = ln.items.map(x => x.t).join('');
    const rtl = (txt.match(HEB) || []).length > txt.replace(/\s/g, '').length * 0.3;
    ln.items.sort((a, b) => rtl ? b.r - a.r : a.l - b.l);
    let s2 = '', prev = null;
    for (const it of ln.items) {
      if (prev) {
        const gap = rtl ? prev.l - it.r : it.l - prev.r;
        if (gap > it.h * 0.2 && !/\s$/.test(s2) && !/^\s/.test(it.t)) s2 += ' ';
      }
      s2 += rtl ? fixReversed(it.t) : it.t; prev = it;
    }
    return s2.replace(/\s+/g, ' ').trim();
  }).filter(Boolean).join('\n');
}
document.addEventListener('copy', e => {
  const sel = window.getSelection(); if (!sel || sel.isCollapsed || !sel.rangeCount) return;
  const range = sel.getRangeAt(0);
  const pagesEl = $('pages'); if (!pagesEl.contains(range.commonAncestorContainer)) return;
  const spans = [...pagesEl.querySelectorAll('.textLayer span, .ocrLayer span')].filter(sp => !sp.querySelector('span') && range.intersectsNode(sp));
  if (!spans.length) return;
  const items = [];
  for (const sp of spans) {
    let t = sp.textContent;
    const tn = sp.firstChild;
    if (tn && range.endContainer === tn) t = t.slice(0, range.endOffset);
    if (tn && range.startContainer === tn) t = t.slice(range.startOffset);
    if (!t.trim()) continue;
    const r = sp.getBoundingClientRect(), pg = sp.closest('.page');
    items.push({ t, l: r.left, r: r.right, top: r.top + window.scrollY + (pg ? pg.offsetTop : 0), h: r.height || 10, pg: pg ? pg.offsetTop : 0 });
  }
  const out = orderText(items);
  if (!out) return;
  e.clipboardData.setData('text/plain', out);
  e.preventDefault();
});

// ---------- כותרות ----------
async function loadOutline() {
  const box = $('outline');
  let outline = null;
  try { outline = await S.pdf.getOutline(); } catch {}
  if (outline && outline.length) {
    box.innerHTML = '';
    const add = async (items, depth) => {
      for (const it of items) {
        const d = document.createElement('div'); d.className = 'oi';
        d.style.paddingInlineStart = (12 + depth * 16) + 'px';
        d.textContent = it.title; d.dir = 'auto';
        d.onclick = async () => {
          try {
            let dest = it.dest; if (typeof dest === 'string') dest = await S.pdf.getDestination(dest);
            if (dest) { const idx = typeof dest[0] === 'number' ? dest[0] : await S.pdf.getPageIndex(dest[0]); goPage(idx + 1); }
          } catch {}
        };
        box.appendChild(d);
        if (it.items && it.items.length) await add(it.items, depth + 1);
      }
    };
    await add(outline, 0);
    S.hasOutline = true;
  } else {
    S.hasOutline = false;
    box.innerHTML = '<div class="empty">אין בקובץ תוכן עניינים מובנה. אחרי שהקובץ ייסרק לחיפוש, יוצגו כאן שורות שנראות כמו כותרות.</div>';
  }
}
function buildGuessedHeadings() {
  if (S.hasOutline) return;
  const sizes = [];
  S.pages.forEach(p => p.text && p.text.items.forEach(it => { if (it.str && it.str.trim()) sizes.push(Math.hypot(it.transform[2], it.transform[3])); }));
  if (sizes.length < 20) { $('outline').innerHTML = '<div class="empty">לא נמצאו כותרות בקובץ.</div>'; return; }
  sizes.sort((a, b) => a - b);
  const median = sizes[Math.floor(sizes.length / 2)];
  const heads = [];
  S.pages.forEach((p, pi) => {
    if (!p.text) return;
    // מקבצים פריטים לשורות
    const lines = [];
    for (const it of p.text.items) {
      if (!it.str || !it.str.trim()) continue;
      const h = Math.hypot(it.transform[2], it.transform[3]), y = it.transform[5];
      let L = lines.find(l => Math.abs(l.y - y) < h * 0.5 && Math.abs(l.h - h) < h * 0.2);
      if (!L) { L = { y, h, parts: [] }; lines.push(L); }
      L.parts.push(it);
    }
    for (const L of lines) {
      if (L.h < median * 1.3) continue;
      const rtl = L.parts.some(it => /[\u0590-\u05ff]/.test(it.str));
      L.parts.sort((a, b) => rtl ? b.transform[4] - a.transform[4] : a.transform[4] - b.transform[4]);
      const t = L.parts.map(x => x.str).join(' ').replace(/\s+/g, ' ').trim();
      if (t.length < 2 || t.length > 80) continue;
      heads.push({ t, page: pi + 1, h: L.h, yf: 1 - L.y / p.h });
    }
  });
  if (!heads.length) { $('outline').innerHTML = '<div class="empty">לא נמצאו כותרות בקובץ.</div>'; return; }
  const big = [...new Set(heads.map(h => Math.round(h.h)))].sort((a, b) => b - a);
  const box = $('outline'); box.innerHTML = '<div class="empty" style="padding:8px 12px;font-size:12px">אין תוכן עניינים בקובץ. אלה שורות באותיות גדולות שנראות כמו כותרות.</div>';
  heads.slice(0, 2000).forEach(h => {
    const d = document.createElement('div'); d.className = 'oi'; d.dir = 'auto';
    const lvl = Math.min(2, big.indexOf(Math.round(h.h)));
    d.style.paddingInlineStart = (12 + lvl * 16) + 'px';
    d.innerHTML = `${escapeHtml(h.t)} <span style="color:#889;font-size:11px">(${h.page})</span>`;
    d.onclick = () => goPage(h.page, h.yf);
    box.appendChild(d);
  });
}

// ---------- הוצאת טקסט לחיפוש ----------
async function extractAllText() {
  const n = S.numPages, pdf = S.pdf;
  let scanned = 0;
  for (let i = 0; i < n; i++) {
    if (S.pdf !== pdf) return;
    try {
      const page = await pdf.getPage(i + 1);
      const tc = await page.getTextContent();
      const p = S.pages[i];
      p.textContent = tc;
      const items = tc.items;
      const index = HS.buildIndex(HS.piecesFromPdfItems(items));
      p.text = { items, index };
      const letters = index.norm.replace(/\s/g, '').length;
      p.scanned = letters < 15;
      if (p.scanned) scanned++;
      if (!p.sized) { const v = page.getViewport({ scale: 1 }); if (Math.abs(v.width - p.w) > 1 || Math.abs(v.height - p.h) > 1) { p.w = v.width; p.h = v.height; p.el.style.width = Math.floor(p.w * S.scale) + 'px'; p.el.style.height = Math.floor(p.h * S.scale) + 'px'; } p.sized = true; }
      page.cleanup();
    } catch (e) { console.warn('page', i, e); }
    S.extractDone = i + 1;
    if (i % 10 === 9 || i === n - 1) {
      status(`מכין את הקובץ לחיפוש: ${i + 1} מתוך ${n}`, { progress: (i + 1) / n });
      if (S.query) runSearch(true);
      await new Promise(r => setTimeout(r, 0));
    }
  }
  S.scannedCount = scanned;
  $('btnOcr').disabled = false;
  await loadCachedOcr();
  if (scanned > 0) {
    const cachedOcr = S.pages.filter(p => p.scanned && p.ocr).length;
    const left = scanned - cachedOcr;
    if (left > 0) status(`${left} עמודים בקובץ הם סריקה בלי טקסט. כדי לחפש בהם, לוחצים על "זיהוי טקסט בסריקה".`, { hide: 9000 });
    else status(`הקובץ מוכן לחיפוש (כולל ${cachedOcr} עמודים סרוקים שזוהו בעבר).`, { hide: 4000 });
  } else status('הקובץ מוכן לחיפוש.', { hide: 2500 });
  buildGuessedHeadings();
  if (S.query) runSearch(true);
}

// ---------- חיפוש ----------
let searchTimer = null;
function scheduleSearch() { clearTimeout(searchTimer); searchTimer = setTimeout(() => runSearch(false), 250); }
function runSearch(keepCur) {
  const raw = $('q').value;
  const q = HS.normQuery(raw);
  S.query = q;
  const opts = { wholeWord: $('optWhole').checked, prefixes: $('optPrefix').checked && !$('optWhole').checked, skip: $('optSkip').checked ? +$('optSkipN').value : 0 };
  const prevCur = S.results[S.cur];
  S.results = [];
  if (!q) { renderResults(); clearAllHighlights(); return; }
  if (S.kind === 'pdf') {
    S.pages.forEach((p, i) => {
      for (const src of ['text', 'ocr']) {
        const t = p[src]; if (!t) continue;
        for (const m of HS.findAll(t.index, q, opts)) S.results.push({ page: i, src, m });
      }
    });
  } else if (S.kind === 'doc') {
    for (const m of HS.findAll(S.docIndex, q, opts)) S.results.push({ page: 0, src: 'doc', m });
  }
  if (keepCur && prevCur) {
    const k = S.results.findIndex(r => r.page === prevCur.page && r.m.start === prevCur.m.start && r.src === prevCur.src);
    S.cur = k;
  } else S.cur = -1;
  renderResults();
  if (S.kind === 'doc') markDoc();
  else S.pages.forEach((p, i) => drawHighlights(i));
  if (!keepCur && S.results.length) gotoResult(firstResultFromHere());
}
function firstResultFromHere() {
  if (S.kind !== 'pdf') return 0;
  const cp = currentPage() - 1;
  const k = S.results.findIndex(r => r.page >= cp);
  return k < 0 ? 0 : k;
}
function renderResults() {
  const box = $('results');
  const n = S.results.length;
  if (!S.query) { box.innerHTML = ''; $('searchInfo').textContent = ''; return; }
  const pagesHit = new Set(S.results.map(r => r.page)).size;
  let info = n ? (S.kind === 'pdf' ? `${n} תוצאות ב-${pagesHit} עמודים` : `${n} תוצאות`) : 'לא נמצא';
  if (S.kind === 'pdf' && S.extractDone < S.numPages) info += ` (נסרקו ${S.extractDone} מתוך ${S.numPages} עמודים)`;
  const unOcr = S.kind === 'pdf' ? S.pages.filter(p => p.scanned && !p.ocr).length : 0;
  $('searchInfo').textContent = info;
  const MAX = 3000;
  const html = [];
  S.results.slice(0, MAX).forEach((r, k) => {
    const idx = r.src === 'doc' ? S.docIndex : S.pages[r.page][r.src].index;
    const sn = HS.snippet(idx, r.m, 40);
    const where = r.src === 'doc' ? (docSectionFor(r.m.start) || '') : `עמוד ${r.page + 1}`;
    html.push(`<div class="res${k === S.cur ? ' cur' : ''}" data-k="${k}"><div class="pg">${escapeHtml(where)}${r.src === 'ocr' ? '<span class="ocrtag">מזיהוי סריקה</span>' : ''}</div><div dir="auto">${escapeHtml(sn.pre)}<mark>${escapeHtml(sn.hit)}</mark>${escapeHtml(sn.post)}</div></div>`);
  });
  if (n > MAX) html.push(`<div class="empty">מוצגות ${MAX} התוצאות הראשונות.</div>`);
  if (unOcr) html.push(`<div class="empty">${unOcr} עמודים סרוקים עוד לא זוהו, ולכן לא חיפשתי בהם. לוחצים על "זיהוי טקסט בסריקה" כדי לכלול אותם.</div>`);
  box.innerHTML = html.join('');
}
function gotoResult(k) {
  if (!S.results.length) return;
  k = (k + S.results.length) % S.results.length;
  S.cur = k;
  const r = S.results[k];
  document.querySelectorAll('#results .res.cur').forEach(e => e.classList.remove('cur'));
  const el = document.querySelector(`#results .res[data-k="${k}"]`);
  if (el) { el.classList.add('cur'); el.scrollIntoView({ block: 'nearest' }); }
  $('searchInfo').textContent = `${k + 1} מתוך ${S.results.length}`;
  if (S.kind === 'doc') { markDocCurrent(); return; }
  const rects = resultRects(r);
  const p = S.pages[r.page];
  const yf = rects.length ? rects[0].y / p.h : 0;
  goPage(r.page + 1, yf);
  S.pages.forEach((pp, i) => drawHighlights(i));
}

// מלבנים (ביחידות עמוד, scale 1, ראשית למעלה-שמאל) של תוצאה
function resultRects(r) {
  const p = S.pages[r.page];
  const t = p[r.src]; if (!t) return [];
  const refs = new Set();
  for (let i = r.m.start; i < r.m.end; i++) refs.add(t.index.refs[i]);
  const out = [];
  if (r.src === 'text') {
    for (const ref of refs) {
      const it = t.items[ref]; if (!it || !it.transform) continue;
      const h = Math.hypot(it.transform[2], it.transform[3]);
      const x = it.transform[4], y = it.transform[5];
      const w = it.width || h * it.str.length * 0.5;
      // מערכת הצירים של PDF: y כלפי מעלה
      out.push({ x, y: p.h - y - h * 0.85, w, h: h * 1.15 });
    }
  } else {
    for (const ref of refs) { const wd = t.words[ref]; if (wd) out.push({ x: wd.x0, y: wd.y0, w: wd.x1 - wd.x0, h: wd.y1 - wd.y0 }); }
  }
  return out;
}
function clearAllHighlights() { document.querySelectorAll('.hlLayer').forEach(l => l.innerHTML = ''); document.querySelectorAll('#doc mark').forEach(m => m.replaceWith(...m.childNodes)); }
function drawHighlights(i) {
  const p = S.pages[i]; if (!p || !p.el) return;
  const layer = p.el.querySelector('.hlLayer'); if (!layer) return;
  layer.innerHTML = '';
  if (!S.query) return;
  const curR = S.results[S.cur];
  S.results.forEach(r => {
    if (r.page !== i) return;
    const isCur = r === curR;
    for (const rc of resultRects(r)) {
      const d = document.createElement('div'); d.className = 'hl' + (isCur ? ' cur' : '');
      d.style.left = (rc.x * S.scale) + 'px'; d.style.top = (rc.y * S.scale) + 'px';
      d.style.width = (rc.w * S.scale) + 'px'; d.style.height = (rc.h * S.scale) + 'px';
      layer.appendChild(d);
    }
  });
}

// ---------- בחירת קטע: העתקה כטקסט או כתמונה ----------
let regionMode = false, regionSel = null;
function setRegionMode(on) { regionMode = on; $('btnRegion').classList.toggle('on', on); document.body.classList.toggle('regionMode', on); if (!on) hideRegionMenu(); }
function hideRegionMenu() { $('regionMenu').style.display = 'none'; if (regionSel) { regionSel.box.remove(); regionSel = null; } }
$('pages').addEventListener('mousedown', e => {
  if (e.button !== 0 || !(regionMode || e.altKey)) return;
  const pg = e.target.closest('.page'); if (!pg) return;
  e.preventDefault(); hideRegionMenu();
  const pr = pg.getBoundingClientRect(), x0 = e.clientX - pr.left, y0 = e.clientY - pr.top;
  const box = document.createElement('div'); box.className = 'regionBox'; pg.appendChild(box);
  regionSel = { pg, box, x0, y0, x1: x0, y1: y0 };
  const move = ev => {
    const r = pg.getBoundingClientRect();
    regionSel.x1 = Math.max(0, Math.min(r.width, ev.clientX - r.left)); regionSel.y1 = Math.max(0, Math.min(r.height, ev.clientY - r.top));
    const L = Math.min(regionSel.x0, regionSel.x1), T = Math.min(regionSel.y0, regionSel.y1);
    box.style.cssText = `left:${L}px;top:${T}px;width:${Math.abs(regionSel.x1 - regionSel.x0)}px;height:${Math.abs(regionSel.y1 - regionSel.y0)}px`;
  };
  const up = ev => {
    document.removeEventListener('mousemove', move); document.removeEventListener('mouseup', up);
    if (Math.abs(regionSel.x1 - regionSel.x0) < 6 || Math.abs(regionSel.y1 - regionSel.y0) < 6) { hideRegionMenu(); return; }
    const m = $('regionMenu'); m.style.display = 'block';
    m.style.left = Math.min(window.innerWidth - 190, ev.clientX + 6) + 'px'; m.style.top = Math.min(window.innerHeight - 110, ev.clientY + 6) + 'px';
  };
  document.addEventListener('mousemove', move); document.addEventListener('mouseup', up);
});
function regionRect() { const r = regionSel; return { L: Math.min(r.x0, r.x1), T: Math.min(r.y0, r.y1), R: Math.max(r.x0, r.x1), B: Math.max(r.y0, r.y1) }; }
async function regionCopyText() {
  const { pg } = regionSel, q = regionRect(), pr = pg.getBoundingClientRect(), items = [];
  for (const sp of pg.querySelectorAll('.textLayer span, .ocrLayer span')) {
    if (sp.querySelector('span') || !sp.textContent.trim()) continue;
    const r = sp.getBoundingClientRect(), cx = (r.left + r.right) / 2 - pr.left, cy = (r.top + r.bottom) / 2 - pr.top;
    if (cx >= q.L && cx <= q.R && cy >= q.T && cy <= q.B) items.push({ t: sp.textContent, l: r.left, r: r.right, top: r.top, h: r.height || 10, pg: 0 });
  }
  let txt = orderText(items);
  if (!txt) txt = await ocrRegion(pg, q);
  hideRegionMenu();
  if (!txt) { status('לא נמצא טקסט בקטע.', { hide: 5000 }); return; }
  try { await navigator.clipboard.writeText(txt); status('הטקסט הועתק.', { hide: 2500 }); } catch { status('הדפדפן לא אישר העתקה.', { hide: 4000 }); }
}
// זיהוי מיידי של הקטע שסומן בלבד
async function ocrRegion(pg, q) {
  const i = +pg.dataset.i, p = S.pages[i];
  status('מזהה את הקטע…');
  try {
    const page = await S.pdf.getPage(i + 1);
    const scale = S.scale * Math.max(1, 300 / 72 / S.scale);
    const vp = page.getViewport({ scale });
    const f = scale / S.scale, w = Math.round((q.R - q.L) * f), h = Math.round((q.B - q.T) * f);
    const full = document.createElement('canvas'); full.width = Math.ceil(vp.width); full.height = Math.ceil(vp.height);
    await page.render({ canvasContext: full.getContext('2d'), viewport: vp }).promise;
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    c.getContext('2d').drawImage(full, Math.round(q.L * f), Math.round(q.T * f), w, h, 0, 0, w, h);
    binarize(c.getContext('2d'), w, h, $('optSmall').checked);
    const sch = await getScheduler();
    const r = await sch.addJob('recognize', c);
    status('');
    return (r.data.text || '').replace(/[ \t]+/g, ' ').trim();
  } catch (e) { console.error(e); status(''); return ''; }
}
async function regionCopyImage() {
  const { pg } = regionSel, q = regionRect();
  const cv = pg.querySelector('canvas:not(.lowc)') || pg.querySelector('canvas.lowc');
  hideRegionMenu();
  if (!cv) { status('הדף עוד לא מוצג.', { hide: 3000 }); return; }
  const k = cv.width / pg.clientWidth, w = Math.round((q.R - q.L) * k), h = Math.round((q.B - q.T) * k);
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  c.getContext('2d').drawImage(cv, Math.round(q.L * k), Math.round(q.T * k), w, h, 0, 0, w, h);
  try {
    const blob = await new Promise(r => c.toBlob(r, 'image/png'));
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
    status('התמונה הועתקה. אפשר להדביק בוורד, בוואטסאפ ובכל מקום.', { hide: 3500 });
  } catch { status('הדפדפן לא אישר העתקת תמונה.', { hide: 4000 }); }
}
$('btnRegion').onclick = () => setRegionMode(!regionMode);
$('regionMenu').onclick = e => { const b = e.target.closest('[data-ract]'); if (!b) return; if (b.dataset.ract === 'text') regionCopyText(); else if (b.dataset.ract === 'img') regionCopyImage(); else hideRegionMenu(); };
document.addEventListener('keydown', e => { if (e.key === 'Escape') { hideRegionMenu(); setRegionMode(false); } });

// ---------- בהירות רקע הדף ----------
function applyBg() {
  const mode = $('optBg').value, br = +$('optBright').value;
  const f = { '': '', warm: 'sepia(.55) brightness(.97) ', night: 'invert(.9) hue-rotate(180deg) ' }[mode] || '';
  document.documentElement.style.setProperty('--pageFilter', (f + (br !== 100 ? `brightness(${br / 100})` : '')).trim() || 'none');
  document.body.classList.toggle('nightDoc', mode === 'night');
  localStorage.setItem('bgMode', mode); localStorage.setItem('bgBright', br);
}
$('optBg').value = localStorage.getItem('bgMode') || ''; $('optBright').value = localStorage.getItem('bgBright') || 100;
$('optBg').onchange = applyBg; $('optBright').oninput = applyBg; applyBg();

// ---------- התקנה ושיתוף התוכנה ----------
let installEvt = null;
window.addEventListener('beforeinstallprompt', e => { e.preventDefault(); installEvt = e; $('btnInstall').hidden = false; });
window.addEventListener('appinstalled', () => { $('btnInstall').hidden = true; installEvt = null; });
$('btnInstall').onclick = async () => { if (!installEvt) return; installEvt.prompt(); try { await installEvt.userChoice; } catch {} installEvt = null; $('btnInstall').hidden = true; };
const APP_URL = 'https://shshuly-cell.github.io/korei-sfarim/';
async function shareApp() {
  const text = 'קורא ספרים: תוכנה חינמית לקריאה וחיפוש בעברית בקובצי PDF ווורד, כולל זיהוי טקסט בדפים סרוקים וכתב רש"י. עובדת גם בלי אינטרנט.';
  try { if (navigator.share) { await navigator.share({ title: 'קורא ספרים', text, url: APP_URL }); return; } } catch (e) { if (e && e.name === 'AbortError') return; }
  try { await navigator.clipboard.writeText(text + '\n' + APP_URL); status('הקישור הועתק. אפשר להדביק אותו בוואטסאפ או במייל.', { hide: 4000 }); } catch { prompt('אפשר להעתיק את הקישור:', APP_URL); }
}
$('btnShareApp').onclick = shareApp;

// ---------- וורד וטקסט ----------
async function openDocx(file) {
  S.kind = 'doc';
  status('פותח את המסמך…');
  const ab = await file.arrayBuffer();
  const res = await window.mammoth.convertToHtml({ arrayBuffer: ab }, { includeDefaultStyleMap: true });
  showDocHtml(res.value);
  status('');
}
async function openTxt(file) {
  S.kind = 'doc';
  const txt = await file.text();
  showDocHtml(txt.split(/\r?\n/).map(l => `<p>${escapeHtml(l) || '&nbsp;'}</p>`).join(''));
}
function showDocHtml(html) {
  $('pages').innerHTML = `<div id="doc" dir="rtl">${html}</div>`;
  const doc = $('doc');
  doc.querySelectorAll('p,h1,h2,h3,h4,h5,h6,li,td,th').forEach(e => e.setAttribute('dir', 'auto'));
  $('pageCount').textContent = ''; $('pageNum').value = '';
  buildDocIndex();
  // כותרות
  const hs = [...doc.querySelectorAll('h1,h2,h3,h4,h5,h6')];
  const box = $('outline');
  if (!hs.length) box.innerHTML = '<div class="empty">אין במסמך כותרות מעוצבות.</div>';
  else {
    box.innerHTML = '';
    hs.forEach(h => {
      const d = document.createElement('div'); d.className = 'oi'; d.dir = 'auto';
      d.style.paddingInlineStart = (12 + (+h.tagName[1] - 1) * 16) + 'px';
      d.textContent = h.textContent.trim() || '—';
      d.onclick = () => h.scrollIntoView({ block: 'start' });
      box.appendChild(d);
    });
  }
  S.docScale = 1;
  applyDocZoom(S.zoomMode === 'page' ? 'width' : S.zoomMode);
  if (S.query) runSearch(false);
}
function buildDocIndex() {
  const doc = $('doc');
  const walker = document.createTreeWalker(doc, NodeFilter.SHOW_TEXT);
  const pieces = []; S.docNodes = [];
  let n, lastBlock = null;
  while ((n = walker.nextNode())) {
    const block = n.parentElement.closest('p,h1,h2,h3,h4,h5,h6,li,td,th,div');
    // כל קטע מסומן לפי תו, כדי שאפשר יהיה לסמן בדיוק
    const k = S.docNodes.length; S.docNodes.push(n);
    pieces.push({ str: n.nodeValue, ref: k, sep: block !== lastBlock });
    lastBlock = block;
  }
  // אינדקס עם מיקום בתוך כל צומת
  const norm = [], disp = [], refs = [], offs = [];
  let lastSpace = true;
  pieces.forEach(p => {
    if (p.sep && !lastSpace) { norm.push(' '); disp.push(' '); refs.push(p.ref); offs.push(0); lastSpace = true; }
    let off = 0;
    for (const ch of p.str) {
      const nc = HS.normChar(ch);
      const here = off; off += ch.length;
      if (nc === '') continue;
      if (nc === ' ') { if (lastSpace) continue; norm.push(' '); disp.push(' '); refs.push(p.ref); offs.push(here); lastSpace = true; continue; }
      norm.push(nc); disp.push(ch); refs.push(p.ref); offs.push(here); lastSpace = false;
    }
  });
  S.docIndex = { norm: norm.join(''), disp, refs, offs };
  // כותרת הקרובה לכל תוצאה
  S.docHeads = [...doc.querySelectorAll('h1,h2,h3,h4,h5,h6')];
}
function docSectionFor(pos) {
  if (!S.docHeads || !S.docHeads.length) return '';
  const node = S.docNodes[S.docIndex.refs[pos]]; if (!node) return '';
  let best = '';
  for (const h of S.docHeads) { if (h.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING) best = h.textContent.trim(); else break; }
  return best;
}
function markDoc() {
  // מסירים סימונים ובונים מחדש
  const doc = $('doc'); if (!doc) return;
  doc.querySelectorAll('mark').forEach(m => m.replaceWith(...m.childNodes));
  doc.normalize();
  buildDocIndex();
  const opts = { wholeWord: $('optWhole').checked, prefixes: $('optPrefix').checked && !$('optWhole').checked, skip: $('optSkip').checked ? +$('optSkipN').value : 0 };
  const ms = S.query ? HS.findAll(S.docIndex, S.query, opts) : [];
  S.results = ms.map(m => ({ page: 0, src: 'doc', m }));
  // מסמנים מהסוף להתחלה כדי לא לקלקל מיקומים
  const I = S.docIndex;
  const segs = [];
  ms.forEach((m, k) => {
    let i = m.start;
    while (i < m.end) {
      const ref = I.refs[i]; let j = i;
      while (j < m.end && I.refs[j] === ref) j++;
      const node = S.docNodes[ref];
      const a = I.offs[i], b = I.offs[j - 1] + 1;
      segs.push({ node, a, b: Math.min(node.nodeValue.length, b + (node.nodeValue.codePointAt(b - 1) > 0xffff ? 1 : 0)), k });
      i = j;
    }
  });
  const byNode = new Map();
  segs.forEach(s => { if (!byNode.has(s.node)) byNode.set(s.node, []); byNode.get(s.node).push(s); });
  for (const [node, list] of byNode) {
    list.sort((x, y) => y.a - x.a);
    for (const s of list) {
      try {
        const r = document.createRange(); r.setStart(node, s.a); r.setEnd(node, s.b);
        const mk = document.createElement('mark'); mk.dataset.k = s.k; r.surroundContents(mk);
      } catch {}
    }
  }
  renderResults();
}
function markDocCurrent() {
  document.querySelectorAll('#doc mark.cur').forEach(m => m.classList.remove('cur'));
  const ms = document.querySelectorAll(`#doc mark[data-k="${S.cur}"]`);
  ms.forEach(m => m.classList.add('cur'));
  if (ms[0]) ms[0].scrollIntoView({ block: 'center' });
}
function applyDocZoom(mode) {
  const doc = $('doc'); if (!doc) return;
  S.zoomMode = mode;
  let s = 1;
  if (mode === 'width' || mode === 'page') { const avail = $('main').clientWidth - 40; s = Math.max(0.5, Math.min(2.5, avail / 900)); if (s > 1) s = Math.min(s, 1.4); }
  else s = +mode;
  S.docScale = s; S.scale = s;
  doc.style.zoom = s;
  setZoomSel();
}

// ---------- זיהוי טקסט בסריקות (OCR) ----------
let ocrScheduler = null, ocrLangsKey = '';
async function getModelInfo() {
  if (S.modelVer) return S.modelVer;
  try { S.modelVer = await (await fetch('models/version.json', { cache: 'no-cache' })).json(); }
  catch { S.modelVer = { version: 3, path: 'models/v3', langs: ['heb', 'eng', 'rashi'] }; }
  return S.modelVer;
}
async function getScheduler() {
  const info = await getModelInfo();
  const mode = info.langs.includes('rashi') ? $('optRashi').value : '';
  const langs = mode === 'rashi' ? 'rashi' : mode === 'mix' ? 'rashi+heb+eng' : 'heb+eng';
  const key = langs + '|' + info.version;
  if (ocrScheduler && ocrLangsKey === key) return ocrScheduler;
  if (ocrScheduler) { await ocrScheduler.terminate(); ocrScheduler = null; }
  status('טוען את מנוע הזיהוי…', { ocr: true });
  const sch = Tesseract.createScheduler();
  const nWorkers = Math.max(1, Math.min(3, (navigator.hardwareConcurrency || 2) - 1));
  for (let i = 0; i < nWorkers; i++) {
    const w = await Tesseract.createWorker(langs, 1, {
      workerPath: new URL('vendor/tesseract/worker.min.js', location.href).href,
      corePath: new URL('vendor/tesseract/core/', location.href).href,
      langPath: new URL(info.path, location.href).href,
      cacheMethod: 'none', gzip: true,
    });
    await w.setParameters({ tessedit_pageseg_mode: '3', preserve_interword_spaces: '1' });
    sch.addWorker(w);
  }
  ocrScheduler = sch; ocrLangsKey = key;
  return sch;
}
// מציירים את העמוד ברזולוציה גבוהה, עם הגדלה לאותיות קטנות, וממירים לשחור-לבן
async function pageImage(i) {
  const page = await S.pdf.getPage(i + 1);
  const v1 = page.getViewport({ scale: 1 });
  const small = $('optSmall').checked;
  let scale = (small ? 400 : 300) / 72;
  const maxPx = small ? 5200 : 4000;
  scale = Math.min(scale, maxPx / Math.max(v1.width, v1.height));
  const vp = page.getViewport({ scale });
  const c = document.createElement('canvas'); c.width = Math.floor(vp.width); c.height = Math.floor(vp.height);
  const g = c.getContext('2d', { willReadFrequently: true });
  g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
  await page.render({ canvasContext: g, viewport: vp }).promise;
  binarize(g, c.width, c.height, small);
  page.cleanup();
  return { canvas: c, scale };
}
function binarize(g, W, H, smooth) {
  const d = g.getImageData(0, 0, W, H), a = d.data, n = W * H;
  let gray = new Uint8ClampedArray(n);
  for (let i = 0; i < n; i++) gray[i] = (a[i * 4] * 299 + a[i * 4 + 1] * 587 + a[i * 4 + 2] * 114) / 1000;
  if (smooth) { // טשטוש קל מחבר אותיות שבורות
    const b = new Uint8ClampedArray(n);
    for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) {
      const k = y * W + x;
      b[k] = (gray[k] * 4 + gray[k - 1] + gray[k + 1] + gray[k - W] + gray[k + W]) >> 3;
    }
    gray = b;
  }
  const hist = new Array(256).fill(0); for (let i = 0; i < n; i++) hist[gray[i]]++;
  let sum = 0; for (let t = 0; t < 256; t++) sum += t * hist[t];
  let sB = 0, wB = 0, best = 0, th = 128;
  for (let t = 0; t < 256; t++) { wB += hist[t]; if (!wB) continue; const wF = n - wB; if (!wF) break; sB += t * hist[t]; const mB = sB / wB, mF = (sum - sB) / wF; const v = wB * wF * (mB - mF) ** 2; if (v > best) { best = v; th = t; } }
  for (let i = 0; i < n; i++) { const v = gray[i] > th ? 255 : 0; a[i * 4] = a[i * 4 + 1] = a[i * 4 + 2] = v; a[i * 4 + 3] = 255; }
  g.putImageData(d, 0, 0);
}
async function ocrPages(list) {
  if (S.ocrRunning) { stopOcr(); return; }
  if (!list.length) { status('אין עמודים לזיהוי. כל העמודים הסרוקים כבר זוהו.', { hide: 4000 }); return; }
  S.ocrCancel = false; S.ocrRunning = true;
  const run = S.ocrRun = (S.ocrRun || 0) + 1;
  const pdf = S.pdf;
  let sch;
  try { sch = await getScheduler(); } catch (e) { console.error(e); S.ocrRunning = false; setOcrBtn(false); status('לא הצלחתי לטעון את מנוע הזיהוי.', { hide: 6000 }); return; }
  const info = await getModelInfo();
  let done = 0;
  S.ocrDone = () => done;
  const cancel = () => stopOcr();
  setOcrBtn(true);
  status(`מזהה טקסט: 0 מתוך ${list.length} עמודים`, { progress: 0, cancel, ocr: true });
  const stale = () => S.ocrCancel || S.pdf !== pdf || S.ocrRun !== run;
  const one = async (i) => {
    if (stale()) return;
    const { canvas, scale } = await pageImage(i);
    if (stale()) return;
    const r = await sch.addJob('recognize', canvas, {}, { blocks: true, text: false });
    const words = [];
    for (const b of r.data.blocks || []) for (const par of b.paragraphs || []) for (const ln of par.lines || []) {
      for (const w of ln.words || []) words.push({ t: w.text, x0: w.bbox.x0 / scale, y0: w.bbox.y0 / scale, x1: w.bbox.x1 / scale, y1: w.bbox.y1 / scale, c: Math.round(w.confidence), eol: false });
      if (words.length) words[words.length - 1].eol = true;
    }
    if (stale()) return;
    setOcr(i, words);
    dbPut(ocrKey(i, info.version), words);
    done++;
    if (!S.ocrCancel) status(`מזהה טקסט: ${done} מתוך ${list.length} עמודים`, { progress: done / list.length, cancel, ocr: true });
    if (S.query) runSearch(true);
  };
  // תור עבודה מקבילי
  let next = 0;
  const workers = Array.from({ length: Math.min(3, list.length) }, async () => { while (next < list.length && !stale()) await one(list[next++]); });
  try { await Promise.all(workers); } catch (e) {}
  if (S.ocrRun !== run || !S.ocrRunning) return; // כבר נעצר
  S.ocrRunning = false; setOcrBtn(false);
  status(S.ocrCancel ? `הזיהוי נעצר אחרי ${done} עמודים. מה שזוהה נשמר.` : `הזיהוי הסתיים: ${done} עמודים. אפשר לחפש בהם.`, { hide: 6000 });
  if (S.query) runSearch(true);
}
// עצירה אמיתית: מפסיקים את מנוע הזיהוי ולא ממשיכים לעמודים הבאים
function setOcrBtn(on) { const b = $('btnOcr'); if (!b.dataset.label) b.dataset.label = b.textContent; b.textContent = on ? '⏹ עצירת הזיהוי' : b.dataset.label; }
function stopOcr() {
  S.ocrCancel = true;
  if (ocrScheduler) { const sc = ocrScheduler; ocrScheduler = null; ocrLangsKey = null; try { sc.terminate().catch(() => {}); } catch {} }
  // מסיימים מיד, גם אם עבודה שכבר נשלחה למנוע לא תחזור
  const n = S.ocrDone ? S.ocrDone() : 0;
  S.ocrRunning = false; setOcrBtn(false);
  status(`הזיהוי נעצר אחרי ${n} עמודים. מה שזוהה נשמר.`, { hide: 6000, ocr: true });
  if (S.query) runSearch(true);
}
function askRange() {
  const n = S.numPages || 1, cp = currentPage();
  const a = prompt(`מאיזה עמוד לזהות? (1 עד ${n})`, cp); if (a === null) return null;
  const b = prompt('עד איזה עמוד?', Math.min(n, +a + 9)); if (b === null) return null;
  let x = Math.max(1, Math.min(n, parseInt(a) || 1)), y = Math.max(1, Math.min(n, parseInt(b) || x));
  if (y < x) [x, y] = [y, x];
  return Array.from({ length: y - x + 1 }, (_, k) => x - 1 + k);
}

// ---------- ליטוש הטקסט המזוהה ----------
let heDict = null;
async function loadDict() {
  if (heDict) return heDict;
  const r = await fetch('models/hewords.txt.gz');
  const txt = await new Response(r.body.pipeThrough(new DecompressionStream('gzip'))).text();
  return (heDict = new Set(txt.split('\n')));
}
const CONF = { 'ה': 'חת', 'ח': 'הת', 'ת': 'הח', 'ג': 'נ', 'נ': 'גכ', 'ו': 'זין', 'ז': 'ו', 'י': 'ו', 'ר': 'ד', 'ד': 'רך', 'כ': 'בנ', 'ב': 'כ', 'ס': 'םט', 'ם': 'ס', 'ט': 'מס', 'מ': 'ט', 'ע': 'צ', 'צ': 'ע', 'ן': 'ו', 'ך': 'ד' };
const PRE = 'והבכלמש';
function inDict(d, w) { if (d.has(w)) return true; for (let k = 1; k <= 2 && k < w.length - 1; k++) { if (!PRE.includes(w[k - 1])) break; if (d.has(w.slice(k))) return true; } return false; }
function polishWord(d, t) {
  const m = t.match(/^([^\u05d0-\u05ea]*)([\u05d0-\u05ea]+)([^\u05d0-\u05ea]*)$/); if (!m) return null;
  const w = m[2]; if (w.length < 3 || inDict(d, w)) return null;
  // קודם מילה שנמצאת במילון כמו שהיא, ורק אם אין, מילה עם אותיות שימוש
  const exact = [], pref = new Set();
  for (let i = 0; i < w.length; i++) for (const c of (CONF[w[i]] || '')) { const v = w.slice(0, i) + c + w.slice(i + 1); if (d.has(v)) exact.push(v); else if (inDict(d, v)) pref.add(v); }
  const best = exact.length ? exact[0] : pref.size === 1 ? [...pref][0] : null;
  return best ? m[1] + best + m[3] : null;
}
async function polishPages() {
  if (S.kind !== 'pdf') return;
  const pages = S.pages.map((p, i) => p.ocr ? i : -1).filter(i => i >= 0);
  if (!pages.length) { status('אין עדיין טקסט מזוהה לליטוש. קודם מריצים זיהוי טקסט.', { hide: 5000 }); return; }
  status('טוען מילון…');
  let d; try { d = await loadDict(); } catch { status('לא הצלחתי לטעון את המילון.', { hide: 4000 }); return; }
  const info = await getModelInfo(); let fixed = 0;
  for (const i of pages) {
    const ws = S.pages[i].ocr.words; let ch = false;
    for (const w of ws) { if (w.c >= 85) continue; const v = polishWord(d, w.t); if (v) { w.t = v; w.c = 86; fixed++; ch = true; } }
    if (ch) { setOcr(i, ws); dbPut(ocrKey(i, info.version), ws); }
  }
  if (S.query) runSearch(true);
  status(`הליטוש הסתיים: תוקנו ${fixed} מילים ב-${pages.length} עמודים.`, { hide: 6000 });
}

// ---------- שמירת עותק PDF עם שכבת טקסט ----------
async function saveTextCopy() {
  if (S.kind !== 'pdf' || !S.file) return;
  const withOcr = S.pages.filter(p => p.ocr && p.ocr.words.length).length;
  if (!withOcr) { status('אין טקסט מזוהה לשמור. קודם מריצים זיהוי טקסט, ואפשר גם ליטוש.', { hide: 6000 }); return; }
  status('מכין עותק עם טקסט…');
  try {
    const { PDFDocument, TextRenderingMode } = window.PDFLib;
    const doc = await PDFDocument.load(await S.file.arrayBuffer(), { ignoreEncryption: true });
    doc.registerFontkit(window.fontkit);
    const font = await doc.embedFont(await (await fetch('vendor/pdflib/heb.ttf')).arrayBuffer());
    const pgs = doc.getPages();
    S.pages.forEach((p, i) => {
      if (!p.ocr || !pgs[i]) return;
      const pg = pgs[i], mb = pg.getCropBox ? pg.getCropBox() : { x: 0, y: 0, height: pg.getHeight() };
      const sx = 1, sy = 1, H = mb.y + mb.height, X0 = mb.x;
      for (const w of p.ocr.words) {
        const t = w.t.trim(); if (!t) continue;
        const h = (w.y1 - w.y0) * sy, size = Math.max(2, h * 0.85);
        let tw; try { tw = font.widthOfTextAtSize(t, size); } catch { continue; }
        const wantW = (w.x1 - w.x0) * sx;
        try { pg.drawText(t, { x: X0 + w.x0 * sx, y: H - w.y1 * sy + h * 0.15, size, font, renderMode: TextRenderingMode.Invisible, horizontalScaling: tw > 0 ? Math.min(400, Math.max(20, wantW / tw * 100)) : 100 }); } catch {}
      }
    });
    const bytes = await doc.save();
    const name = S.file.name.replace(/\.pdf$/i, '') + ' - עם טקסט.pdf';
    const blob = new Blob([bytes], { type: 'application/pdf' });
    if (window.showSaveFilePicker && !CLASSIC_PICK) {
      try { const h = await window.showSaveFilePicker({ suggestedName: name, types: [{ description: 'PDF', accept: { 'application/pdf': ['.pdf'] } }] }); const wr = await h.createWritable(); await wr.write(blob); await wr.close(); status('העותק נשמר. הקובץ המקורי לא השתנה.', { hide: 5000 }); return; }
      catch (e) { if (e && e.name === 'AbortError') { status(''); return; } }
    }
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 10000);
    status('העותק ירד לתיקיית ההורדות. הקובץ המקורי לא השתנה.', { hide: 5000 });
  } catch (e) { console.error(e); status('לא הצלחתי ליצור את העותק. ייתכן שהקובץ מוגן.', { hide: 6000 }); }
}

function setOcr(i, words) {
  const pieces = words.map((w, k) => ({ str: w.t, ref: k, sep: true }));
  S.pages[i].ocr = { words, index: HS.buildIndex(pieces) };
  addOcrLayer(i);
}
function ocrKey(i, ver) { return `${S.fileKey}|p${i}|m${ver}|${$('optRashi').value}${$('optSmall').checked ? 's' : ''}`; }
async function loadCachedOcr() {
  const info = await getModelInfo();
  for (let i = 0; i < S.pages.length; i++) {
    if (!S.pages[i].scanned) continue;
    const w = await dbGet(ocrKey(i, info.version));
    if (w) setOcr(i, w);
  }
}

// ---------- IndexedDB לשמירת זיהוי ----------
let dbp = null;
function db() {
  if (!dbp) dbp = new Promise((res, rej) => { const r = indexedDB.open('kore-sfarim', 2); r.onupgradeneeded = () => { const d = r.result; if (!d.objectStoreNames.contains('ocr')) d.createObjectStore('ocr'); if (!d.objectStoreNames.contains('recent')) d.createObjectStore('recent'); }; r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  return dbp;
}
async function dbGet(k) { try { const d = await db(); return await new Promise(res => { const r = d.transaction('ocr').objectStore('ocr').get(k); r.onsuccess = () => res(r.result); r.onerror = () => res(null); }); } catch { return null; } }
async function dbPut(k, v) { try { const d = await db(); d.transaction('ocr', 'readwrite').objectStore('ocr').put(v, k); } catch {} }

// ---------- הדפסה ----------
function doPrint() {
  if (!S.kind) return;
  if (S.kind === 'doc') { window.print(); return; }
  const url = URL.createObjectURL(new Blob([S.pdfBytes], { type: 'application/pdf' }));
  const ifr = document.createElement('iframe');
  ifr.style.cssText = 'position:fixed;width:1px;height:1px;left:-10px;bottom:0;border:0';
  ifr.src = url;
  ifr.onload = () => { try { ifr.contentWindow.focus(); ifr.contentWindow.print(); } catch { window.open(url, '_blank'); } };
  document.body.appendChild(ifr);
  setTimeout(() => { ifr.remove(); }, 10 * 60 * 1000);
}

// ---------- קבצים אחרונים ----------
async function recentList() { try { const d = await db(); return await new Promise(res => { const r = d.transaction('recent').objectStore('recent').get('list'); r.onsuccess = () => res(r.result || []); r.onerror = () => res([]); }); } catch { return []; } }
async function recentSave(list) { try { const d = await db(); d.transaction('recent', 'readwrite').objectStore('recent').put(list, 'list'); } catch {} }
async function addRecent(handle) {
  if (!handle) return;
  let list = await recentList();
  const keep = [];
  for (const it of list) { try { if (!(await it.handle.isSameEntry(handle))) keep.push(it); } catch { keep.push(it); } }
  keep.unshift({ name: handle.name, handle, at: Date.now() });
  await recentSave(keep.slice(0, 10));
}
const PICK_TYPES = [{ description: 'PDF, וורד וטקסט', accept: { 'application/pdf': ['.pdf'], 'application/vnd.openxmlformats-officedocument.wordprocessingml.document': ['.docx'], 'text/plain': ['.txt'] } }];
const CLASSIC_PICK = new URLSearchParams(location.search).has('classic');
async function pickAndOpen() {
  if (window.showOpenFilePicker && !CLASSIC_PICK) {
    try { const [h] = await window.showOpenFilePicker({ types: PICK_TYPES, multiple: false }); await addRecent(h); openFile(await h.getFile()); }
    catch (e) { if (e && e.name !== 'AbortError') $('fileInput').click(); }
  } else $('fileInput').click();
}
async function openRecent(i) {
  const list = await recentList(); const it = list[i]; if (!it) return;
  try {
    let perm = await it.handle.queryPermission({ mode: 'read' });
    if (perm !== 'granted') perm = await it.handle.requestPermission({ mode: 'read' });
    if (perm !== 'granted') return;
    await addRecent(it.handle);
    openFile(await it.handle.getFile());
  } catch (e) { status('לא הצלחתי לפתוח את הקובץ. ייתכן שהוא הועבר או נמחק.', { hide: 6000 }); }
}
async function showOpenMenu() {
  const m = $('openMenu'), r = $('btnOpen').getBoundingClientRect();
  m.style.right = Math.max(4, window.innerWidth - r.right) + 'px';
  const list = window.showOpenFilePicker ? await recentList() : [];
  m.innerHTML = '<button data-oi="pick">📂 פתיחת קובץ…</button>' +
    (list.length ? '<div class="msep"></div><div class="mh">קבצים אחרונים</div>' + list.map((it, i) => `<button data-oi="${i}" dir="auto">${escapeHtml(it.name)}</button>`).join('') : '');
  m.style.display = 'block';
}

// ---------- רוחב החלונית הצדדית ----------
function setSideWidth(w) {
  w = Math.max(180, Math.min(Math.round(window.innerWidth * 0.6), Math.round(w)));
  $('side').style.width = w + 'px';
  $('main').style.right = document.body.classList.contains('noside') ? '0' : w + 'px';
  try { localStorage.setItem('sideWidth', w); } catch {}
}
(() => {
  const saved = +(localStorage.getItem('sideWidth') || 0);
  if (saved) setSideWidth(saved);
  const grip = $('sideGrip'); let dragging = false;
  const move = x => setSideWidth(window.innerWidth - x);
  grip.addEventListener('pointerdown', e => { dragging = true; grip.setPointerCapture(e.pointerId); document.body.classList.add('resizing'); e.preventDefault(); });
  grip.addEventListener('pointermove', e => { if (dragging) move(e.clientX); });
  const end = () => { if (!dragging) return; dragging = false; document.body.classList.remove('resizing'); applyZoom(S.zoomMode); };
  grip.addEventListener('pointerup', end); grip.addEventListener('pointercancel', end);
})();

// ---------- שיתוף ----------
async function doShare() {
  const f = S.file; if (!f) return;
  const type = f.type || (/\.pdf$/i.test(f.name) ? 'application/pdf' : /\.docx$/i.test(f.name) ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' : 'text/plain');
  const file = new File([f], f.name, { type });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file], title: f.name }); return; }
    catch (e) { if (e && e.name === 'AbortError') return; }
  }
  // אין שיתוף קבצים בדפדפן הזה: שומרים עותק, ומצרפים אותו ידנית
  const url = URL.createObjectURL(file);
  const a = document.createElement('a'); a.href = url; a.download = f.name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
  status('הדפדפן הזה לא יודע לשתף קבצים ישירות. שמרתי עותק של הקובץ בהורדות, ואפשר לצרף אותו להודעה או למייל.', { hide: 9000 });
}

// ---------- עזרים ----------
function escapeHtml(s) { return String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

// ---------- חיבור הממשק ----------
$('btnOpen2').onclick = () => pickAndOpen();
$('btnOpen').onclick = e => { e.stopPropagation(); if ($('openMenu').style.display === 'block') $('openMenu').style.display = 'none'; else showOpenMenu(); };
$('openMenu').onclick = e => { const b = e.target.closest('[data-oi]'); if (!b) return; $('openMenu').style.display = 'none'; if (b.dataset.oi === 'pick') pickAndOpen(); else openRecent(+b.dataset.oi); };
document.addEventListener('click', e => { if (!e.target.closest('#openMenu') && e.target.id !== 'btnOpen') $('openMenu').style.display = 'none'; });
$('fileInput').onchange = e => { openFile(e.target.files[0]); e.target.value = ''; };
$('btnPrint').onclick = doPrint;
$('btnShare').onclick = e => {
  e.stopPropagation();
  const m = $('shareMenu'), r = $('btnShare').getBoundingClientRect();
  m.style.right = Math.max(4, window.innerWidth - r.right) + 'px';
  m.style.display = m.style.display === 'block' ? 'none' : 'block';
};
$('shareMenu').onclick = e => {
  const b = e.target.closest('[data-sact]'); if (!b) return;
  $('shareMenu').style.display = 'none';
  if (b.dataset.sact === 'send') doShare(); else doPrint();
};
document.addEventListener('click', e => { if (!e.target.closest('#shareMenu') && e.target.id !== 'btnShare') $('shareMenu').style.display = 'none'; });
$('btnSide').onclick = () => { document.body.classList.toggle('noside'); $('main').style.right = document.body.classList.contains('noside') ? '0' : ($('side').offsetWidth || 340) + 'px'; setTimeout(() => applyZoom(S.zoomMode), 50); };
$('btnPrev').onclick = () => goPage(currentPage() - 1);
$('btnNext').onclick = () => goPage(currentPage() + 1);
$('pageNum').onchange = e => goPage(+e.target.value);
$('zoomSel').onchange = e => { if (e.target.value !== 'custom') applyZoom(e.target.value); };
$('btnZoomIn').onclick = () => zoomStep(1);
$('btnZoomOut').onclick = () => zoomStep(-1);
$('main').addEventListener('scroll', () => renderVisible(), { passive: true });
$('main').addEventListener('wheel', e => { if (e.ctrlKey) { e.preventDefault(); zoomStep(e.deltaY < 0 ? 1 : -1); } }, { passive: false });
let lastDpr = window.devicePixelRatio || 1;
window.addEventListener('resize', () => {
  const d = window.devicePixelRatio || 1;
  if (S.zoomMode === 'width' || S.zoomMode === 'page') applyZoom(S.zoomMode);
  else if (d !== lastDpr && S.kind === 'pdf') { S.pages.forEach(p => { p.rendered = 0; }); renderVisible(); }
  lastDpr = d;
});
// צביטה במסך מגע: מגדילים דרך התוכנה (חד) ולא דרך הדפדפן (מטושטש)
(() => {
  const main = $('main'); let d0 = 0, s0 = 1;
  const dist = t => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
  main.addEventListener('touchstart', e => { if (e.touches.length === 2) { d0 = dist(e.touches); s0 = S.kind === 'doc' ? (S.docScale || 1) : S.scale; } }, { passive: true });
  main.addEventListener('touchmove', e => {
    if (e.touches.length !== 2 || !d0) return;
    e.preventDefault();
    const f = dist(e.touches) / d0;
    if (S.kind === 'pdf') { S.pages.forEach(p => { if (p.el) { p.el.style.transformOrigin = 'top center'; } }); $('pages').style.transform = `scale(${f})`; $('pages').style.transformOrigin = 'top center'; }
    else if ($('doc')) $('doc').style.zoom = Math.max(0.5, Math.min(4, s0 * f));
  }, { passive: false });
  main.addEventListener('touchend', e => {
    if (!d0 || e.touches.length >= 2) return;
    const tr = $('pages').style.transform; const m = /scale\(([\d.]+)\)/.exec(tr || '');
    $('pages').style.transform = '';
    const f = m ? +m[1] : 1; d0 = 0;
    if (S.kind === 'pdf' && Math.abs(f - 1) > 0.02) applyZoom(String(Math.max(0.25, Math.min(5, s0 * f)).toFixed(3)));
    else if (S.kind === 'doc' && $('doc')) { S.docScale = parseFloat($('doc').style.zoom) || 1; S.zoomMode = String(S.docScale); setZoomSel(); }
  }, { passive: true });
})();
$('q').addEventListener('input', () => { if (!$('q').value.trim()) runSearch(false); });
$('q').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); if (S.query !== HS.normQuery($('q').value)) runSearch(false); else gotoResult(S.cur + (e.shiftKey ? -1 : 1)); } });
$('btnSearchClear').onclick = () => { $('q').value = ''; runSearch(false); $('q').focus(); };
$('q').addEventListener('focus', () => $('q').select());
$('optSkip').onchange = $('optSkipN').onchange = () => { if (S.query) runSearch(false); };
$('btnSearchGo').onclick = () => { if (S.query !== HS.normQuery($('q').value)) runSearch(false); else gotoResult(S.cur + 1); };
$('optWhole').onchange = $('optPrefix').onchange = () => runSearch(false);
$('btnResNext').onclick = () => gotoResult(S.cur + 1);
$('btnResPrev').onclick = () => gotoResult(S.cur - 1);
$('results').onclick = e => { const r = e.target.closest('.res'); if (r) gotoResult(+r.dataset.k); };
document.querySelectorAll('#tabs button').forEach(b => b.onclick = () => {
  document.querySelectorAll('#tabs button').forEach(x => x.classList.toggle('on', x === b));
  document.querySelectorAll('.pane').forEach(p => p.classList.toggle('on', p.id === 'pane-' + b.dataset.tab));
});
$('btnOcr').onclick = () => ocrPages(S.pages.map((p, i) => (p.scanned && !p.ocr ? i : -1)).filter(i => i >= 0));
$('btnMenu').onclick = e => { e.stopPropagation(); const m = $('menu'); m.style.display = m.style.display === 'block' ? 'none' : 'block'; };
document.addEventListener('click', e => { if (!e.target.closest('#menu')) $('menu').style.display = 'none'; });
$('menu').onclick = async e => {
  const act = e.target.dataset && e.target.dataset.act; if (!act) return;
  $('menu').style.display = 'none';
  if (act === 'ocrPage' && S.kind === 'pdf') ocrPages([currentPage() - 1]);
  if (act === 'ocrRange' && S.kind === 'pdf') { const r = askRange(); if (r) ocrPages(r); }
  if (act === 'polish') polishPages();
  if (act === 'saveCopy') saveTextCopy();
  if (act === 'ocrAll' && S.kind === 'pdf') ocrPages(S.pages.map((p, i) => (p.scanned ? i : -1)).filter(i => i >= 0));
  if (act === 'checkUpdate') checkUpdate(true);
  if (act === 'howDefault') alert('הגדרת פתיחה לפי סוג קובץ:\n\nהתוכנה נרשמת במחשב לקובצי PDF בלבד. קובצי וורד וטקסט נשארים עם התוכנה הרגילה שלהם, ואפשר לפתוח אותם כאן דרך כפתור "פתיחה".\n\nבפעם הראשונה הדפדפן שואל אם לאפשר לתוכנה לפתוח קבצים. מסמנים "זכור את הבחירה" ולוחצים "פתח", והשאלה לא תחזור.\n\nכדי לקבוע כל סוג קובץ בנפרד ב-Windows: הגדרות ← אפליקציות ← אפליקציות ברירת מחדל ← "בחר ברירות מחדל לפי סוג קובץ", ושם בוחרים לכל סיומת (‎.pdf, ‎.docx) את התוכנה שרוצים.');
  if (act === 'shareApp') shareApp();
  if (act === 'about') { const info = await getModelInfo(); alert(`קורא ספרים\nקריאה וחיפוש בעברית ובאנגלית בקובצי PDF ווורד.\nגרסת מודל הזיהוי: ${info.version}${info.note ? '\n' + info.note : ''}`); }
};
document.addEventListener('keydown', e => {
  const k = e.key.toLowerCase();
  if ((e.ctrlKey || e.metaKey) && k === 'f') { e.preventDefault(); document.body.classList.remove('noside'); document.querySelector('#tabs [data-tab=search]').click(); $('q').focus(); $('q').select(); }
  else if ((e.ctrlKey || e.metaKey) && k === 'p') { e.preventDefault(); doPrint(); }
  else if ((e.ctrlKey || e.metaKey) && k === 'o') { e.preventDefault(); pickAndOpen(); }
  else if ((e.ctrlKey || e.metaKey) && (k === '=' || k === '+')) { e.preventDefault(); zoomStep(1); }
  else if ((e.ctrlKey || e.metaKey) && k === '-') { e.preventDefault(); zoomStep(-1); }
  else if (k === 'f3') { e.preventDefault(); gotoResult(S.cur + (e.shiftKey ? -1 : 1)); }
  else if ((k === 'arrowleft' || k === 'arrowright') && S.kind === 'pdf' && !e.ctrlKey && !e.altKey && !/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName)) {
    e.preventDefault();
    goPage(currentPage() + (k === 'arrowleft' ? 1 : -1));
  }
  else if (document.activeElement === document.body && S.kind === 'pdf') {
    if (k === 'pagedown') { /* ברירת מחדל */ }
    if (k === 'home' && e.ctrlKey) goPage(1);
    if (k === 'end' && e.ctrlKey) goPage(S.numPages);
  }
});
// גרירת קובץ
['dragenter', 'dragover'].forEach(t => document.addEventListener(t, e => { e.preventDefault(); document.body.classList.add('dragover'); }));
['dragleave', 'drop'].forEach(t => document.addEventListener(t, e => { e.preventDefault(); if (t === 'drop' || e.target === document.documentElement) document.body.classList.remove('dragover'); }));
document.addEventListener('drop', e => { const f = e.dataTransfer.files[0]; if (f) openFile(f); });

// פתיחה כאפליקציית ברירת מחדל (Windows: "פתח באמצעות")
if ('launchQueue' in window) {
  window.launchQueue.setConsumer(async params => {
    if (params.files && params.files.length) { const h = params.files[0]; addRecent(h); const f = await h.getFile(); openFile(f); }
  });
}

// קובץ ששותף לתוכנה מהטלפון
(async () => {
  if (!/[?&]shared=1/.test(location.search) || !('caches' in window)) return;
  try {
    const c = await caches.open('kore-sfarim-share');
    const r = await c.match('./shared-file');
    if (r) {
      const name = decodeURIComponent(r.headers.get('X-File-Name') || 'file.pdf');
      const blob = await r.blob();
      await c.delete('./shared-file');
      openFile(new File([blob], name, { type: blob.type }));
    }
  } catch (e) { console.warn(e); }
  history.replaceState(null, '', location.pathname);
})();

// ---------- עבודה בלי אינטרנט ועדכונים ----------
let swReg = null;
async function initSW() {
  if (!('serviceWorker' in navigator)) return;
  try {
    swReg = await navigator.serviceWorker.register('sw.js');
    const showUpdate = w => { $('updateBar').style.display = 'block'; $('btnUpdateNow').onclick = () => { w.postMessage('skipWaiting'); }; };
    if (swReg.waiting) showUpdate(swReg.waiting);
    swReg.addEventListener('updatefound', () => {
      const w = swReg.installing;
      w.addEventListener('statechange', () => { if (w.state === 'installed' && navigator.serviceWorker.controller) showUpdate(w); });
    });
    let reloaded = false; const hadController = !!navigator.serviceWorker.controller;
    navigator.serviceWorker.addEventListener('controllerchange', () => { if (hadController && !reloaded) { reloaded = true; location.reload(); } });
  } catch (e) { console.warn('sw', e); }
}
async function checkUpdate(manual) {
  if (!swReg) { if (manual) alert('בדיקת עדכונים עובדת רק כשהתוכנה פתוחה מהאתר שלה.'); return; }
  try { await swReg.update(); } catch {}
  if (manual) setTimeout(() => { if ($('updateBar').style.display !== 'block') alert('יש לך את הגרסה האחרונה.'); }, 2500);
}
initSW();
setInterval(() => checkUpdate(false), 6 * 3600 * 1000);
getModelInfo().then(info => { if (info.langs && info.langs.includes('rashi')) $('optRashiRow').hidden = false; });
$('optRashi').value = localStorage.getItem('rashiMode') || '';
$('optRashi').onchange = () => { localStorage.setItem('rashiMode', $('optRashi').value); };
