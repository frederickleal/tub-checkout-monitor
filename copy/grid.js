// Turns one funnel's results into the at-a-glance grid on the status page:
// columns = the funnel's pages, rows = every check, grouped. Pure, so tests run without a browser.
//
// Cell: { s, t, d }  s = ok | warn | bad | none | na ; t = short text ; d = detail
//   none = optional here and not on the page, or the page didn't load (nothing to fix)
//   na   = this check isn't needed on this page by design (the funnel config doesn't list the page);
//          d says why. Config can give the reason per check with "not_needed": "…" (or per page: { page: "…" }).
"use strict";
const lc = (t) => t.charAt(0).toLowerCase() + t.slice(1);
const { show } = require("./checks");
const { isClosed } = require("./closed");

function factCell(f, row) {
  const probs = row.problems.filter((p) => p.fact === f.id);
  const red = probs.find((p) => p.level === "red");
  const amber = probs.find((p) => p.level === "amber");
  const r = row.facts && row.facts[f.id];
  const approved = r && r.approved != null ? show(f.type, r.approved) : "";
  if (red) return { s: "bad", t: red.kind === "missing" ? "Missing" : (r && r.found.find((v) => v !== r.approved) ? show(f.type, r.found.find((v) => v !== r.approved)) : "Wrong"), d: red.message + (red.context ? ` «${red.context}»` : "") };
  if (amber) return { s: "warn", t: approved || "Check", d: amber.message };
  if (r && r.count) return { s: "ok", t: approved, d: `${f.label}: ${approved} (${r.count}× on the page).` };
  return { s: "none", t: "Optional", d: `${f.label} isn't on this page. That's fine: it's optional here.` };
}

// Why a check isn't needed on a page: config text first, then a plain default.
function whyNot(item, page, fallback) {
  const n = item && item.not_needed;
  if (typeof n === "string") return n;
  if (n && typeof n === "object" && n[page.id]) return n[page.id];
  return fallback;
}
function naCell(item, page, fallback) {
  return { s: "na", t: "Not needed", d: whyNot(item, page, fallback) };
}
// Fill every page a row doesn't cover with a "Not needed" cell, so no spot is left blank.
function fillNa(row, pages, item, fallback) {
  for (const p of pages) if (!row.cells[p.id]) row.cells[p.id] = naCell(item, p, fallback(p));
  return row;
}

function linkCell(l, row) {
  const probs = row.problems.filter((p) => p.fact === l.id);
  const red = probs.find((p) => p.level === "red");
  if (red) return { s: "bad", t: red.kind === "missing" ? "Missing" : "Wrong", d: red.message };
  if (row.linkVia && row.linkVia[l.id]) return { s: "ok", t: "Sends there", d: `The page sends people to ${row.linkVia[l.id]} on its own after a few seconds.` };
  return { s: "ok", t: "Right", d: `${l.label} goes to the approved page.` };
}

function goneLinkCell(l, row, cs) {
  const p = row.problems.find((x) => x.kind === "still_open" && x.fact === l.id);
  return p ? { s: "bad", t: "Still there", d: p.message } : { s: "ok", t: "Gone", d: `${l.label} is off the page, as it should be: ${lc(cs.text)}.` };
}

// rows: the page rows from copy-monitor (id, label, url, status, problems, facts, tracking[], diff)
function buildGrid(funnel, rows, cs) {
  const closed = isClosed(cs);
  const ac = funnel.after_close || {};
  const closedNa = { s: "na", t: "Closed", d: closed ? `${cs.text}. This is only checked while enrollment is open.` : "" };
  const pages = rows.map((r) => ({ id: r.id, label: r.label, url: r.url }));
  const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
  const loaded = (pid) => byId[pid] && !byId[pid].problems.some((p) => p.kind === "load");
  const notChecked = { s: "none", t: "Not checked", d: "The page didn't load." };
  const groups = [];

  const facts = { label: "Prices and dates", rows: [] };
  for (const f of funnel.facts || []) {
    const cells = {};
    for (const pid of f.pages || []) if (byId[pid]) cells[pid] = closed ? closedNa : loaded(pid) ? factCell(f, byId[pid]) : notChecked;
    facts.rows.push(fillNa({ id: f.id, label: f.label, cells }, pages, f, (p) => `${f.label} isn't part of the ${p.label} page, so it isn't checked there.`));
  }
  if (facts.rows.length) groups.push(facts);

  const links = { label: "Links", rows: [] };
  for (const l of funnel.links || []) {
    const cells = {};
    const gone = closed && (ac.must_not_show || []).includes(l.id), kept = !closed || (ac.keep_links || []).includes(l.id);
    for (const pid of l.pages || []) if (byId[pid]) cells[pid] = !loaded(pid) ? notChecked
      : gone ? goneLinkCell(l, byId[pid], cs) : kept ? linkCell(l, byId[pid]) : closedNa;
    links.rows.push(fillNa({ id: l.id, label: l.label, cells }, pages, l, (p) => `The ${p.label} page has no ${l.label.toLowerCase()}, so it isn't checked there.`));
  }
  if (links.rows.length) groups.push(links);

  const tracking = { label: "Tracking", rows: [] };
  const trackRows = new Map();
  for (const r of rows) for (const t of r.tracking || []) {
    if (!trackRows.has(t.id)) trackRows.set(t.id, { id: t.id, label: t.label, cells: {} });
    trackRows.get(t.id).cells[r.id] = { s: t.status, t: t.text, d: t.detail };
  }
  const tcfg = funnel.tracking || {};
  const tNot = tcfg.not_needed || {};
  tracking.rows = [...trackRows.values()].map((row) => fillNa(row, pages, { not_needed: tNot[row.id] },
    (p) => row.id === "utm" ? `The ${p.label} page doesn't send people to checkout, so there are no UTMs to carry.`
      : `The tracking SOP doesn't call for ${row.label} on the ${p.label} page.`));
  if (tracking.rows.length) groups.push(tracking);

  const copy = { label: "Copy", rows: [] };
  const loads = { id: "loads", label: "Page loads", cells: {} };
  const readable = { id: "readable", label: "Text stands out from the background", cells: {} };
  const banned = { id: "banned", label: "No banned or placeholder copy", cells: {} };
  const changed = { id: "unchanged", label: "Same as approved copy", cells: {} };
  for (const r of rows) {
    const still = r.problems.find((p) => p.kind === "still_open" && !p.fact);
    if (still) { loads.cells[r.id] = { s: "bad", t: "Still open", d: still.message }; }
    const load = r.problems.find((p) => p.kind === "load");
    const redir = r.problems.find((p) => p.kind === "redirect");
    if (!still) loads.cells[r.id] = load ? { s: "bad", t: "Down", d: load.message }
      : redir ? { s: "warn", t: "Sends away", d: redir.message }
      : r.redirect ? { s: "ok", t: "Sends to next", d: `The page loaded, then sends people to ${r.redirect.replace(/^https?:\/\//, "")} after a few seconds, as expected. The checks read this page before it moves on.` }
      : { s: "ok", t: "Loads", d: "The page loaded." };
    if (load) { banned.cells[r.id] = notChecked; changed.cells[r.id] = notChecked; readable.cells[r.id] = notChecked; continue; }
    const bl = r.problems.filter((p) => p.kind === "blend");
    readable.cells[r.id] = bl.length ? { s: "bad", t: `${bl.length} blend${bl.length === 1 ? "s" : ""} in`, d: bl.map((x) => x.message).join(" ") }
      : !r.readability ? { s: "none", t: "Not checked", d: "This run didn't look at the page's colors." }
      : r.readability.error ? { s: "none", t: "Not checked", d: `Couldn't check the colors: ${r.readability.error}` }
      : !r.readability.checked ? { s: "na", t: "Not needed", d: r.redirect ? "No text shows on this page to check: it sends people on to the next page." : "No text shows on this page to check." }
      : { s: "ok", t: "Readable", d: `Checked ${r.readability.checked} pieces of text against what's behind them; none blend in.` };
    const b = r.problems.filter((p) => p.kind === "banned");
    banned.cells[r.id] = b.length ? { s: "bad", t: `${b.length} found`, d: b.map((x) => x.message).join(" ") } : { s: "ok", t: "Clean", d: "No placeholder or banned copy." };
    const c = r.problems.find((p) => p.kind === "changed");
    const dec = r.decision && r.decision.covered && !r.decision.signoff ? r.decision : null;
    changed.cells[r.id] = c ? { s: "warn", t: c.signoff ? "Needs sign-off" : "Changed", d: c.message }
      : dec ? { s: "ok", t: "Approved in Slack", d: `Changed since the ${r.approvedAt ? r.approvedAt.slice(0, 10) : "first"} snapshot, and every change matches a decision approved in Slack: ${dec.decisions.map((x) => `${x.approved_by}, ${x.date}`).join("; ")}.` } : { s: "ok", t: "Same", d: r.approvedAt ? `Matches the copy approved ${r.approvedAt.slice(0, 10)} (${r.approvedBy || "not recorded"}).` : "Matches the approved copy." };
  }
  copy.rows.push(loads, readable);
  for (const sb of funnel.shared_blocks || []) {
    const cells = {};
    for (const pid of sb.pages || []) {
      if (!byId[pid]) continue;
      if (!loaded(pid)) { cells[pid] = notChecked; continue; }
      const p = byId[pid].problems.find((x) => x.kind === "shared" && x.fact === sb.id);
      cells[pid] = p ? { s: "warn", t: "Differs", d: p.message + (p.context ? ` «${p.context}»` : "") } : { s: "ok", t: "Same", d: `${sb.label} reads the same as on the other pages.` };
    }
    copy.rows.push(fillNa({ id: sb.id, label: sb.label, cells }, pages, sb, (p) => `The ${p.label} page doesn't have this block, so it isn't compared there.`));
  }
  copy.rows.push(banned, changed);
  groups.push(copy);

  // Pages taken down with enrollment: closed, as expected, and nothing else to check.
  for (const r of rows) if (r.closedGone) for (const g of groups) for (const row of g.rows) {
    row.cells[r.id] = row.id === "loads"
      ? { s: "ok", t: "Closed", d: r.closedGone.how === "redirect" ? `${r.closedGone.text}, and the page now sends people to ${r.closedGone.redirect.replace(/^https?:\/\//, "")}, as expected.` : `${r.closedGone.text}, and the page is no longer up, as expected.` }
      : { s: "na", t: "Closed", d: `${r.closedGone.text}, so this page isn't checked any more.` };
  }

  const counts = { ok: 0, warn: 0, bad: 0, none: 0, na: 0 };
  for (const g of groups) for (const r of g.rows) for (const c of Object.values(r.cells)) counts[c.s] = (counts[c.s] || 0) + 1;
  return { pages, groups, counts };
}

module.exports = { buildGrid };
