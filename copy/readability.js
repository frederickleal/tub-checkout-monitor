// Text that blends into what's behind it (e.g. a dark headline on a dark hero, Dec 17 2026 on /ucl).
// The copy checks read the words, which are still there, so this check looks at the page itself:
//   1. read each visible piece of text: where it sits and its color (collectInBrowser),
//   2. hide all text, then scroll down the page one screen at a time and take a screenshot of each
//      screen, so only the backgrounds are left (one screen at a time, not one tall screenshot,
//      because a tall window can change the layout and move sticky boxes),
//   3. per piece of text, take the main color of the screenshot inside its box (what's behind it)
//      and compare it with the text color (contrast ratio, as in WCAG). Text covered by
//      something else at that moment (a sticky header, a pop-up) is skipped.
// Ratio 1 means the same color; WCAG asks 4.5 for body text. Below BLEND the text is close to
// invisible, which is the case this check is for (hard-to-read but visible text isn't flagged).
"use strict";
const zlib = require("zlib");

const BLEND = 1.6;

// Runs in the page. Every element with its own text that a visitor could see.
function collectInBrowser() {
  const SKIP = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "SELECT", "OPTION", "DATALIST", "SVG", "IFRAME", "TITLE", "HEAD"]);
  const out = [];
  const sx = window.scrollX, sy = window.scrollY;
  const opacityOf = (el) => { let o = 1; for (let e = el; e && e.nodeType === 1; e = e.parentElement) o *= Number(getComputedStyle(e).opacity || 1); return o; };
  const clipped = (el, r) => {
    for (let e = el.parentElement; e && e !== document.body; e = e.parentElement) {
      const cs = getComputedStyle(e);
      if (cs.overflow === "visible" && cs.overflowX === "visible" && cs.overflowY === "visible") continue;
      const b = e.getBoundingClientRect();
      if (r.right <= b.left + 1 || r.left >= b.right - 1 || r.bottom <= b.top + 1 || r.top >= b.bottom - 1) return true;
    }
    return false;
  };
  let idx = 0;
  for (const el of document.body.querySelectorAll("*")) {
    if (SKIP.has(el.tagName.toUpperCase()) || el.closest("svg")) continue;
    if (el.closest('[style*="clip"], [aria-hidden="true"]')) continue;
    const own = [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.nodeValue).join(" ").replace(/\s+/g, " ").trim();
    if (own.length < 2 || !/[A-Za-z0-9$]/.test(own)) continue;
    const cs = getComputedStyle(el);
    if (cs.display === "none" || cs.visibility !== "visible") continue;
    const fill = cs.webkitTextFillColor || cs.color;
    if (/rgba\([^)]*,\s*0\)$/.test(fill) || fill === "transparent") continue; // gradient or image text
    if (opacityOf(el) < 0.2) continue;                                          // hidden or not faded in yet
    const own_r = el.getBoundingClientRect();
    if (own_r.width <= 2 || own_r.height <= 2) continue;                        // screen-reader-only text
    if ((cs.clip && cs.clip !== "auto") || (cs.clipPath && cs.clipPath !== "none")) continue;
    // The box around this element's own text (not its children).
    const range = document.createRange();
    let r = null;
    for (const n of el.childNodes) {
      if (n.nodeType !== 3 || !n.nodeValue.trim()) continue;
      range.selectNodeContents(n);
      for (const b of range.getClientRects()) {
        if (b.width < 2 || b.height < 6) continue;
        r = r ? { left: Math.min(r.left, b.left), top: Math.min(r.top, b.top), right: Math.max(r.right, b.right), bottom: Math.max(r.bottom, b.bottom) } : { left: b.left, top: b.top, right: b.right, bottom: b.bottom };
      }
    }
    if (!r || r.right - r.left < 4 || r.bottom - r.top < 6) continue;
    if (r.right < 0 || r.left > document.documentElement.scrollWidth || clipped(el, r)) continue;
    el.setAttribute("data-tub-rb", String(idx));
    out.push({
      i: idx++,
      text: own.slice(0, 80),
      tag: el.tagName.toLowerCase(),
      color: fill,
      size: parseFloat(cs.fontSize) || 16,
      box: { x: r.left + sx, y: r.top + sy, w: r.right - r.left, h: r.bottom - r.top },
    });
    if (out.length >= 600) break;
  }
  return out;
}

// ---- color helpers
function parseColor(s) {
  const m = /rgba?\(([^)]+)\)/.exec(s || "");
  if (!m) return null;
  const p = m[1].split(/[\s,/]+/).filter(Boolean).map(Number);
  return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 };
}
function lum({ r, g, b }) {
  const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}
function contrast(a, b) {
  const l1 = lum(a), l2 = lum(b);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}
const hex = ({ r, g, b }) => "#" + [r, g, b].map((v) => Math.round(v).toString(16).padStart(2, "0")).join("");

// ---- minimal PNG reader (8-bit RGB/RGBA, not interlaced: what Chrome screenshots are)
function decodePng(buf) {
  let pos = 8, width = 0, height = 0, ctype = 0, depth = 0, inter = 0;
  const idat = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos), type = buf.toString("ascii", pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === "IHDR") { width = data.readUInt32BE(0); height = data.readUInt32BE(4); depth = data[8]; ctype = data[9]; inter = data[12]; }
    else if (type === "IDAT") idat.push(data);
    else if (type === "IEND") break;
    pos += 12 + len;
  }
  if (depth !== 8 || (ctype !== 2 && ctype !== 6) || inter) throw new Error(`unsupported PNG (depth ${depth}, type ${ctype})`);
  const bpp = ctype === 6 ? 4 : 3, stride = width * bpp;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const px = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)], src = y * (stride + 1) + 1, dst = y * stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? px[dst + x - bpp] : 0, b = y ? px[dst - stride + x] : 0, c = x >= bpp && y ? px[dst - stride + x - bpp] : 0;
      let v = raw[src + x];
      if (f === 1) v += a; else if (f === 2) v += b; else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      px[dst + x] = v & 255;
    }
  }
  return { width, height, bpp, px };
}

// The main color inside a box: colors are grouped coarsely and the biggest group wins, so a
// photo or a stray line doesn't pull the answer toward the average. Also returns how much of the
// box that color covers (low = busy background such as a photo, where the result is less sure).
function mainColor(img, box) {
  const x0 = Math.max(0, Math.floor(box.x)), y0 = Math.max(0, Math.floor(box.y));
  const x1 = Math.min(img.width, Math.ceil(box.x + box.w)), y1 = Math.min(img.height, Math.ceil(box.y + box.h));
  if (x1 - x0 < 2 || y1 - y0 < 2) return null;
  const step = Math.max(1, Math.floor(Math.sqrt(((x1 - x0) * (y1 - y0)) / 900)));
  const groups = new Map();
  let n = 0;
  for (let y = y0; y < y1; y += step) for (let x = x0; x < x1; x += step) {
    const i = y * img.width * img.bpp + x * img.bpp;
    const r = img.px[i], g = img.px[i + 1], b = img.px[i + 2];
    const k = (r >> 4) * 256 + (g >> 4) * 16 + (b >> 4);
    const e = groups.get(k) || { n: 0, r: 0, g: 0, b: 0 };
    e.n++; e.r += r; e.g += g; e.b += b; groups.set(k, e);
    n++;
  }
  let best = null;
  for (const e of groups.values()) if (!best || e.n > best.n) best = e;
  return { color: { r: best.r / best.n, g: best.g / best.n, b: best.b / best.n }, share: best.n / n };
}

// Runs in the page after the text is hidden and the page is scrolled: the pieces of text fully
// on screen now, with their box on the screen and whether something else covers them.
function onScreenInBrowser(done) {
  const H = window.innerHeight, W = window.innerWidth;
  const out = [];
  for (const el of document.querySelectorAll("[data-tub-rb]")) {
    const i = Number(el.getAttribute("data-tub-rb"));
    if (done.includes(i)) continue;
    const range = document.createRange();
    let r = null;
    for (const n of el.childNodes) {
      if (n.nodeType !== 3 || !n.nodeValue.trim()) continue;
      range.selectNodeContents(n);
      for (const b of range.getClientRects()) {
        if (b.width < 2 || b.height < 6) continue;
        r = r ? { left: Math.min(r.left, b.left), top: Math.min(r.top, b.top), right: Math.max(r.right, b.right), bottom: Math.max(r.bottom, b.bottom) } : { left: b.left, top: b.top, right: b.right, bottom: b.bottom };
      }
    }
    if (!r || r.top < 0 || r.bottom > H || r.left < 0 || r.right > W) continue;
    // Covered? Look at a few points across the text: the top element there must be this one.
    const pts = [[0.5, 0.5], [0.2, 0.5], [0.8, 0.5]];
    const covered = pts.some(([fx, fy]) => {
      const t = document.elementFromPoint(r.left + (r.right - r.left) * fx, r.top + (r.bottom - r.top) * fy);
      return t && t !== el && !el.contains(t) && !t.contains(el);
    });
    out.push({ i, covered, box: { x: r.left, y: r.top, w: r.right - r.left, h: r.bottom - r.top } });
  }
  return out;
}

// One screen: items (with their box on this screen) + that screen's text-free screenshot.
function measure(items, png) {
  const img = decodePng(png);
  const found = [];
  let checked = 0;
  for (const it of items) {
    const t = parseColor(it.color);
    const bg = mainColor(img, it.box);
    if (!t || !bg) continue;
    checked++;
    // Semi-transparent text shows the background through it.
    const fg = { r: t.r * t.a + bg.color.r * (1 - t.a), g: t.g * t.a + bg.color.g * (1 - t.a), b: t.b * t.a + bg.color.b * (1 - t.a) };
    const ratio = contrast(fg, bg.color);
    if (ratio < BLEND && bg.share >= 0.35) found.push({ i: it.i, text: it.text, tag: it.tag, ratio: Math.round(ratio * 100) / 100, text_color: hex(fg), background: hex(bg.color), y: Math.round(it.pageY != null ? it.pageY : it.box.y) });
  }
  return { checked, found };
}

// items + one text-free screenshot -> the pieces of text that blend in (also used by the tests).
function findBlended(items, png) {
  const r = measure(items, png);
  return { checked: r.checked, blended: tidy(r.found) };
}

// One line per piece of text, top of the page first.
function tidy(found) {
  const seen = new Set();
  return found.sort((a, b) => a.y - b.y).filter((f) => !seen.has(f.text) && seen.add(f.text)).map(({ i, ...f }) => f);
}

// Runs the whole check on an open Playwright tab. Leaves the page with its text hidden, so run
// it after the copy has been read.
async function checkReadability(tab, { maxScreens = 30 } = {}) {
  await tab.evaluate(() => window.scrollTo(0, 0));
  const items = await tab.evaluate(collectInBrowser);
  if (!items.length) return { checked: 0, blended: [] };
  const byId = new Map(items.map((it) => [it.i, it]));
  await tab.addStyleTag({ content: "*,*::before,*::after{color:transparent!important;-webkit-text-fill-color:transparent!important;text-shadow:none!important;text-decoration-color:transparent!important;caret-color:transparent!important}" });
  const H = await tab.evaluate(() => window.innerHeight);
  const done = [];
  const found = [];
  let checked = 0;
  for (let s = 0; s < maxScreens; s++) {
    const y = s * Math.round(H * 0.8);
    const at = await tab.evaluate((y) => { window.scrollTo(0, y); return { y: window.scrollY, end: document.documentElement.scrollHeight }; }, y);
    await tab.waitForTimeout(250);
    const here = await tab.evaluate(onScreenInBrowser, done);
    const png = await tab.screenshot({ animations: "disabled", caret: "hide", timeout: 30000 });
    const list = [];
    for (const h of here) {
      done.push(h.i);
      if (h.covered) continue;
      const it = byId.get(h.i);
      if (it) list.push({ ...it, box: h.box, pageY: at.y + h.box.y });
    }
    const m = measure(list, png);
    checked += m.checked;
    found.push(...m.found);
    if (at.y < y - 1 || y + H >= at.end) break; // reached the bottom
  }
  // Look again at each flagged piece of text on its own, after a longer wait, so a box that was
  // still fading in when the page scrolled past it isn't reported.
  const sure = [];
  for (const f of found.slice(0, 12)) {
    const it = byId.get(f.i);
    if (!it) continue;
    const at = await tab.evaluate((y) => { window.scrollTo(0, Math.max(0, y - window.innerHeight / 2)); return window.scrollY; }, f.y);
    await tab.waitForTimeout(1500);
    const here = (await tab.evaluate(onScreenInBrowser, [...byId.keys()].filter((k) => k !== f.i))).find((h) => h.i === f.i);
    if (!here || here.covered) continue;
    const png = await tab.screenshot({ animations: "disabled", caret: "hide", timeout: 30000 });
    sure.push(...measure([{ ...it, box: here.box, pageY: at + here.box.y }], png).found);
  }
  return { checked, blended: tidy(sure) };
}

module.exports = { checkReadability, findBlended, collectInBrowser, onScreenInBrowser, decodePng, contrast, parseColor, BLEND };
