"use strict";
/**
 * Slack decisions (Frederick, Dec 18 2026).
 *
 * 1. scanSlack(): before the page checks, read only Slack messages newer than the last run
 *    (the checkpoint in state/slack-decisions.json), in the channels and from the people in
 *    decisions/slack.json, plus new replies in recent threads about a funnel. A message counts
 *    when it (or its thread's first message) names a funnel and it mentions a price, a date or
 *    a change. Message text is never stored or published: only author, channel, date and link.
 *    Needs SLACK_READ_TOKEN (a read-only bot token, channels:history, invited to the channels).
 *    Without it the check says "not connected" and the rest of the monitor runs as before.
 *
 * 2. matchDecisions(): a copy change on a page is checked against decisions/<funnel>.json, the
 *    approved decisions, each linked to the Slack message where it was approved. The change
 *    counts as approved only when every changed line is covered by a decision for that page.
 */
const fs = require("fs");
const path = require("path");

const DIR = path.join(__dirname, "..", "decisions");
const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return d; } };

function loadConfig() { return readJson(path.join(DIR, "slack.json"), null); }
function loadDecisions(funnelId) { return readJson(path.join(DIR, `${funnelId}.json`), null); }

// ------------------------------------------------------------------ links and ids
const tsToP = (ts) => "p" + String(ts).replace(".", "");
function permalink(cfg, channel, ts, threadTs) {
  const base = `${cfg.workspace_url.replace(/\/$/, "")}/archives/${channel}/${tsToP(ts)}`;
  return threadTs && threadTs !== ts ? `${base}?thread_ts=${threadTs}&cid=${channel}` : base;
}
// "https://x.slack.com/archives/C123/p1797468156208769?..." -> "C123:1797468156.208769"
function linkKey(url) {
  const m = /\/archives\/([A-Z0-9]+)\/p(\d{10})(\d{6})/.exec(url || "");
  return m ? `${m[1]}:${m[2]}.${m[3]}` : "";
}

// ------------------------------------------------------------------ what a message is about
function funnelsNamed(cfg, text) {
  const t = (text || "").toLowerCase().replace(/[’‘]/g, "'");
  return Object.entries(cfg.funnels || {}).filter(([, words]) => words.some((w) => t.includes(w.toLowerCase()))).map(([id]) => id);
}
const mentionsChange = (cfg, text) => new RegExp(cfg.change_words, "i").test(text || "");

// What a message touches, as a few plain tags (the text itself is never stored or published).
const TOUCHES = [
  ["price", /\$\s?\d|\b(?:price|pricing|cost|fee|waive[ds]?)\b/i],
  ["date", /\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.? \d{1,2}\b|\b\d{1,2}\/\d{1,2}\b|\b(?:deadline|extend(?:ed|s)?|close[ds]?|closing|open[s]?|launch)\b/i],
  ["checkout", /\b(?:checkout|cart|purchase|buy)\b/i],
  ["code", /\b(?:code|promo|coupon|discount)\b|\d+% off/i],
  ["copy", /\b(?:copy|wording|headline|cta|faq|terms|sales page|page)\b/i],
  ["PR", /pull\/\d+|\bPR\b|#\d{2,}/],
];
const touchesOf = (text) => TOUCHES.filter(([, re]) => re.test(text || "")).map(([t]) => t);

// ------------------------------------------------------------------ Slack API (read only)
async function api(token, method, params, fetchImpl = fetch) {
  const url = `https://slack.com/api/${method}?${new URLSearchParams(params)}`;
  for (let attempt = 0; attempt < 4; attempt++) {
    const r = await fetchImpl(url, { headers: { authorization: `Bearer ${token}` } });
    if (r.status === 429) { await new Promise((ok) => setTimeout(ok, (Number(r.headers.get("retry-after")) || 5) * 1000)); continue; }
    const j = await r.json();
    if (!j.ok) throw new Error(`${method}: ${j.error}`);
    return j;
  }
  throw new Error(`${method}: rate limited`);
}
async function all(token, method, params, key, fetchImpl) {
  const out = [];
  let cursor = "";
  for (let page = 0; page < 20; page++) {
    const j = await api(token, method, { ...params, limit: "200", ...(cursor ? { cursor } : {}) }, fetchImpl);
    out.push(...(j[key] || []));
    cursor = j.response_metadata && j.response_metadata.next_cursor;
    if (!cursor) break;
  }
  return out;
}

/**
 * state: { checkpoint, checkedAt, threads: { "C:ts": { funnels, until } }, open: [item] }
 * Returns { state, connected, error, found } and never throws.
 */
async function scanSlack({ token, state, nowIso, cfg = loadConfig(), fetchImpl = fetch }) {
  state = { threads: {}, open: [], ...(state || {}) };
  if (!cfg) return { state, connected: false, error: "decisions/slack.json is missing", found: 0 };
  if (!token) return { state, connected: false, error: "", found: 0 };
  const nowS = Date.parse(nowIso) / 1000;
  const checkpoint = Number(state.checkpoint) || nowS - (cfg.first_run_days || 3) * 86400;
  const firstRun = !state.checkpoint;
  const authors = Object.fromEntries(cfg.authors.map((a) => [a.id, a.name]));
  const known = new Set(state.open.map((i) => i.key));
  let found = 0;
  const add = (ch, m, funnels, threadTs) => {
    const key = `${ch.id}:${m.ts}`;
    if (known.has(key)) return;
    known.add(key); found++;
    state.open.push({
      key, funnels, channel: ch.id, channelName: ch.name, author: m.user, authorName: authors[m.user],
      at: new Date(Number(m.ts) * 1000).toISOString(), reply: !!(threadTs && threadTs !== m.ts), touches: touchesOf(m.text),
      link: permalink(cfg, ch.id, m.ts, threadTs),
    });
  };
  try {
    for (const ch of cfg.channels) {
      // New messages since the checkpoint. On the first run, also look back further for
      // threads to follow, without flagging anything older than the checkpoint.
      const oldest = firstRun ? nowS - (cfg.thread_days || 14) * 86400 : checkpoint;
      const msgs = await all(token, "conversations.history", { channel: ch.id, oldest: String(oldest) }, "messages", fetchImpl);
      for (const m of msgs) {
        const named = funnelsNamed(cfg, m.text);
        if (m.reply_count && named.length) state.threads[`${ch.id}:${m.ts}`] = { funnels: named, until: Number(m.ts) + (cfg.thread_days || 14) * 86400 };
        if (Number(m.ts) > checkpoint && authors[m.user] && named.length && mentionsChange(cfg, m.text)) add(ch, m, named);
      }
    }
    // New replies in threads about a funnel (a decision is often a reply, like "It extends to Jan 29").
    for (const [key, t] of Object.entries(state.threads)) {
      if (t.until < nowS) { delete state.threads[key]; continue; }
      const [chId, ts] = key.split(":");
      const ch = cfg.channels.find((c) => c.id === chId);
      if (!ch) { delete state.threads[key]; continue; }
      const replies = await all(token, "conversations.replies", { channel: chId, ts, oldest: String(checkpoint) }, "messages", fetchImpl);
      for (const m of replies) {
        if (m.ts === ts || Number(m.ts) <= checkpoint || !authors[m.user]) continue;
        if (!mentionsChange(cfg, m.text)) continue;
        const named = [...new Set([...t.funnels, ...funnelsNamed(cfg, m.text)])];
        add(ch, m, named, ts);
      }
    }
    state.checkpoint = nowS;
    state.checkedAt = nowIso;
    state.error = "";
    return { state, connected: true, error: "", found };
  } catch (e) {
    // Keep the old checkpoint so the next run reads this window again.
    state.error = e.message;
    return { state, connected: true, error: e.message, found };
  }
}

/** Open Slack items for one funnel, minus those already in its decisions list or reviewed. */
function openFor(funnelId, state) {
  const d = loadDecisions(funnelId) || {};
  const done = new Set([...(d.decisions || []).map((x) => linkKey(x.slack)), ...(d.reviewed || []).map(linkKey)].filter(Boolean));
  return ((state && state.open) || []).filter((i) => i.funnels.includes(funnelId) && !done.has(i.key) && !done.has(linkKey(i.link.replace(/\?.*$/, ""))))
    .sort((a, b) => b.at.localeCompare(a.at));
}

// ------------------------------------------------------------------ matching a copy change
function applyReplace(line, pairs) {
  if (!pairs.length) return line;
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const map = Object.fromEntries(pairs);
  const re = new RegExp(`(?<![A-Za-z])(${pairs.map(([a]) => esc(a)).sort((x, y) => y.length - x.length).join("|")})(?!\\d)`, "g");
  return line.replace(re, (m) => map[m]);
}

/**
 * diff: { added, removed, addedCount, removedCount } from checks.diffBaseline.
 * Returns null when the funnel has no decisions list, else
 *   { covered: bool, decisions: [{id, summary, approved_by, date, slack}], uncovered: [lines], signoff }
 */
function matchDecisions(funnelId, pageId, diff) {
  const d = loadDecisions(funnelId);
  if (!d || !diff) return null;
  const list = (d.decisions || []).filter((x) => !x.pages || x.pages.includes(pageId));
  // Only compare full lists: diffBaseline keeps the first 8 lines of each side.
  const complete = diff.added.length === diff.addedCount && diff.removed.length === diff.removedCount;
  const pairs = list.flatMap((x) => x.replace || []);
  const used = new Set();
  const added = new Set(diff.added);
  const uncovered = [];
  for (const r of diff.removed) {
    const r2 = applyReplace(r, pairs);
    const byRemove = list.find((x) => (x.removes || []).some((p) => r.includes(p)));
    if (r2 !== r && added.has(r2)) {
      for (const x of list) if ((x.replace || []).some(([a]) => r.includes(a))) used.add(x.id);
      added.delete(r2);
    } else if (byRemove) used.add(byRemove.id);
    else uncovered.push(r);
  }
  for (const a of added) {
    const byAdd = list.find((x) => (x.adds || []).some((p) => a.includes(p)));
    if (byAdd) used.add(byAdd.id); else uncovered.push(a);
  }
  const decisions = list.filter((x) => used.has(x.id)).map(({ id, summary, approved_by, date, slack }) => ({ id, summary, approved_by, date, slack }));
  const signer = (d.signoff || {})[pageId] || "";
  const signed = !signer || decisions.some((x) => x.approved_by === signer);
  return { covered: complete && !uncovered.length && decisions.length > 0, decisions, uncovered, signoff: signed ? "" : signer };
}

module.exports = { touchesOf, loadConfig, loadDecisions, scanSlack, openFor, matchDecisions, funnelsNamed, mentionsChange, permalink, linkKey, applyReplace };
