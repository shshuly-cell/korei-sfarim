// ליבת החיפוש: נרמול עברית וחיפוש בעמודים. נטען גם בדפדפן וגם בבדיקה ב-node.
(function (root) {
  const FINALS = { 'ך': 'כ', 'ם': 'מ', 'ן': 'נ', 'ף': 'פ', 'ץ': 'צ' };
  // ניקוד וטעמים: נמחקים. מקף עליון הופך לרווח.
  function isMark(cp) {
    return (cp >= 0x0591 && cp <= 0x05BD) || cp === 0x05BF || cp === 0x05C1 || cp === 0x05C2 ||
      cp === 0x05C4 || cp === 0x05C5 || cp === 0x05C7 || cp === 0x200F || cp === 0x200E || cp === 0x00AD ||
      cp === 0xFEFF;
  }
  function isQuote(ch) { return ch === '׳' || ch === '״' || ch === "'" || ch === '"' || ch === '`' || ch === '’' || ch === '‘' || ch === '”' || ch === '“'; }

  // מחזיר עבור כל תו במקור: את התו המנורמל (או '' אם נמחק)
  function normChar(ch) {
    const cp = ch.codePointAt(0);
    if (isMark(cp)) return '';
    if (cp < 0x20 && ch !== '\t' && ch !== '\n' && ch !== '\r') return '';
    if (cp >= 0xE000 && cp <= 0xF8FF) return '';
    if (isQuote(ch)) return '';
    if (ch === '־' || ch === '\u00A0' || ch === '\t' || ch === '\n' || ch === '\r') return ' ';
    if (FINALS[ch]) return FINALS[ch];
    // אותיות עם ניקוד מוכן (FB1D-FB4F) -> אות בסיס
    if (cp >= 0xFB1D && cp <= 0xFB4F) {
      const base = ch.normalize('NFD')[0];
      return FINALS[base] || base;
    }
    return ch.toLowerCase();
  }

  // נרמול שאילתה
  function normQuery(q) {
    let out = '';
    for (const ch of q) out += normChar(ch);
    return out.replace(/\s+/g, ' ').trim();
  }

  // בונה מסמך חיפוש מרשימת קטעים: [{str, ref}] -> {norm, disp, refs}
  // norm ו-disp באותו אורך. refs[i] = ref של הקטע שממנו בא התו i.
  function buildIndex(pieces) {
    let norm = [], disp = [], refs = [];
    let lastSpace = true;
    for (const p of pieces) {
      if (p.sep && !lastSpace) { norm.push(' '); disp.push(' '); refs.push(p.ref); lastSpace = true; }
      for (const ch of p.str) {
        const n = normChar(ch);
        if (n === '') continue;
        if (n === ' ') {
          if (lastSpace) continue;
          norm.push(' '); disp.push(' '); refs.push(p.ref); lastSpace = true; continue;
        }
        for (const c of n) { norm.push(c); disp.push(isMark(ch.codePointAt(0)) ? '' : (ch.length === 1 && ch.codePointAt(0) >= 0xFB1D && ch.codePointAt(0) <= 0xFB4F ? ch.normalize('NFD')[0] : ch)); refs.push(p.ref); }
        lastSpace = false;
      }
    }
    return { norm: norm.join(''), disp, refs };
  }

  function isWordChar(c) { return !!c && /[\p{L}\p{N}]/u.test(c); }

  // חיפוש בתוך אינדקס אחד. מחזיר [{start,end}]
  // חיפוש עם דילוג מילים: מילות החיפוש לפי הסדר, ובין כל שתיים עד N מילים אחרות
  function tokens(index) {
    if (index.toks) return index.toks;
    const s = index.norm, toks = []; let i = 0;
    while (i < s.length) {
      while (i < s.length && !isWordChar(s[i])) i++;
      const st = i; while (i < s.length && isWordChar(s[i])) i++;
      if (i > st) toks.push({ s: st, e: i, w: s.slice(st, i) });
    }
    return (index.toks = toks);
  }
  function wordMatch(w, q, opts) {
    if (opts.wholeWord) return w === q;
    if (opts.prefixes) { for (let k = 0; k <= 3 && k < w.length; k++) { if (w.slice(k) === q || (k === 0 && w.startsWith(q))) return true; if (!'והבכלמש'.includes(w[k])) break; } return false; }
    return w.includes(q);
  }
  function findSkip(index, words, opts) {
    const toks = tokens(index), res = [], N = opts.skip;
    for (let i = 0; i < toks.length; i++) {
      if (!wordMatch(toks[i].w, words[0], opts)) continue;
      let j = i, ok = true;
      for (let k = 1; k < words.length && ok; k++) {
        ok = false;
        for (let m = j + 1; m <= j + N + 1 && m < toks.length; m++) if (wordMatch(toks[m].w, words[k], opts)) { j = m; ok = true; break; }
      }
      if (ok) res.push({ start: toks[i].s, end: toks[j].e });
    }
    return res;
  }
  function findAll(index, q, opts) {
    opts = opts || {};
    const res = [];
    if (!q) return res;
    if (opts.skip > 0 && q.includes(' ')) return findSkip(index, q.split(' ').filter(Boolean), opts);
    const variants = [q];
    // בקבצים מסוימים העברית שמורה הפוך. מחפשים גם את המילה הפוכה.
    if (opts.reversed !== false && /[\u05d0-\u05ea]/.test(q) && q.replace(/ /g, '').length >= 4) {
      const rev = q.split(' ').map(w => [...w].reverse().join('')).reverse().join(' ');
      if (rev !== q) variants.push(rev);
    }
    const s = index.norm;
    for (const v of variants) {
      let from = 0;
      while (true) {
        const i = s.indexOf(v, from);
        if (i < 0) break;
        const end = i + v.length;
        let ok = true;
        if (opts.wholeWord) ok = !isWordChar(s[i - 1]) && !isWordChar(s[end]);
        else if (opts.prefixes) {
          // מאפשר אותיות שימוש לפני המילה (ו,ה,ב,כ,ל,מ,ש) אבל לא אמצע מילה אחרת
          let k = i - 1, n = 0;
          while (k >= 0 && 'והבכלמש'.includes(s[k]) && n < 3) { k--; n++; }
          ok = !isWordChar(s[k]) || !isWordChar(s[i - 1]);
        }
        if (ok) res.push({ start: i, end });
        from = i + 1;
      }
    }
    // חיפוש שמתעלם מרווחים: בקבצים שבהם הרווחים בין המילים לא שמורים נכון
    if (opts.loose !== false && !opts.wholeWord) {
      if (!index.nsp) {
        const map = []; let t = '';
        for (let i = 0; i < s.length; i++) if (s[i] !== ' ') { t += s[i]; map.push(i); }
        index.nsp = t; index.nspMap = map;
      }
      const seen = new Set(res.map(r => r.start));
      for (const v of variants) {
        const vq = v.replace(/ /g, ''); if (vq.length < 4) continue;
        let from = 0;
        while (true) {
          const i = index.nsp.indexOf(vq, from); if (i < 0) break;
          const st = index.nspMap[i], en = index.nspMap[i + vq.length - 1] + 1;
          if (!seen.has(st)) { res.push({ start: st, end: en, loose: true }); seen.add(st); }
          from = i + 1;
        }
      }
    }
    res.sort((a, b) => a.start - b.start);
    return res;
  }

  // קטע להצגה סביב התוצאה
  function snippet(index, m, span) {
    span = span || 35;
    const a = Math.max(0, m.start - span), b = Math.min(index.disp.length, m.end + span);
    const pre = index.disp.slice(a, m.start).join(''), hit = index.disp.slice(m.start, m.end).join(''), post = index.disp.slice(m.end, b).join('');
    return { pre: (a > 0 ? '…' : '') + pre, hit, post: post + (b < index.disp.length ? '…' : '') };
  }

  // מחבר את קטעי הטקסט של pdf.js לשורות, מסדר כל שורה לפי המיקום על הדף
  // (מימין לשמאל בשורה עברית) ומוסיף רווח רק במקום שיש בו רווח אמיתי.
  function piecesFromPdfItems(items) {
    const segs = []; let seg = null, prev = null;
    items.forEach((it, idx) => {
      if (it.str === undefined) return;
      const h = Math.hypot(it.transform[2], it.transform[3]) || 10;
      const newLine = !seg || (prev && prev.hasEOL) || (prev && Math.abs(prev.transform[5] - it.transform[5]) > h * 0.5);
      if (newLine) { seg = []; segs.push(seg); }
      seg.push({ it, idx, h });
      prev = it;
    });
    const out = [];
    for (const sg of segs) {
      let heb = 0, lat = 0;
      for (const e of sg) { heb += (e.it.str.match(/[\u05d0-\u05ea]/g) || []).length; lat += (e.it.str.match(/[A-Za-z]/g) || []).length; }
      const rtl = heb > 0 && heb >= lat;
      let list = sg;
      if (rtl) {
        list = sg.filter(e => e.it.str.trim() !== '');
        const est = e => e.it.width || e.h * 0.55 * Math.max(1, (e.it.str.match(/[\p{L}\p{N}]/gu) || []).length);
        list.forEach(e => { e.w = est(e); e.x = e.it.transform[4]; e.cx = e.x + e.w / 2; });
        list = list.map((e, k) => [e, k]).sort((a, b) => (b[0].cx - a[0].cx) || (a[1] - b[1])).map(a => a[0]);
        list.forEach((e, k) => {
          let sep = k === 0;
          if (k > 0) { const p = list[k - 1]; const gap = p.x - (e.x + e.w); sep = gap > e.h * 0.22 || /\s$/.test(p.it.str) || /^\s/.test(e.it.str); }
          out.push({ str: e.it.str, ref: e.idx, sep });
        });
      } else {
        sg.forEach((e, k) => {
          let sep = k === 0;
          if (k > 0) {
            const p = sg[k - 1].it, it = e.it;
            if (/\s$/.test(p.str) || /^\s/.test(it.str)) sep = false;
            else { const gap = Math.min(Math.abs(it.transform[4] - (p.transform[4] + (p.width || 0))), Math.abs(p.transform[4] - (it.transform[4] + (it.width || 0)))); sep = gap > e.h * 0.18; }
          }
          out.push({ str: e.it.str, ref: e.idx, sep });
        });
      }
    }
    return out;
  }

  root.HebSearch = { normQuery, buildIndex, findAll, snippet, piecesFromPdfItems, normChar };
})(typeof window !== 'undefined' ? window : globalThis);
