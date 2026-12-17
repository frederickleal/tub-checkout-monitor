// One-off look at what the text-blending check flags on given pages: element details and
// cut-outs of the spot as a visitor sees it. Run by .github/workflows/debug-readability.yml.
"use strict";
const fs = require("fs");
const { chromium } = require("playwright");
const R = require("../copy/readability");
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36";
(async () => {
  const urls = (process.env.URLS || "").split(",").map((s) => s.trim()).filter(Boolean);
  fs.mkdirSync("debug", { recursive: true });
  const browser = await chromium.launch();
  const report = [];
  for (const [n, url] of urls.entries()) {
    const ctx = await browser.newContext({ userAgent: UA, viewport: { width: 1280, height: 900 } });
    const tab = await ctx.newPage();
    await tab.goto(url, { waitUntil: "domcontentloaded", timeout: 45000 });
    await tab.waitForLoadState("networkidle", { timeout: 15000 }).catch(() => {});
    await tab.waitForTimeout(1500);
    await tab.evaluate(() => window.scrollTo(0, 0));
    const items = await tab.evaluate(R.collectInBrowser);
    await tab.screenshot({ path: `debug/${n}-full.png`, fullPage: true });
    await tab.addStyleTag({ content: "*,*::before,*::after{color:transparent!important;-webkit-text-fill-color:transparent!important;text-shadow:none!important}" });
    const png = await tab.screenshot({ fullPage: true, animations: "disabled" });
    fs.writeFileSync(`debug/${n}-notext.png`, png);
    const r = R.findBlended(items, png);
    const details = await tab.evaluate((texts) => texts.map((t) => {
      const el = [...document.body.querySelectorAll("*")].find((e) => [...e.childNodes].some((c) => c.nodeType === 3 && c.nodeValue.replace(/\s+/g, " ").trim().startsWith(t.slice(0, 30))));
      if (!el) return { t, missing: true };
      const cs = getComputedStyle(el), b = el.getBoundingClientRect();
      const chain = []; for (let e = el; e && e !== document.body && chain.length < 6; e = e.parentElement) { const s = getComputedStyle(e); chain.push(`${e.tagName.toLowerCase()}.${(e.className && e.className.baseVal === undefined ? e.className : "").toString().slice(0, 40)} bg=${s.backgroundColor} img=${s.backgroundImage.slice(0, 40)} pos=${s.position} ov=${s.overflow} op=${s.opacity} disp=${s.display} vis=${s.visibility} clip=${s.clip}/${s.clipPath} tf=${s.transform.slice(0, 30)} h=${Math.round(e.getBoundingClientRect().height)}`); }
      return { t, html: el.outerHTML.slice(0, 300), color: cs.color, fill: cs.webkitTextFillColor, rect: [b.x, b.y + scrollY, b.width, b.height].map(Math.round), chain };
    }), r.blended.map((b) => b.text));
    // Cut-outs of each flagged spot as a visitor sees it (text shown again).
    await tab.evaluate(() => document.querySelectorAll("style").forEach((s) => { if (s.textContent.includes("-webkit-text-fill-color:transparent!important")) s.remove(); }));
    for (const [i, d] of details.entries()) if (d.rect && d.rect[2] > 0) {
      await tab.screenshot({ path: `debug/${n}-spot${i}.png`, fullPage: true, clip: { x: Math.max(0, d.rect[0] - 40), y: Math.max(0, d.rect[1] - 40), width: Math.min(700, d.rect[2] + 80), height: Math.min(300, d.rect[3] + 80) } }).catch(() => {});
    }
    report.push({ url, checked: r.checked, blended: r.blended, details });
  }
  fs.writeFileSync("debug/report.json", JSON.stringify(report, null, 2));
  await browser.close();
})();
