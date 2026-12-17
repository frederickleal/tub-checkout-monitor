// Funnel activity: is each funnel still getting people? Reads TUB Data (read-only) and writes
// activity.json, which the status page shows on each funnel's line.
//   node activity/build.js sql            -> prints the one query to run against TUB Data
//   node activity/build.js make rows.json -> writes activity.json from that query's rows
"use strict";
const fs = require("fs");
const path = require("path");

const SOURCES = JSON.parse(fs.readFileSync(path.join(__dirname, "sources.json"), "utf8"));
const funnels = () => Object.entries(SOURCES).filter(([k]) => !k.startsWith("_"));
const q = (s) => `'${String(s).replace(/'/g, "''")}'`;
const SALE_STATUS = "('completed','refunded','partially_refunded','chargeback')";

// One query, one row per funnel and kind (views | action): last time, count in 7 and 30 days.
function sql() {
  const parts = [];
  for (const [id, s] of funnels()) {
    parts.push(`select ${q(id)} funnel, 'views' kind, max(date_et)::timestamptz last_at, coalesce(sum(lp_views) filter (where date_et >= (now() at time zone 'America/New_York')::date - 6), 0) n7, coalesce(sum(lp_views) filter (where date_et >= (now() at time zone 'America/New_York')::date - 29), 0) n30 from web.v_lp_views_daily where landing_page in (${s.views.map(q).join(",")})`);
    const a = s.action;
    if (!a) continue;
    if (a.kind === "sale") parts.push(`select ${q(id)}, 'action', max(first_at), count(*) filter (where first_at > now() - interval '7 days'), count(*) filter (where first_at > now() - interval '30 days') from (select min(p.purchased_at) first_at from sales.v_purchases p join sales.v_offers o using (offer_id) where o.code = ${q(a.offer)} and p.status in ${SALE_STATUS} group by coalesce(p.purchaser_person_id::text, lower(p.checkout_email))) b`);
    if (a.kind === "signup") parts.push(`select ${q(id)}, 'action', max(joined_list_at), count(*) filter (where joined_list_at > now() - interval '7 days'), count(*) filter (where joined_list_at > now() - interval '30 days') from ops.v_ghl_signup_touch where list_key = ${q(a.list)}`);
    if (a.kind === "registration") parts.push(`select ${q(id)}, 'action', max(registered_at), count(*) filter (where registered_at > now() - interval '7 days'), count(*) filter (where registered_at > now() - interval '30 days') from launch.v_mc_f26_registrants`);
  }
  return parts.join("\nunion all\n");
}

// Active = people took the funnel's step (bought, signed up, registered) in the last 7 days.
// Visits only = people still land on it, but nobody took the step in 7 days.
// Quiet = no visits and no step in 7 days.
function build(rows, now = new Date()) {
  const by = {};
  for (const r of rows) (by[r.funnel] = by[r.funnel] || {})[r.kind] = { last: r.last_at ? (r.kind === "views" ? String(r.last_at).slice(0, 10) : r.last_at) : null, n7: Number(r.n7) || 0, n30: Number(r.n30) || 0 };
  const out = { updatedAt: now.toISOString(), source: "TUB Data (page views from the TUB tracker, sign-ups from GHL, sales from Whop and GHL)", funnels: {} };
  for (const [id, s] of funnels()) {
    const v = (by[id] || {}).views || { last: null, n7: 0, n30: 0 };
    const a = s.action ? (by[id] || {}).action || { last: null, n7: 0, n30: 0 } : null;
    const state = a && a.n7 > 0 ? "active" : v.n7 > 0 ? "visits" : "quiet";
    out.funnels[id] = { state, views: v, action: a ? { ...a, kind: s.action.kind, label: s.action.label } : null, closed: s.closed || "" };
  }
  return out;
}

module.exports = { sql, build, SOURCES };

if (require.main === module) {
  const [cmd, file, outFile] = process.argv.slice(2);
  if (cmd === "sql") process.stdout.write(sql() + "\n");
  else if (cmd === "make") {
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    const rows = Array.isArray(raw) ? raw : raw.rows;
    const json = JSON.stringify(build(rows), null, 2) + "\n";
    if (outFile) fs.writeFileSync(outFile, json); else process.stdout.write(json);
  } else { console.error("usage: node activity/build.js sql | make rows.json [activity.json]"); process.exit(1); }
}
