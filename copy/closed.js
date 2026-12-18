// Knows when a funnel's enrollment is meant to be closed (Frederick, Dec 18 2026:
// "the intention is that the monitor knows when a page is supposed to be closed").
//
// Funnel config:
//   "closes_at": "2026-12-17T23:59:00-06:00"   when enrollment closes (shown as a date only)
//   "closed": true                              closed, date not recorded
//   "after_close": {
//     "gone":          ["checkout"]  pages that should be down or send people away once closed
//     "must_not_show": ["buy_link"]  links that must be off every page once closed (red if still there)
//     "keep_links":    ["terms_link"] links still checked after close (all others stop)
//     "new_copy":      ["sales"]     pages whose copy is expected to change at close: compared with
//                                    a fresh snapshot taken on the first run after close
//   }
// After close: prices and dates stop being checked, the links not kept stop being checked,
// and "gone" pages that are down count as closed, not broken.
"use strict";
const lc = (t) => t.charAt(0).toLowerCase() + t.slice(1);

function closeState(funnel, at = new Date()) {
  const c = funnel.closes_at ? new Date(funnel.closes_at) : null;
  const day = c && !isNaN(c) ? c.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: funnel.closes_tz || "America/Chicago" }) : "";
  if (funnel.closed === true || (c && at >= c)) return { state: "closed", at: c ? c.toISOString() : "", day, text: day ? `Enrollment closed ${day}` : "Enrollment closed" };
  if (c) return { state: "open", at: c.toISOString(), day, text: `Enrollment closes ${day}` };
  return null;
}

const isClosed = (cs) => !!cs && cs.state === "closed";

// Is this page expected to be down once closed?
function isGone(funnel, cs, pageId) {
  return isClosed(cs) && ((funnel.after_close || {}).gone || []).includes(pageId);
}

// Drop the open-sale checks from a page's problems and add a red for anything still selling.
function closedProblems(funnel, cs, pageId, problems, links) {
  if (!isClosed(cs)) return problems;
  const ac = funnel.after_close || {};
  const keep = new Set(ac.keep_links || []);
  const stop = new Set([...(funnel.facts || []).map((f) => f.id), ...(funnel.links || []).map((l) => l.id).filter((id) => !keep.has(id))]);
  const out = problems.filter((p) => !(p.fact && stop.has(p.fact) && ["fact", "missing", "link"].includes(p.kind)));
  for (const id of ac.must_not_show || []) {
    const l = (funnel.links || []).find((x) => x.id === id);
    if (!l || !(l.pages || []).includes(pageId)) continue;
    const re = new RegExp(l.match, "i"), ex = l.exclude ? new RegExp(l.exclude, "i") : null;
    const hits = [...new Set((links || []).filter((h) => /^https?:/i.test(h) && re.test(h) && !(ex && ex.test(h))))];
    if (hits.length) out.push({ level: "red", kind: "still_open", fact: id, message: `${l.label} is still on the page, though ${lc(cs.text)}: ${hits[0]}.` });
  }
  return out;
}

// Which baseline key a page compares with: after close, "new_copy" pages approved while open
// get a fresh snapshot of the closed page.
function baselineKey(funnel, cs, pageId, base) {
  if (!isClosed(cs) || !cs.at || !((funnel.after_close || {}).new_copy || []).includes(pageId)) return pageId;
  const b = base[pageId];
  return b && b.approvedAt && b.approvedAt < cs.at ? `${pageId}@closed` : pageId;
}

module.exports = { closeState, isClosed, isGone, closedProblems, baselineKey };
