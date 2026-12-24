// Pure functions for the funnel copy checks. No browser and no network, so they run in tests.
"use strict";

const MONTHS = { jan: "Jan", feb: "Feb", mar: "Mar", apr: "Apr", may: "May", jun: "Jun", jul: "Jul", aug: "Aug", sep: "Sep", oct: "Oct", nov: "Nov", dec: "Dec" };

// One way to write the same text: straight quotes, plain spaces, trimmed lines, ignore zones removed.
// Text that changes between visits without anyone editing the page: the phone field's country
// flag (it follows the visitor's location) and the chat bubble's rotating teaser lines.
const ALWAYS_IGNORE = [
  /[\u{1F1E6}-\u{1F1FF}]{2}\s*\+\d{1,4}\s*▾?/gu,
  /^(?:Got questions\? We'd love to help|Real humans, real fast replies|We usually reply within minutes|No bots here, just our team|Ask us anything about .{1,40}|Curious about something\? Text us|We're here if you need us|Quick answers, no pressure)$/gm,
];

function normalizeText(text, ignorePatterns = []) {
  let t = String(text || "")
    .replace(/\r/g, "")
    .replace(/[   ]/g, " ")
    .replace(/[‘’ʼ]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[–—]/g, "-");
  for (const p of ignorePatterns) t = t.replace(new RegExp(p, "g"), " ");
  t = t.split("\n").map((l) => l.replace(/[ \t]+/g, " ").trim()).join("\n");
  for (const re of ALWAYS_IGNORE) t = t.replace(re, " ");
  return t.split("\n").map((l) => l.trim()).filter(Boolean).join("\n");
}

// All lines as one string, so a fact split across lines still matches.
const flatten = (normText) => normText.replace(/\n+/g, " ");

function normValue(type, raw) {
  const s = String(raw == null ? "" : raw).trim();
  if (type === "money") return s.replace(/[$,\s]/g, "").replace(/\.0+$/, "");
  if (type === "number") return String(parseInt(s, 10));
  if (type === "date") {
    const m = s.match(/^([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2})(?:,?\s*(\d{4}))?$/);
    if (!m) return s;
    return `${MONTHS[m[1].toLowerCase()] || m[1]} ${Number(m[2])}${m[3] ? `, ${m[3]}` : ""}`;
  }
  return s.replace(/\s+/g, " ").replace(/\b(January|February|March|April|June|July|August|September|October|November|December)\b/g, (w) => MONTHS[w.slice(0, 3).toLowerCase()]);
}

function show(type, v) {
  if (type === "money" && /^\d+$/.test(v)) return "$" + Number(v).toLocaleString("en-US");
  return v;
}

function getPath(obj, path) {
  return String(path).split(".").reduce((o, k) => (o == null ? undefined : o[k]), obj);
}

function fromApi(src, apis) {
  if (!src) return { ok: false };
  const data = apis[src.api];
  if (!data || data.__error) return { ok: false, error: data && data.__error ? data.__error : `no data from ${src.api}` };
  let v = getPath(data, src.field);
  if (v == null) return { ok: false, error: `${src.api} has no ${src.field}` };
  if (src.cents) v = Math.round(Number(v) / 100);
  return { ok: true, value: String(v) };
}

// Approved value for each fact on each page. Live worker prices win over the config value;
// a difference between the two is reported as a funnel note (amber), never silently.
function resolveFacts(funnel, apis = {}) {
  const notes = [];
  const facts = (funnel.facts || []).map((f) => {
    const byPage = {};
    for (const pid of f.pages || []) {
      const cfg = f.value_by_page && f.value_by_page[pid] != null ? f.value_by_page[pid] : f.value;
      const src = (f.source_by_page && f.source_by_page[pid]) || f.source;
      let value = cfg != null ? normValue(f.type, cfg) : null;
      if (src) {
        const r = fromApi(src, apis);
        if (r.ok) {
          const live = normValue(f.type, r.value);
          if (value != null && live !== value) notes.push({ level: "amber", kind: "config", fact: f.id, message: `${f.label}: the worker says ${show(f.type, live)}, the config says ${show(f.type, value)}. Checking pages against the worker's ${show(f.type, live)}.` });
          value = live;
        } else if (value == null) {
          notes.push({ level: "amber", kind: "config", fact: f.id, message: `${f.label}: couldn't read the live value (${r.error}) and the config has none, so this fact wasn't checked.` });
        }
      }
      byPage[pid] = value;
    }
    return { ...f, byPage };
  });
  const links = (funnel.links || []).map((l) => {
    let allowed = (l.allowed || []).map(normUrl);
    if (l.source) {
      const r = fromApi(l.source, apis);
      if (r.ok && !allowed.includes(normUrl(r.value))) {
        notes.push({ level: "amber", kind: "config", fact: l.id, message: `${l.label}: the worker points to ${r.value}, the config allows ${l.allowed.join(", ")}. Checking pages against the worker's link.` });
        allowed = [normUrl(r.value)];
      }
    }
    return { ...l, allowedNorm: allowed };
  });
  dedupe(notes);
  return { facts, links, notes };
}

function dedupe(list) {
  const seen = new Set();
  for (let i = list.length - 1; i >= 0; i--) { const k = list[i].message; if (seen.has(k)) list.splice(i, 1); else seen.add(k); }
}

function normUrl(u) {
  try {
    const x = new URL(u);
    return (x.origin + x.pathname).replace(/\/+$/, "").toLowerCase();
  } catch { return String(u).replace(/[?#].*$/, "").replace(/\/+$/, "").toLowerCase(); }
}

function snippet(flat, index, len) {
  const a = Math.max(0, index - 40), b = Math.min(flat.length, index + len + 40);
  return (a > 0 ? "…" : "") + flat.slice(a, b).trim() + (b < flat.length ? "…" : "");
}

function findAll(flat, pattern, caseSensitive) {
  const re = new RegExp(pattern, caseSensitive ? "g" : "gi");
  const out = [];
  let m;
  while ((m = re.exec(flat))) {
    const groups = m.slice(1).filter((g) => g != null);
    out.push({ raw: groups.length ? groups.join(" ") : m[0], index: m.index, len: m[0].length });
    if (m[0].length === 0) re.lastIndex++;
  }
  return out;
}

// Checks one page. page = { id, label }, content = { text, links }.
function checkPage(funnel, resolved, page, content) {
  const problems = [];
  const norm = normalizeText(content.text, funnel.ignore_patterns);
  const flat = flatten(norm);
  const facts = {};

  for (const f of resolved.facts) {
    if (!(f.pages || []).includes(page.id)) continue;
    const approved = f.byPage[page.id];
    const hits = [];
    for (const p of f.patterns || []) for (const h of findAll(flat, p)) hits.push(h);
    // The same spot can match two patterns; count it once.
    const uniq = [...new Map(hits.map((h) => [h.index + ":" + h.raw, h])).values()];
    const found = [...new Set(uniq.map((h) => normValue(f.type, h.raw)))];
    facts[f.id] = { approved, found, count: uniq.length };
    if (approved == null) continue;
    for (const h of uniq) {
      const v = normValue(f.type, h.raw);
      if (v !== approved) {
        problems.push({ level: "red", kind: "fact", fact: f.id, message: `${f.label} reads ${show(f.type, v)}, approved ${show(f.type, approved)}.`, context: snippet(flat, h.index, h.len) });
      }
    }
    if (!uniq.length && (f.required_on || []).includes(page.id)) {
      problems.push({ level: "red", kind: "missing", fact: f.id, message: `${f.label} (${show(f.type, approved)}) isn't on the page.` });
    }
  }

  for (const l of resolved.links) {
    if (!(l.pages || []).includes(page.id)) continue;
    const re = new RegExp(l.match, "i"), ex = l.exclude ? new RegExp(l.exclude, "i") : null;
    const hrefs = [...new Set((content.links || []).filter((h) => /^https?:/i.test(h) && re.test(h) && !(ex && ex.test(h))).map(normUrl))];
    for (const h of hrefs) if (!l.allowedNorm.includes(h)) problems.push({ level: "red", kind: "link", fact: l.id, message: `${l.label} goes to ${h}, approved ${l.allowedNorm.join(" or ")}.` });
    if (!hrefs.length && (l.required_on || []).includes(page.id)) problems.push({ level: "red", kind: "missing", fact: l.id, message: `${l.label} isn't on the page.` });
  }

  for (const b of funnel.banned || []) {
    for (const h of findAll(flat, b.pattern, b.case_sensitive)) {
      problems.push({ level: "red", kind: "banned", message: `Banned copy (${b.why}): "${h.raw}".`, context: snippet(flat, h.index, h.len) });
    }
  }

  return { text: norm, problems, facts };
}

// Blocks that must read the same on every listed page. Drift is amber.
function checkShared(funnel, normTextByPage) {
  const out = {};
  for (const b of funnel.shared_blocks || []) {
    const seen = {};
    for (const pid of b.pages) {
      if (normTextByPage[pid] == null) continue;
      const m = flatten(normTextByPage[pid]).match(new RegExp(b.pattern, "i"));
      seen[pid] = m ? m[0] : null;
    }
    const ids = Object.keys(seen);
    if (ids.length < 2) continue;
    const variants = [...new Set(Object.values(seen))];
    if (variants.length === 1 && variants[0] != null) continue;
    const ref = seen[ids[0]];
    for (const pid of ids) {
      const v = seen[pid];
      if (v == null) (out[pid] ||= []).push({ level: "amber", kind: "shared", fact: b.id, message: `${b.label} is missing here but shown on the other pages.` });
      else if (v !== ref || variants.includes(null)) {
        if (v !== ref) (out[pid] ||= []).push({ level: "amber", kind: "shared", fact: b.id, message: `${b.label} reads differently here than on ${ids[0]}.`, context: v });
      }
    }
  }
  return out;
}

// Line diff against the approved snapshot. Any change since approval is amber.
function diffBaseline(current, baseline, max = 8) {
  const a = new Set(baseline.split("\n")), b = new Set(current.split("\n"));
  const added = [...b].filter((l) => !a.has(l)), removed = [...a].filter((l) => !b.has(l));
  return { added: added.slice(0, max), removed: removed.slice(0, max), addedCount: added.length, removedCount: removed.length };
}

// Which section each line of a page sits in: the last heading above it ("Top of the page" before any).
function sectionsOf(text, headings) {
  const hs = new Set(headings), map = new Map();
  let cur = "Top of the page";
  for (const l of text.split("\n")) { if (hs.has(l)) cur = l; if (!map.has(l)) map.set(l, cur); }
  return map;
}

// A copy change grouped by section: what was there before, what is there now, and where.
// headings: the page's section titles (normalized like the text); baseHeadings: the approved copy's.
function describeChanges(current, baseline, headings = [], baseHeadings = [], maxSections = 6, maxLines = 4) {
  const a = new Set(baseline.split("\n")), b = new Set(current.split("\n"));
  const added = [...b].filter((l) => !a.has(l)), removed = [...a].filter((l) => !b.has(l));
  const cur = sectionsOf(current, headings), old = sectionsOf(baseline, baseHeadings.length ? baseHeadings : headings);
  const by = new Map();
  const get = (w) => by.get(w) || by.set(w, { where: w, added: [], removed: [] }).get(w);
  for (const l of removed) get(old.get(l)).removed.push(l);
  for (const l of added) get(cur.get(l)).added.push(l);
  // Keep page order: sections as they appear on the page now, then any that are gone.
  const order = [...new Set([...cur.values(), ...old.values()])];
  const all = [...by.values()].sort((x, y) => order.indexOf(x.where) - order.indexOf(y.where));
  // The unchanged line just above a section's first change, so the change can be found on the page.
  const curLines = current.split("\n"), baseLines = baseline.split("\n");
  const anchorFor = (x) => {
    const lines = x.added.length ? curLines : baseLines, changed = new Set(x.added.length ? x.added : x.removed);
    const i = lines.findIndex((l) => changed.has(l));
    for (let j = i - 1; j >= 0; j--) if (a.has(lines[j]) && b.has(lines[j])) return lines[j];
    return "";
  };
  return {
    emptyBefore: baseline.split("\n").filter(Boolean).length <= 2,
    sectionCount: all.length,
    sections: all.slice(0, maxSections).map((x) => ({ where: x.where, below: anchorFor(x), before: x.removed.slice(0, maxLines), after: x.added.slice(0, maxLines), beforeCount: x.removed.length, afterCount: x.added.length })),
  };
}

// Short Old / New for the status page and alerts. Where it is on the page stays in "What changed".
function changeSummary(desc, maxSections = 2) {
  const cut = (t, n = 90) => (t.length > n ? t.slice(0, n - 1).trimEnd() + "…" : t);
  if (desc.emptyBefore) return "Old: nothing approved yet (the page was read while it loaded). New: the whole page. Approve it if it's right.";
  // One line swapped for another: show just the part that differs, with a little text around it.
  const focus = (x, y) => {
    let i = 0; while (i < x.length && i < y.length && x[i] === y[i]) i++;
    let j = 0; while (j < x.length - i && j < y.length - i && x[x.length - 1 - j] === y[y.length - 1 - j]) j++;
    const pad = 25, from = Math.max(0, i - pad), pick = (t) => (from ? "…" : "") + t.slice(from, Math.min(t.length, t.length - j + pad)) + (t.length - j + pad < t.length ? "…" : "");
    return [pick(x), pick(y)];
  };
  const q = (lines, count) => (count ? `"${cut(lines[0])}"${count > 1 ? ` (+${count - 1} more)` : ""}` : "nothing");
  const parts = desc.sections.slice(0, maxSections).map((s) => {
    if (s.beforeCount === 1 && s.afterCount === 1 && (s.before[0].length > 90 || s.after[0].length > 90)) {
      const [b, a] = focus(s.before[0], s.after[0]);
      return `Old: "${cut(b, 120)}" New: "${cut(a, 120)}"`;
    }
    return `Old: ${q(s.before, s.beforeCount)} New: ${q(s.after, s.afterCount)}`;
  });
  const more = desc.sectionCount > maxSections ? ` (+${desc.sectionCount - maxSections} more change${desc.sectionCount - maxSections === 1 ? "" : "s"})` : "";
  return parts.join(" · ") + more;
}

// Short version for Slack: one change shows Old/New with the changed words in bold;
// several changes show only how many there are, to check on the page.
function slackSummary(desc, match) {
  if (desc.emptyBefore) return "the whole page is new, approve it if it's right";
  const n = desc.sections.reduce((t, s) => t + Math.max(s.beforeCount, s.afterCount), 0) || 1;
  let text;
  const s = desc.sections[0];
  if (n === 1 && s && s.beforeCount <= 1 && s.afterCount <= 1) {
    const x = s.before[0] || "", y = s.after[0] || "";
    // The part that differs, widened to whole words, in bold, with a little text around it.
    let i = 0; while (i < x.length && i < y.length && x[i] === y[i]) i++;
    let j = 0; while (j < x.length - i && j < y.length - i && x[x.length - 1 - j] === y[y.length - 1 - j]) j++;
    while (i > 0 && /\w/.test(x[i - 1])) i--;
    while (j > 0 && /\w/.test(x[x.length - j]) && /\w/.test(y[y.length - j])) j--;
    const show = (t) => {
      const a = t.slice(0, i), mid = t.slice(i, t.length - j).trim(), b = t.slice(t.length - j);
      const pre = a.length > 30 ? "…" + a.slice(-30).replace(/^\S*\s/, "") : a, post = b.length > 30 ? b.slice(0, 30).replace(/\s\S*$/, "") + "…" : b;
      return `"${pre}${mid ? `*${mid}*` : ""}${post}"`.replace(/\s+\*/g, " *").replace(/\*\s+/g, "* ");
    };
    text = !x ? `New: *"${y.length > 120 ? y.slice(0, 119) + "…" : y}"*` : !y ? `Removed: "${x.length > 120 ? x.slice(0, 119) + "…" : x}"` : `Old: ${show(x)} → New: ${show(y)}`;
  } else text = `*${n} changes to check*`;
  if (match && match.decisions && match.decisions.length) {
    const by = match.decisions.map((d) => `${d.approved_by}'s decision`).filter((v, k, a) => a.indexOf(v) === k).join(" and ");
    const off = (match.uncovered || []).length;
    if (!off) text += ` · all match ${by}${match.signoff ? `, needs ${match.signoff}'s sign-off` : ""}`;
    else if (n > 1) text += ` · ${Math.max(0, n - off) || "some"} match ${by}, ${off} ${off === 1 ? "doesn't" : "don't"}`;
  }
  return text;
}

function hash(s) {
  return require("crypto").createHash("sha256").update(s).digest("hex").slice(0, 16);
}

function statusOf(problems) {
  if (problems.some((p) => p.level === "red")) return "red";
  if (problems.some((p) => p.level === "amber")) return "amber";
  return "green";
}

module.exports = { normalizeText, flatten, normValue, normUrl, resolveFacts, checkPage, checkShared, diffBaseline, describeChanges, changeSummary, slackSummary, hash, statusOf, show };
