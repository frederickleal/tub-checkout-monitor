// Tracking checks: are the four SOP tags (Khai, Dec 9 2026) on each funnel page, and do they fire?
// Pure functions, so tests run without a browser. The browser part is in copy-monitor.js
// (readTracking): it loads the page, lets tracking scripts load, records every request and
// ABORTS every tracking hit before it leaves, so a check never adds a page view, an event or
// a CRM record anywhere.
"use strict";

// One entry per tag. html: any of these in the page's code means it's installed.
// loads: the tag's own script was requested. fires: the tag sent a hit (recorded, then aborted).
// loadIsEnough: the tag counts as working once its script loads (no hit to look for).
const TAGS = {
  meta_pixel: {
    label: "Meta Pixel",
    html: ["GTM-WCWN26BD", "fbq\\(\\s*['\"]init['\"]\\s*,\\s*['\"]606736752092994"],
    loads: ["connect\\.facebook\\.net/.*fbevents\\.js", "connect\\.facebook\\.net/signals/config/606736752092994"],
    fires: ["facebook\\.com/tr\\b(?=.*\\bid=606736752092994)"],
    pageview: "facebook\\.com/tr\\b(?=.*\\bid=606736752092994)(?=.*\\bev=PageView\\b)",
  },
  ga4: {
    label: "Google Analytics (GA4)",
    html: ["GTM-WCWN26BD", "G-6YMW6C4F9S"],
    loads: ["googletagmanager\\.com/gtm\\.js\\?id=GTM-WCWN26BD", "googletagmanager\\.com/gtag/js\\?id=G-6YMW6C4F9S"],
    fires: ["[?&]tid=G-6YMW6C4F9S\\b"],
  },
  google_ads: {
    label: "Google Ads",
    html: ["AW-18513489024"],
    loads: ["googletagmanager\\.com/gtag/js\\?id=AW-18513489024"],
    fires: ["(?:doubleclick\\.net|google\\.com|googleadservices\\.com|googlesyndication\\.com)/(?:pagead|ccm|ads|rmkt)/.*18513489024"],
  },
  hotjar: {
    label: "Hotjar (Contentsquare)",
    html: ["030939f718551"],
    loads: ["contentsquare\\.net/uxa/030939f718551\\.js"],
    fires: ["contentsquare\\.net/(?!uxa/)"],
    loadIsEnough: true,
  },
  lp_tracker: {
    label: "TUB LP tracker",
    html: ["workers\\.dev/track\\.js"],
    loads: ["workers\\.dev/track\\.js"],
    fires: [],
    loadIsEnough: true,
  },
};

// For a tag that didn't fire: what the page did send to that vendor, so the reason is visible.
const VENDOR = { meta_pixel: /facebook\.(com|net)/i, ga4: /google-analytics|analytics\.google|googletagmanager/i, google_ads: /doubleclick|googleadservices|google\.com\/(pagead|ccm)|AW-/i, hotjar: /contentsquare|hotjar/i, lp_tracker: /track/i };
function related(tagId, reqs) {
  const re = VENDOR[tagId];
  const hits = re ? reqs.filter((u) => re.test(u)).map((u) => u.replace(/^https?:\/\//, "").slice(0, 140)) : [];
  return hits.length ? ` Seen: ${hits.slice(0, 4).join(" | ")}` : "";
}
// A POST body as name=value pairs, whether it's url-encoded or multipart (the Pixel sends
// multipart form-data with id=, ev=... as separate parts).
function bodyPairs(body) {
  const b = String(body || "");
  if (/content-disposition:\s*form-data/i.test(b)) {
    const out = [];
    const re = /name="([^"]+)"\r?\n\r?\n([^\r\n]*)/gi;
    let m;
    while ((m = re.exec(b))) out.push(`${m[1]}=${m[2]}`);
    return out.join("&");
  }
  return b.replace(/\s+/g, " ");
}

const any = (list, s) => (list || []).some((p) => new RegExp(p, "i").test(s));
const matching = (list, urls) => urls.filter((u) => any(list, u));

// tag result: { status: ok|warn|bad, text, detail }
// seen = { html, requests: [url...] } from one page load.
function checkTag(tagId, seen) {
  const t = TAGS[tagId];
  if (!t) return { status: "bad", text: "Unknown tag", detail: `No tag called ${tagId} in copy/tracking.js.` };
  const installed = any(t.html, seen.html || "");
  const reqs = seen.requests || [];
  const loads = matching(t.loads, reqs).length;
  const hits = t.fires.length ? matching(t.fires, reqs) : [];
  if (hits.length) {
    const pv = t.pageview ? reqs.filter((u) => new RegExp(t.pageview, "i").test(u)).length : 0;
    if (pv > 1) {
      const where = reqs.filter((u) => new RegExp(t.pageview, "i").test(u)).map((u) => { const m = u.match(/[?&]dl=([^&\s]+)/); return m ? decodeURIComponent(m[1]).replace(/^https?:\/\//, "").slice(0, 90) : "?"; });
      return { status: "warn", text: `Fires ${pv}×`, detail: `${t.label} sent ${pv} PageView hits on one load, so it's probably installed twice (GTM and hardcoded). Pages: ${where.join(" | ")}` };
    }
    return { status: "ok", text: "Fires", detail: `${t.label} loaded and sent ${hits.length} hit${hits.length === 1 ? "" : "s"} (blocked by the monitor before leaving).` };
  }
  if (loads && t.loadIsEnough) return { status: "ok", text: "Loads", detail: `${t.label} script loaded.` };
  if (loads) return { status: "warn", text: "No hit", detail: `${t.label} script loaded but sent no hit.${related(tagId, reqs)}` };
  if (installed) return { status: "warn", text: "Didn't load", detail: `${t.label} is in the page code but its script never loaded.` };
  return { status: "bad", text: "Missing", detail: `${t.label} isn't on this page.` };
}

// UTM passthrough: the page was opened with funnel.tracking.utm.params; every buy link (or the
// page the buy button opens) must still carry them.
function checkUtm(utm, seen) {
  const want = Object.entries(utm.params || {});
  const re = new RegExp(utm.match, "i");
  const urls = [...new Set([...(seen.links || []), ...(seen.navigations || [])].filter((u) => re.test(u)))];
  if (!urls.length) return { status: "bad", text: "No buy link", detail: "Couldn't find the buy link to check." };
  const carries = (u) => { try { const q = new URL(u).searchParams; return want.every(([k, v]) => q.get(k) === v); } catch { return false; } };
  const good = urls.filter(carries);
  if (good.length) return { status: "ok", text: "Kept", detail: `Opened with ${want.map(([k, v]) => `${k}=${v}`).join("&")}; the buy link carries them: ${good[0]}` };
  return { status: "bad", text: "Dropped", detail: `Opened with ${want.map(([k, v]) => `${k}=${v}`).join("&")}; the buy link loses them: ${urls[0]}` };
}

// All tracking results for one page.
function checkTracking(funnel, pageId, seen) {
  const tr = funnel.tracking || {};
  const out = [];
  if (seen && seen.error) {
    for (const id of tagsFor(tr, pageId)) out.push({ id, label: TAGS[id] ? TAGS[id].label : id, status: "none", text: "Not checked", detail: `Page didn't load for the tracking check (${seen.error}).` });
    return out;
  }
  for (const id of tagsFor(tr, pageId)) out.push({ id, label: TAGS[id] ? TAGS[id].label : id, ...checkTag(id, seen) });
  if (tr.utm && tr.utm.pages && tr.utm.pages.includes(pageId)) out.push({ id: "utm", label: "UTM passthrough", ...checkUtm(tr.utm, seen) });
  return out;
}

function tagsFor(tr, pageId) {
  return Object.entries(tr.tags || {}).filter(([, pages]) => pages === "all" || (pages || []).includes(pageId)).map(([id]) => id);
}

// Hosts whose non-script requests are hits (recorded, then aborted). Scripts from them may load.
const TRACKER_HOSTS = [
  "facebook.com", "facebook.net", "google-analytics.com", "analytics.google.com", "googletagmanager.com", "doubleclick.net",
  "googleadservices.com", "googlesyndication.com", "contentsquare.net", "hotjar.com", "clarity.ms",
  "tiktok.com", "tiktokw.us", "licdn.com", "linkedin.com", "bing.com", "ads-twitter.com", "t.co", "twitter.com", "x.com",
  "reddit.com", "redditstatic.com", "pinterest.com", "pinimg.com", "snapchat.com", "sc-static.net", "quora.com",
  "convertexperiments.com", "wisernotify.com", "manychat.com", "mccdn.me", "firstpromoter.com", "cloudflareinsights.com",
];
// Never let these through at all (contact/CRM, payments, the LP tracker's hit endpoint).
const NEVER_PATHS = [/\/api\/[^/]*\/?contact/, /\/api\/[^/]*\/?pay\b/, /\/api\/a2a\/claritypay/];

// "abort" | "allow" for one request in a tracking check.
function trackingRoute(url, resourceType, method) {
  let u; try { u = new URL(url); } catch { return "allow"; }
  if (NEVER_PATHS.some((re) => re.test(u.pathname))) return "abort";
  const isScript = resourceType === "script" && (method || "GET") === "GET";
  const tracker = TRACKER_HOSTS.some((h) => u.hostname === h || u.hostname.endsWith("." + h)) ||
    (/(^|\.)google\.com$/.test(u.hostname) && /^\/(pagead|ccm|ads|rmkt)\b/.test(u.pathname));
  if (tracker) return isScript ? "allow" : "abort";
  // The LP tracker: its script may load, anything else on /track... is a hit.
  if (/\/track\b/.test(u.pathname)) return isScript && /\/track\.js$/.test(u.pathname) ? "allow" : "abort";
  return "allow";
}

module.exports = { bodyPairs, TAGS, checkTag, checkUtm, checkTracking, trackingRoute };
