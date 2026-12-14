// Turns one funnel's results into the at-a-glance grid on the status page:
// columns = the funnel's pages, rows = every check, grouped. Pure, so tests run without a browser.
//
// Cell: { s, t, d }  s = ok | warn | bad | none (not shown / not checked) ; t = short text ; d = detail
// A page that isn't part of a check has no cell (drawn as a dash).
"use strict";
const { show } = require("./checks");

function factCell(f, row) {
  const probs = row.problems.filter((p) => p.fact === f.id);
  const red = probs.find((p) => p.level === "red");
  const amber = probs.find((p) => p.level === "amber");
  const r = row.facts && row.facts[f.id];
  const approved = r && r.approved != null ? show(f.type, r.approved) : "";
  if (red) return { s: "bad", t: red.kind === "missing" ? "Missing" : (r && r.found.find((v) => v !== r.approved) ? show(f.type, r.found.find((v) => v !== r.approved)) : "Wrong"), d: red.message + (red.context ? ` «${red.context}»` : "") };
  if (amber) return { s: "warn", t: approved || "Check", d: amber.message };
  if (r && r.count) return { s: "ok", t: approved, d: `${f.label}: ${approved} (${r.count}× on the page).` };
  return { s: "none", t: "Not shown", d: `${f.label} isn't mentioned on this page (not required here).` };
}

function linkCell(l, row) {
  const probs = row.problems.filter((p) => p.fact === l.id);
  const red = probs.find((p) => p.level === "red");
  if (red) return { s: "bad", t: red.kind === "missing" ? "Missing" : "Wrong", d: red.message };
  return { s: "ok", t: "Right", d: `${l.label} goes to the approved page.` };
}

// rows: the page rows from copy-monitor (id, label, url, status, problems, facts, tracking[], diff)
function buildGrid(funnel, rows) {
  const pages = rows.map((r) => ({ id: r.id, label: r.label, url: r.url }));
  const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
  const loaded = (pid) => byId[pid] && !byId[pid].problems.some((p) => p.kind === "load");
  const notChecked = { s: "none", t: "Not checked", d: "The page didn't load." };
  const groups = [];

  const facts = { label: "Prices and dates", rows: [] };
  for (const f of funnel.facts || []) {
    const cells = {};
    for (const pid of f.pages || []) if (byId[pid]) cells[pid] = loaded(pid) ? factCell(f, byId[pid]) : notChecked;
    facts.rows.push({ id: f.id, label: f.label, cells });
  }
  groups.push(facts);

  const links = { label: "Links", rows: [] };
  for (const l of funnel.links || []) {
    const cells = {};
    for (const pid of l.pages || []) if (byId[pid]) cells[pid] = loaded(pid) ? linkCell(l, byId[pid]) : notChecked;
    links.rows.push({ id: l.id, label: l.label, cells });
  }
  if (links.rows.length) groups.push(links);

  const tracking = { label: "Tracking", rows: [] };
  const trackRows = new Map();
  for (const r of rows) for (const t of r.tracking || []) {
    if (!trackRows.has(t.id)) trackRows.set(t.id, { id: t.id, label: t.label, cells: {} });
    trackRows.get(t.id).cells[r.id] = { s: t.status, t: t.text, d: t.detail };
  }
  tracking.rows = [...trackRows.values()];
  if (tracking.rows.length) groups.push(tracking);

  const copy = { label: "Copy", rows: [] };
  const loads = { id: "loads", label: "Page loads", cells: {} };
  const banned = { id: "banned", label: "No banned or placeholder copy", cells: {} };
  const changed = { id: "unchanged", label: "Same as approved copy", cells: {} };
  for (const r of rows) {
    const load = r.problems.find((p) => p.kind === "load");
    loads.cells[r.id] = load ? { s: "bad", t: "Down", d: load.message } : { s: "ok", t: "Loads", d: "The page loaded." };
    if (load) { banned.cells[r.id] = notChecked; changed.cells[r.id] = notChecked; continue; }
    const b = r.problems.filter((p) => p.kind === "banned");
    banned.cells[r.id] = b.length ? { s: "bad", t: `${b.length} found`, d: b.map((x) => x.message).join(" ") } : { s: "ok", t: "Clean", d: "No placeholder or banned copy." };
    const c = r.problems.find((p) => p.kind === "changed");
    changed.cells[r.id] = c ? { s: "warn", t: "Changed", d: c.message } : { s: "ok", t: "Same", d: r.approvedAt ? `Matches the copy approved ${r.approvedAt.slice(0, 10)} (${r.approvedBy || "not recorded"}).` : "Matches the approved copy." };
  }
  copy.rows.push(loads);
  for (const sb of funnel.shared_blocks || []) {
    const cells = {};
    for (const pid of sb.pages || []) {
      if (!byId[pid]) continue;
      if (!loaded(pid)) { cells[pid] = notChecked; continue; }
      const p = byId[pid].problems.find((x) => x.kind === "shared" && x.fact === sb.id);
      cells[pid] = p ? { s: "warn", t: "Differs", d: p.message + (p.context ? ` «${p.context}»` : "") } : { s: "ok", t: "Same", d: `${sb.label} reads the same as on the other pages.` };
    }
    copy.rows.push({ id: sb.id, label: sb.label, cells });
  }
  copy.rows.push(banned, changed);
  groups.push(copy);

  const counts = { ok: 0, warn: 0, bad: 0, none: 0 };
  for (const g of groups) for (const r of g.rows) for (const c of Object.values(r.cells)) counts[c.s] = (counts[c.s] || 0) + 1;
  return { pages, groups, counts };
}

module.exports = { buildGrid };
