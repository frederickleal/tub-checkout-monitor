#!/usr/bin/env node
/**
 * Funnel monitor (copy + tracking).
 *
 * For every funnel in funnels/*.json it reads each page (sales page, checkouts, terms), checks the
 * approved facts (prices, dates, terms link...), the blocks that must read the same on several
 * pages, banned copy, what changed since the copy was last approved, and the tracking tags
 * (Meta Pixel, GA4, Google Ads, Hotjar, LP tracker, UTM passthrough; see copy/tracking.js).
 * The status page draws the result as a grid: funnel -> pages -> every check.
 *
 *   red    a fact on the page contradicts the approved value, a required fact or link is missing,
 *          banned copy is on the page, or the page didn't load
 *   amber  the page changed since it was approved, a shared block drifted, or the config and the
 *          live worker price disagree
 *   green  everything matches
 *
 * Only red sends Slack (COPY_SLACK_WEBHOOK_URL), once when a page turns red or its red reasons
 * change, and once when it recovers. The check is advisory: it never fails the workflow.
 *
 * Usage:
 *   node copy-monitor.js [--state state] [--funnel ucl-dec26]
 *                        [--approve all|<pageId>,<funnelId>:<pageId>] [--approved-by "Frederick + Nick"]
 *                        [--from-fixtures test/fixtures]   # read saved markdown instead of a browser
 *                        [--every 55]                      # skip if the last copy check is newer than this
 */
"use strict";
const fs = require("fs");
const path = require("path");
const C = require("./copy/checks");
const { extractInBrowser, fromMarkdown } = require("./copy/extract");
const { checkReadability } = require("./copy/readability");
const T = require("./copy/tracking");
const { buildGrid } = require("./copy/grid");
const CL = require("./copy/closed");
const SD = require("./copy/slack-decisions");
const lc = (t) => t.charAt(0).toLowerCase() + t.slice(1);
const fmtDay = (d) => new Date(d + "T12:00:00Z").toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

const args = process.argv.slice(2);
const arg = (name, dflt) => { const i = args.indexOf(`--${name}`); return i >= 0 && args[i + 1] && !args[i + 1].startsWith("--") ? args[i + 1] : dflt; };
const STATE_DIR = arg("state", "state");
const ONLY_FUNNEL = arg("funnel", "");
const APPROVE = (arg("approve", "") || "").split(",").map((s) => s.trim()).filter(Boolean);
const APPROVED_BY = arg("approved-by", "") || process.env.APPROVED_BY || "";
const FIXTURES = arg("from-fixtures", "");
const EVERY_MIN = Number(arg("every", "0")) || 0;   // skip if the last copy check is newer than this
const WEBHOOK = process.env.COPY_SLACK_WEBHOOK_URL || "";
const STATUS_PAGE_URL = process.env.STATUS_PAGE_URL || "https://frederickleal.github.io/tub-checkout-monitor/";
const RUN_URL = process.env.RUN_URL || "";

const STATUS_FILE = path.join(STATE_DIR, "copy-status.json");
const SLACK_FILE = path.join(STATE_DIR, "slack-decisions.json");
const SLACK_TOKEN = process.env.SLACK_READ_TOKEN || "";
const BASELINE_FILE = path.join(STATE_DIR, "copy-baselines.json");

const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return d; } };
const writeJson = (f, o) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(o, null, 2)); };
// MONITOR_NOW pins the clock (tests: before or after a funnel closes).
const now = () => (process.env.MONITOR_NOW ? new Date(process.env.MONITOR_NOW) : new Date()).toISOString();

// Same blocks as monitor.js, so a copy check adds no page views, pixels or CRM records.
const BLOCKED_HOSTS = [
  "facebook.com", "facebook.net", "google-analytics.com", "googletagmanager.com", "doubleclick.net",
  "convertexperiments.com", "wisernotify.com", "manychat.com", "mccdn.me", "firstpromoter.com",
  "cloudflareinsights.com", "hotjar.com", "clarity.ms", "contentsquare.net",
];
const BLOCKED_PATHS = [/\/api\/[^/]*\/?contact/, /\/api\/[^/]*\/?pay\b/, /\/api\/a2a\/claritypay/, /\/track(\.js)?\b/];
const PARALLEL = Number(process.env.COPY_PARALLEL || 3);
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36";

function shouldBlock(url) {
  let u; try { u = new URL(url); } catch { return false; }
  if (BLOCKED_HOSTS.some((h) => u.hostname === h || u.hostname.endsWith("." + h))) return true;
  return BLOCKED_PATHS.some((re) => re.test(u.pathname));
}

function loadFunnels(dir = process.env.FUNNELS_DIR || path.join(__dirname, "funnels")) {
  return fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort()
    .map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")))
    .filter((f) => f.enabled !== false && (!ONLY_FUNNEL || f.id === ONLY_FUNNEL))
    .sort((a, b) => (a.order ?? 99) - (b.order ?? 99));
}

async function fetchApis(funnel) {
  const out = {};
  for (const [name, url] of Object.entries(funnel.apis || {})) {
    if (FIXTURES) { out[name] = readJson(path.join(FIXTURES, funnel.id, `api-${name}.json`), { __error: "no fixture" }); continue; }
    try {
      const r = await fetch(url, { headers: { "user-agent": UA }, signal: AbortSignal.timeout(15000) });
      out[name] = r.ok ? await r.json() : { __error: `HTTP ${r.status}` };
    } catch (e) { out[name] = { __error: e.message }; }
  }
  return out;
}

// ------------------------------------------------------------------ page reading
// Some closed-launch pages send people to another page on their own after a few seconds (e.g. the
// A2A waitlist). Once the page has loaded, the monitor stops that and records where it was going,
// so the copy and tags it checks are this page's own, read the same way every run.
function holdRedirects(ctx, tab, startUrl) {
  const state = { hold: false, to: "" };
  const sameDoc = (u) => { try { const a = new URL(u), b = new URL(startUrl); return a.host === b.host && a.pathname.replace(/\/$/, "") === b.pathname.replace(/\/$/, ""); } catch { return false; } };
  const check = (req) => state.hold && req.isNavigationRequest() && req.frame() === tab.mainFrame() && !sameDoc(req.url());
  return { state, check, record: (req) => { if (!state.to) state.to = req.url().split(/[?#]/)[0]; } };
}

async function readPage(browser, page) {
  const ctx = await browser.newContext({ userAgent: UA, viewport: { width: 1280, height: 900 }, locale: "en-US", timezoneId: "America/Chicago" });
  const tab = await ctx.newPage();
  const hold = holdRedirects(ctx, tab, page.url);
  await ctx.route("**/*", (route) => {
    const req = route.request();
    // A 204 answer cancels the move and leaves this page in place. (An aborted move would swap the
    // page for a blank error page, and the copy read after it would come back empty.)
    if (hold.check(req)) { hold.record(req); return route.fulfill({ status: 204, body: "" }); }
    return shouldBlock(req.url()) ? route.abort("blockedbyclient") : route.continue();
  });
  try {
    const res = await tab.goto(page.url, { waitUntil: "domcontentloaded", timeout: 45000 });
    if (!res || res.status() >= 400) throw new Error(`HTTP ${res ? res.status() : "no response"}`);
    hold.state.hold = true;
    if (page.wait_for) await tab.waitForSelector(page.wait_for, { state: "attached", timeout: 30000 });
    await tab.waitForLoadState("networkidle", { timeout: 15000 }).catch(() => {});
    await tab.waitForTimeout(1500);
    const content = await tab.evaluate(extractInBrowser);
    // After the copy is read: this hides the page's text to see what's behind it.
    content.readability = await checkReadability(tab).catch((e) => ({ error: e.message.split("\n")[0] }));
    return hold.state.to ? { ...content, redirect: hold.state.to } : content;
  } finally {
    await ctx.close();
  }
}

async function readAll(funnel) {
  const out = {};
  if (FIXTURES) {
    for (const p of funnel.pages) {
      const f = path.join(FIXTURES, funnel.id, `${p.id}.md`);
      out[p.id] = fs.existsSync(f) ? fromMarkdown(fs.readFileSync(f, "utf8")) : { error: "no fixture" };
    }
    return out;
  }
  const { chromium } = require("playwright");
  const browser = await chromium.launch({ args: ["--disable-blink-features=AutomationControlled"] });
  try {
    for (const p of funnel.pages) {
      if (p.enabled === false) continue;
      try { out[p.id] = await readPage(browser, p); }
      catch (e1) {
        await new Promise((r) => setTimeout(r, 10000));
        try { out[p.id] = await readPage(browser, p); }
        catch (e2) { out[p.id] = { error: e2.message.split("\n")[0] }; }
      }
    }
  } finally { await browser.close(); }
  return out;
}

// ------------------------------------------------------------------ tracking (one more load per page)
// Tracking scripts may load, every hit they send is recorded and then aborted, so the check adds
// no page view, event or CRM record anywhere (copy/tracking.js trackingRoute).
function withUtm(url, params) {
  const u = new URL(url);
  for (const [k, v] of Object.entries(params || {})) u.searchParams.set(k, v);
  return u.toString();
}

async function readTrackingPage(browser, funnel, page) {
  const utm = (funnel.tracking || {}).utm;
  const useUtm = utm && (utm.pages || []).includes(page.id);
  const ctx = await browser.newContext({ userAgent: UA, viewport: { width: 1280, height: 900 }, locale: "en-US", timezoneId: "America/Chicago" });
  const requests = [];
  const navigations = [];
  const tab = await ctx.newPage();
  const hold = holdRedirects(ctx, tab, page.url);
  await ctx.route("**/*", (route) => {
    const req = route.request();
    // A 204 answer cancels the move and leaves this page in place. (An aborted move would swap the
    // page for a blank error page, and the copy read after it would come back empty.)
    if (hold.check(req)) { hold.record(req); return route.fulfill({ status: 204, body: "" }); }
    // A hit can carry its ids in a POST body (Pixel, GA4 batches), so keep the start of it too.
    const body = req.method() !== "GET" ? T.bodyPairs((req.postData() || "").slice(0, 4000)).slice(0, 600) : "";
    requests.push(body ? `${req.url()} #post ${body}` : req.url());
    return T.trackingRoute(req.url(), req.resourceType(), req.method()) === "abort" ? route.abort("blockedbyclient") : route.continue();
  });
  try {
    const res = await tab.goto(useUtm ? withUtm(page.url, utm.params) : page.url, { waitUntil: "domcontentloaded", timeout: 45000 });
    if (!res || res.status() >= 400) throw new Error(`HTTP ${res ? res.status() : "no response"}`);
    hold.state.hold = true;
    const raw = await res.text().catch(() => "");
    if (page.wait_for) await tab.waitForSelector(page.wait_for, { state: "attached", timeout: 30000 }).catch(() => {});
    await tab.waitForLoadState("networkidle", { timeout: 15000 }).catch(() => {});
    await tab.mouse.wheel(0, 1200).catch(() => {});
    await tab.waitForTimeout(6000);
    const html = raw + "\n" + (await tab.content().catch(() => ""));
    const links = await tab.$$eval("a[href]", (as) => as.map((a) => a.href)).catch(() => []);
    // Tag results come from this page's own load only, not from the page the buy button opens.
    const ownRequests = requests.slice();
    // If no buy link carries the UTMs in its href, the page may add them on click: click it and
    // look at where it goes.
    if (useUtm) {
      const re = new RegExp(utm.match, "i");
      const carries = links.filter((h) => re.test(h)).some((h) => Object.entries(utm.params).every(([k, v]) => { try { return new URL(h).searchParams.get(k) === v; } catch { return false; } }));
      if (!carries) {
        hold.state.hold = false;
        ctx.on("request", (r) => { if (r.isNavigationRequest() && re.test(r.url())) navigations.push(r.url()); });
        const handles = await tab.$$("a[href]");
        for (const h of handles) {
          const href = await h.evaluate((a) => a.href).catch(() => "");
          if (!re.test(href) || !(await h.isVisible().catch(() => false))) continue;
          await h.click({ timeout: 5000 }).catch(() => {});
          await tab.waitForTimeout(5000);
          break;
        }
      }
    }
    return { html, requests: ownRequests, links, navigations, redirect: hold.state.to };
  } finally {
    await ctx.close();
  }
}

async function readTracking(funnel) {
  const out = {};
  const pagesWithChecks = funnel.pages.filter((p) => p.enabled !== false && T.checkTracking(funnel, p.id, { html: "", requests: [] }).length);
  if (!pagesWithChecks.length) return out;
  if (FIXTURES) {
    for (const p of pagesWithChecks) {
      const f = path.join(FIXTURES, funnel.id, `tracking-${p.id}.json`);
      out[p.id] = fs.existsSync(f) ? readJson(f, {}) : { error: "no fixture" };
    }
    return out;
  }
  const { chromium } = require("playwright");
  const browser = await chromium.launch({ args: ["--disable-blink-features=AutomationControlled"] });
  try {
    for (const p of pagesWithChecks) {
      try { out[p.id] = await readTrackingPage(browser, funnel, p); }
      catch (e1) {
        await new Promise((r) => setTimeout(r, 10000));
        try { out[p.id] = await readTrackingPage(browser, funnel, p); }
        catch (e2) { out[p.id] = { error: e2.message.split("\n")[0] }; }
      }
    }
  } finally { await browser.close(); }
  return out;
}

// ------------------------------------------------------------------ one funnel
function wantsApproval(funnelId, pageId) {
  return APPROVE.includes("all") || APPROVE.includes(funnelId) || APPROVE.includes(pageId) || APPROVE.includes(`${funnelId}:${pageId}`);
}

async function runFunnel(funnel, baselines, slackState) {
  const apis = await fetchApis(funnel);
  const resolved = C.resolveFacts(funnel, apis);
  const contents = await readAll(funnel);
  const tracking = await readTracking(funnel);
  const base = (baselines[funnel.id] ||= {});
  const cs = CL.closeState(funnel, new Date(now()));
  const pages = [];
  const normTexts = {};

  for (const p of funnel.pages) {
    if (p.enabled === false) continue;
    const content = contents[p.id] || { error: "not read" };
    const row = { id: p.id, label: p.label, url: p.url, checkedAt: now(), problems: [], facts: {} };
    const redirect = content.redirect || (tracking[p.id] && tracking[p.id].redirect) || "";
    const short = (u) => u.replace(/^https?:\/\//, "");
    const expectedRedirect = redirect && p.redirects_to && redirect.replace(/\/$/, "") === p.redirects_to.replace(/\/$/, "");
    // Closed with enrollment: down or sending people away is what we expect, so nothing else is checked.
    if (CL.isGone(funnel, cs, p.id)) {
      if (content.error || redirect) {
        row.closedGone = { how: content.error ? "down" : "redirect", redirect, text: cs.text };
        row.status = "green";
        pages.push(row);
        continue;
      }
      row.problems.push({ level: "red", kind: "still_open", message: `The page still loads, though ${lc(cs.text)}. Check that it can't take orders.` });
    }
    if (tracking[p.id]) {
      row.tracking = T.checkTracking(funnel, p.id, tracking[p.id]);
      // UTMs only matter on the way to checkout, so they stop with enrollment.
      if (CL.isClosed(cs)) for (const t of row.tracking) {
        if (t.id === "utm") { t.status = "na"; t.text = "Closed"; t.detail = `${cs.text}, so there's no checkout to carry UTMs to.`; }
        // The LP tracker measures the funnel's landing page; once closed the page is no longer that.
        if (t.id === "lp_tracker" && t.status !== "ok") { t.status = "na"; t.text = "Closed"; t.detail = `${cs.text}, so the TUB LP tracker isn't needed on this page any more.`; }
      }
      // A page that only passes people on to the next page: a missing tag there is worth knowing,
      // but the visit still records on the page it sends them to.
      if (expectedRedirect) for (const t of row.tracking) if (t.status === "bad" && t.text === "Missing") {
        t.status = "warn"; t.text = "Not here";
        t.detail = `${t.label} isn't on this page. The page sends people to ${short(redirect)} after a few seconds, so only that page records the visit.`;
      }
      for (const t of row.tracking) {
        if (t.status === "bad") row.problems.push({ level: "red", kind: "tracking", fact: t.id, message: `${t.label}: ${t.detail}` });
        else if (t.status === "warn") row.problems.push({ level: "amber", kind: "tracking", fact: t.id, message: `${t.label}: ${t.detail}` });
      }
    }
    if (content.error) {
      row.problems.push({ level: "red", kind: "load", message: `Page didn't load (${content.error}).` });
      row.status = "red";
      pages.push(row);
      continue;
    }
    if (redirect) {
      row.redirect = redirect;
      if (!expectedRedirect) row.problems.push({ level: "amber", kind: "redirect", message: `The page sends people to ${short(redirect)} on its own a few seconds after it loads.` });
    }
    if (content.readability) {
      row.readability = { checked: content.readability.checked || 0, error: content.readability.error || "" };
      for (const b of (content.readability.blended || []).slice(0, 8))
        row.problems.push({ level: "red", kind: "blend", message: `"${b.text}" blends into the background: ${b.text_color} text on ${b.background} (contrast ${b.ratio}:1).` });
    }
    const r = C.checkPage(funnel, resolved, p, content);
    // A link the page doesn't show still counts when the page itself sends people there.
    const sendsTo = (l) => redirect && new RegExp(l.match, "i").test(redirect);
    row.problems.push(...CL.closedProblems(funnel, cs, p.id, r.problems.filter((x) => !(x.kind === "missing" && (funnel.links || []).some((l) => l.id === x.fact && sendsTo(l)))), content.links));
    for (const l of funnel.links || []) if (sendsTo(l) && (l.pages || []).includes(p.id)) row.linkVia = { ...(row.linkVia || {}), [l.id]: short(redirect) };
    row.facts = r.facts;
    normTexts[p.id] = r.text;
    const h = C.hash(r.text);
    const heads = [...new Set((content.headings || []).flatMap((x) => C.normalizeText(x, funnel.ignore_patterns).split("\n")).filter(Boolean))];
    let key = CL.baselineKey(funnel, cs, p.id, base);
    // Don't snapshot a "closed" page that is still selling: wait for the real closed version.
    if (key !== p.id && !base[key] && row.problems.some((x) => x.kind === "still_open")) key = p.id;
    const b = base[key];
    if (!b || wantsApproval(funnel.id, p.id)) {
      base[key] = { hash: h, text: r.text, headings: heads, approvedAt: now(), approvedBy: b ? (APPROVED_BY || "not recorded") : key !== p.id ? "first run after enrollment closed (auto)" : "first run (auto)" };
      row.baseline = b ? "approved" : "taken";
    } else if (b.hash !== h && C.normalizeText(b.text) !== r.text) {
      // (Baselines taken before a new always-ignored line was added still match once re-normalized.)
      const bText = C.normalizeText(b.text);
      const d = C.diffBaseline(r.text, bText);
      const desc = C.describeChanges(r.text, bText, heads, b.headings || []);
      row.diff = { ...d, sections: desc.sections, sectionCount: desc.sectionCount, emptyBefore: desc.emptyBefore };
      const what = C.changeSummary(desc);
      // Is every changed line covered by a decision approved in Slack (decisions/<funnel>.json)?
      const m = SD.matchDecisions(funnel.id, p.id, d);
      if (m) row.decision = m;
      const by = m && m.decisions.map((x) => `${x.approved_by}'s ${fmtDay(x.date)} decision`).filter((v, i, a) => a.indexOf(v) === i).join(" and ");
      const counts = `${d.addedCount} line${d.addedCount === 1 ? "" : "s"} added, ${d.removedCount} removed`;
      const since = fmtDay(b.approvedAt.slice(0, 10));
      if (m && m.covered && !m.signoff) { /* approved in Slack: no problem to show */ }
      else if (m && m.covered) row.problems.push({ level: "amber", kind: "changed", signoff: true, message: `Copy changed since ${since}. ${what} Why: it matches ${by} in Slack, but no sign-off from ${m.signoff} is on record. (${counts})` });
      else row.problems.push({ level: "amber", kind: "changed", message: `Copy changed since ${since}. ${what}` + (desc.emptyBefore ? "" : by ? ` Why: some of it matches ${by} in Slack; ${m.uncovered.length} line${m.uncovered.length === 1 ? "" : "s"} match no approved decision.` : m ? " Why: no approved decision in Slack covers it." : "") + ` (${counts})` });
    }
    row.approvedAt = base[key].approvedAt;
    row.approvedBy = base[key].approvedBy;
    pages.push(row);
  }

  const shared = C.checkShared(funnel, normTexts);
  for (const row of pages) {
    if (shared[row.id]) row.problems.push(...shared[row.id]);
    row.status = C.statusOf(row.problems);
  }
  const notes = CL.isClosed(cs) ? resolved.notes.filter((n) => ((funnel.after_close || {}).keep_links || []).includes(n.fact)) : resolved.notes;
  // New Slack messages about this funnel that nobody has reviewed yet (links only, never text).
  const slackOpen = SD.openFor(funnel.id, slackState);
  if (slackOpen.length) {
    const who = [...new Set(slackOpen.map((i) => i.authorName))].join(", ");
    notes.push({ level: "amber", kind: "slack", message: `${slackOpen.length} new Slack message${slackOpen.length === 1 ? "" : "s"} about this funnel to review (${who}). Check whether the pages should change.` });
  }
  const status = C.statusOf([...notes, ...pages.flatMap((p) => p.problems)]);
  return { id: funnel.id, label: funnel.label, copyOwner: funnel.copy_owner || "", status, notes, closed: cs, pages, slack: slackOpen, grid: buildGrid(funnel, pages, cs) };
}

// ------------------------------------------------------------------ Slack (red problems, plus copy to look at)
const redKey = (row) => row.problems.filter((p) => p.level === "red").map((p) => p.message).sort().join("|");

function slackMessages(prev, next) {
  const before = {};
  for (const f of (prev && prev.funnels) || []) for (const p of f.pages) before[`${f.id}:${p.id}`] = p;
  const msgs = [];
  for (const f of next.funnels) {
    for (const p of f.pages) {
      const old = before[`${f.id}:${p.id}`];
      const link = STATUS_PAGE_URL ? ` · <${STATUS_PAGE_URL}|Funnel monitor>` : "";
      if (p.status === "red" && (!old || old.status !== "red" || redKey(old) !== redKey(p))) {
        // One line per problem: the same problem found in several spots shows once, with its count.
        const reds = new Map();
        for (const x of p.problems.filter((y) => y.level === "red")) { const r = reds.get(x.message) || { ...x, n: 0 }; r.n++; reds.set(x.message, r); }
        const lines = [...reds.values()].slice(0, 6).map((x) => `• ${x.message}${x.n > 1 ? ` (${x.n} places)` : ""}${x.context ? `\n   _${x.context}_` : ""}`);
        msgs.push(`:red_circle: *${f.label} · ${p.label}* needs fixing\n${lines.join("\n")}\n<${p.url}|Open page>${link}`);
      } else if (old && old.status === "red" && p.status !== "red") {
        msgs.push(`:large_green_circle: *${f.label} · ${p.label}* is OK again.${link}`);
      }
    }
  }
  // Copy to look at (amber): a copy change that is new since the last run, with before and now.
  const changedMsg = (row) => ((row && row.problems) || []).filter((x) => x.kind === "changed").map((x) => x.message).join("|");
  const look = [];
  for (const f of next.funnels) for (const p of f.pages) {
    const now = changedMsg(p), was = changedMsg(before[`${f.id}:${p.id}`]);
    if (now && now !== was) look.push(`• *${f.label} · ${p.label}*: ${now.replace(/^Copy changed since [^.]+\. /, "").replace(/ \(\d+ lines? added, \d+ removed\)$/, "")} <${p.url}|Open page>`);
  }
  if (look.length) msgs.push(`:large_yellow_circle: *Copy to look at*\n${look.slice(0, 8).join("\n")}${look.length > 8 ? `\n…and ${look.length - 8} more` : ""}${STATUS_PAGE_URL ? `\n<${STATUS_PAGE_URL}|Funnel monitor>` : ""}`);
  return msgs;
}

async function postSlack(text) {
  if (!WEBHOOK) { console.log("[slack disabled] " + text.replace(/\n/g, "\n  ")); return; }
  const r = await fetch(WEBHOOK, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text }) });
  if (!r.ok) console.error(`Slack webhook returned HTTP ${r.status}`);
}

// ------------------------------------------------------------------ main
async function main() {
  const prev = readJson(STATUS_FILE, null);
  if (EVERY_MIN && prev && Date.parse(now()) - Date.parse(prev.updatedAt) < EVERY_MIN * 60000) {
    console.log(`Last copy check was ${Math.round((Date.parse(now()) - Date.parse(prev.updatedAt)) / 60000)} min ago (runs every ${EVERY_MIN} min). Skipping.`);
    return;
  }
  // Slack first: read new decisions since the last run before checking the pages.
  const slack = await SD.scanSlack({ token: SLACK_TOKEN, state: readJson(SLACK_FILE, null), nowIso: now() });
  if (slack.connected) writeJson(SLACK_FILE, slack.state);
  console.log(slack.connected ? `Slack: ${slack.error ? `read failed (${slack.error})` : `${slack.found} new message${slack.found === 1 ? "" : "s"} to review`}` : "Slack: not connected (no SLACK_READ_TOKEN)");
  const baselines = readJson(BASELINE_FILE, {});
  const funnels = loadFunnels();
  const out = { updatedAt: now(), runUrl: RUN_URL, funnels: [], slack: { connected: slack.connected, checkedAt: slack.state.checkedAt || "", error: slack.error || "", found: slack.found } };
  // A few funnels at a time (each opens its own browser), so the run stays short as funnels are added.
  const results = new Array(funnels.length);
  let next = 0;
  const worker = async () => { while (next < funnels.length) { const i = next++; results[i] = await runFunnel(funnels[i], baselines, slack.state); } };
  await Promise.all(Array.from({ length: Math.min(PARALLEL, funnels.length) }, worker));
  out.funnels.push(...results);
  // Keep funnels that weren't checked this run (--funnel) on the page.
  for (const f of (prev && prev.funnels) || []) if (!out.funnels.some((x) => x.id === f.id)) out.funnels.push(f);
  out.summary = {
    pages: out.funnels.reduce((n, f) => n + f.pages.length, 0),
    red: out.funnels.reduce((n, f) => n + f.pages.filter((p) => p.status === "red").length, 0),
    amber: out.funnels.reduce((n, f) => n + f.pages.filter((p) => p.status === "amber").length, 0),
  };
  writeJson(STATUS_FILE, out);
  writeJson(BASELINE_FILE, baselines);

  for (const f of out.funnels) {
    console.log(`${f.label}: ${f.status}`);
    for (const n of f.notes) console.log(`  [${n.level}] ${n.message}`);
    for (const p of f.pages) {
      console.log(`  ${p.label}: ${p.status}${p.baseline ? ` (baseline ${p.baseline})` : ""}`);
      for (const x of p.problems) console.log(`    [${x.level}] ${x.message}${x.context ? `  «${x.context}»` : ""}`);
    }
  }
  for (const m of slackMessages(prev, out)) await postSlack(m);
  if (process.env.GITHUB_STEP_SUMMARY) {
    const rows = out.funnels.flatMap((f) => f.pages.map((p) => `| ${f.label} | ${p.label} | ${p.status} | ${p.problems.map((x) => x.message).join("<br>") || "—"} |`));
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `\n### Funnel copy\n| Funnel | Page | Status | Notes |\n|---|---|---|---|\n${rows.join("\n")}\n`);
  }
}

if (require.main === module) {
  main().catch((e) => { console.error(e); process.exit(2); });
}

module.exports = { slackMessages, shouldBlock, withUtm };
