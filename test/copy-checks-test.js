// Unit tests for the funnel copy checks. No browser and no network: they run on page text
// saved from the live UCL pages on Dec 14, 2026 (test/fixtures/ucl-dec26).
"use strict";
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");
const C = require("../copy/checks");
const { fromMarkdown } = require("../copy/extract");
const { slackMessages, withUtm } = require("../copy-monitor");
const T = require("../copy/tracking");
const { buildGrid } = require("../copy/grid");

const ROOT = path.join(__dirname, "..");
const FIX = path.join(__dirname, "fixtures", "ucl-dec26");
// The fixtures are the Dec 14 pages, when doors closed Dec 17. UCL reopened Dec 18 with no end
// date, so these tests run on a copy of the config with the Dec 17 close put back.
const LIVE_FUNNEL = JSON.parse(fs.readFileSync(path.join(ROOT, "funnels", "ucl-dec26.json"), "utf8"));
const DEC14_CLOSE = {
  id: "cart_close", label: "Cart close date", type: "date", value: "Dec 17",
  patterns: ["(?:by|until|before|close|after) (Dec(?:ember)? \\d{1,2})\\b(?!,? 20\\d\\d)"],
  pages: ["sales", "checkout"], required_on: ["sales", "checkout"],
};
const funnel = { ...LIVE_FUNNEL, facts: LIVE_FUNNEL.facts.map((f) => (f.id === "cart_close" ? DEC14_CLOSE : f)) };
const DEC14_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "copy-funnels-dec14-"));
fs.cpSync(path.join(ROOT, "funnels"), DEC14_DIR, { recursive: true });
fs.writeFileSync(path.join(DEC14_DIR, "ucl-dec26.json"), JSON.stringify(funnel, null, 2));
process.env.FUNNELS_DIR = DEC14_DIR;
const apis = {
  quote: JSON.parse(fs.readFileSync(path.join(FIX, "api-quote.json"), "utf8")),
  quote_alumni: JSON.parse(fs.readFileSync(path.join(FIX, "api-quote_alumni.json"), "utf8")),
};
const md = (id) => fs.readFileSync(path.join(FIX, `${id}.md`), "utf8");
const page = (id) => funnel.pages.find((p) => p.id === id);
const resolved = C.resolveFacts(funnel, apis);
const run = (id, text) => C.checkPage(funnel, resolved, page(id), fromMarkdown(text == null ? md(id) : text));
const reds = (r) => r.problems.filter((p) => p.level === "red");

let passed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { console.error(`  ✗ ${name}\n    ${e.message}`); process.exitCode = 1; }
}

const pending = [];
function atest(name, fn) {
  pending.push(Promise.resolve().then(fn).then(() => { passed++; console.log(`  ✓ ${name}`); }, (e) => { console.error(`  ✗ ${name}\n    ${e.message}`); process.exitCode = 1; }));
}

console.log("copy checks");

test("all four live UCL pages are green", () => {
  assert.deepStrictEqual(resolved.notes, []);
  for (const p of funnel.pages) assert.deepStrictEqual(reds(run(p.id)).map((x) => x.message), [], p.id);
});

test("every required fact is found on the live pages", () => {
  for (const f of funnel.facts) for (const pid of f.required_on) assert.ok(run(pid).facts[f.id].count > 0, `${f.id} on ${pid}`);
});

test("the legacy $1,500 monthly fee in the terms is not read as a contradiction", () => {
  assert.ok(md("terms").includes("US $1,500.00"));
  assert.deepStrictEqual(run("terms").facts.monthly_fee.found, ["1997"]);
});

test("A2A teammate $1,500 and ticket $2,500 on the sales page are not read as fees", () => {
  const r = run("sales");
  assert.deepStrictEqual(r.facts.monthly_fee.found, ["1997"]);
  assert.deepStrictEqual(r.facts.seat_fee.found, ["500"]);
});

test("a wrong monthly price on the sales page is red, with context", () => {
  const r = run("sales", md("sales").replace("$1,997 per month", "$1,797 per month"));
  const x = reds(r);
  assert.strictEqual(x.length, 1);
  assert.match(x[0].message, /Monthly fee reads \$1,797, approved \$1,997/);
  assert.match(x[0].context, /1,797 per month/);
});

test("a wrong seat price on one checkout is red there, and the shared seat block shows drift", () => {
  const changed = md("checkout").replace("Add team seats: $500/month each", "Add team seats: $600/month each");
  const r = run("checkout", changed);
  assert.ok(reds(r).some((x) => /Team seat price reads \$600/.test(x.message)));
  const shared = C.checkShared(funnel, { checkout: r.text, alumni: run("alumni").text });
  assert.ok(shared.alumni && shared.alumni[0].level === "amber");
});

test("a wrong cart close date is red", () => {
  const r = run("checkout", md("checkout").replace("join by Dec 17 skip", "join by Dec 18 skip"));
  assert.ok(reds(r).some((x) => /Cart close date reads Dec 18, approved Dec 17/.test(x.message)));
});

test("live config: UCL has no end date, so the fee-waiver date and the video chapter are not a close date", () => {
  const lr = C.resolveFacts(LIVE_FUNNEL, apis);
  const lrun = (id, text) => C.checkPage(LIVE_FUNNEL, lr, page(id), fromMarkdown(text));
  const sales = "29:54Doors close Dec 17\nJoin before December 17 and we waive the $5,997 activation fee.";
  const r = lrun("sales", sales);
  assert.ok(!r.problems.some((x) => x.fact === "cart_close"), JSON.stringify(r.problems));
  const co = lrun("checkout", md("checkout"));
  assert.ok(!co.problems.some((x) => x.fact === "cart_close"));
});

test("live config: a page that names a new close date is red", () => {
  const lr = C.resolveFacts(LIVE_FUNNEL, apis);
  const r = C.checkPage(LIVE_FUNNEL, lr, page("sales"), fromMarkdown("Doors close January 5. Join now."));
  assert.ok(reds(r).some((x) => /Cart close date reads Jan 5, approved No end date/.test(x.message)), JSON.stringify(r.problems));
});

test("Slack copy alert: one change bolds the changed words, several just give a count", () => {
  const one = { emptyBefore: false, sectionCount: 1, sections: [{ before: ["The same card is charged on January 9."], after: ["The same card is charged on January 30."], beforeCount: 1, afterCount: 1 }] };
  assert.strictEqual(C.slackSummary(one, null), 'Old: "The same card is charged on January *9*." → New: "The same card is charged on January *30*."');
  const many = { emptyBefore: false, sectionCount: 2, sections: [{ beforeCount: 4, afterCount: 5, before: [], after: [] }, { beforeCount: 1, afterCount: 1, before: [], after: [] }] };
  assert.strictEqual(C.slackSummary(many, { decisions: [{ approved_by: "Lex" }], uncovered: ["x"] }), "*6 changes to check* · 5 match Lex's decision, 1 doesn't");
});

test("a missing fact is red", () => {
  const r = run("terms", md("terms").replace(/six \(6\) months/g, "the agreed period"));
  assert.ok(reds(r).some((x) => x.kind === "missing" && x.fact === "minimum_term"));
});

test("a terms link to an old terms page is red", () => {
  const r = run("checkout", md("checkout").replace(/ucl-dec-2026-terms/g, "ucl-terms-old"));
  assert.ok(reds(r).some((x) => x.kind === "link" && /ucl-terms-old/.test(x.message)));
});

test("the SMS terms link is not checked as the terms link", () => {
  assert.ok(md("checkout").includes("sms-terms"));
  assert.ok(!reds(run("checkout")).some((x) => x.kind === "link"));
});

test("a buy button pointing somewhere else is red", () => {
  const r = run("sales", md("sales").replace(/ucl-dec-2026-checkout/g, "ucl-checkout-test"));
  assert.ok(reds(r).some((x) => x.fact === "buy_link"));
});

test("banned copy and unfilled merge fields are red", () => {
  const r = run("sales", md("sales").replace("Doors close December 17", "Hi {{contact.first_name}}, doors close December 17. TODO"));
  const kinds = reds(r).filter((x) => x.kind === "banned").map((x) => x.message);
  assert.strictEqual(kinds.length, 2, kinds.join(" / "));
});

test("the live worker price wins over the config, with an amber note", () => {
  const r = C.resolveFacts(funnel, { ...apis, quote: { ...apis.quote, base_cents: 249700 } });
  assert.ok(r.notes.some((n) => n.level === "amber" && /worker says \$2,497/.test(n.message)));
  const x = C.checkPage(funnel, r, page("sales"), fromMarkdown(md("sales")));
  assert.ok(reds(x).some((p) => /Monthly fee reads \$1,997, approved \$2,497/.test(p.message)));
});

test("when the worker can't be reached the config value is used", () => {
  const r = C.resolveFacts(funnel, { quote: { __error: "HTTP 503" }, quote_alumni: { __error: "HTTP 503" } });
  assert.deepStrictEqual(r.notes, []);
  assert.strictEqual(r.facts.find((f) => f.id === "monthly_fee").byPage.sales, "1997");
});

test("the alumni due-today difference is declared, so it is not flagged", () => {
  assert.deepStrictEqual(run("checkout").facts.due_today.found, ["1997"]);
  assert.deepStrictEqual(run("alumni").facts.due_today.found, ["7994"]);
});

test("the countdown timer is ignored, so it never reads as a change", () => {
  const a = run("sales").text, b = run("sales", md("sales").replace("3d 16h 4m 55s", "0d 2h 1m 9s")).text;
  assert.strictEqual(C.hash(a), C.hash(b));
});

test("normalizing values", () => {
  assert.strictEqual(C.normValue("money", "$1,997.00"), "1997");
  assert.strictEqual(C.normValue("date", "December 17"), "Dec 17");
  assert.strictEqual(C.normValue("date", "December 1, 2026"), "Dec 1, 2026");
  assert.strictEqual(C.normValue("text", "December 8 to 17"), "Dec 8 to 17");
  assert.strictEqual(C.normUrl("https://Go.example.co/terms/?utm=x#top"), "https://go.example.co/terms");
});

test("diff against the approved copy lists added and removed lines", () => {
  const d = C.diffBaseline("a\nb\nc", "a\nb\nd");
  assert.deepStrictEqual([d.added, d.removed], [["c"], ["d"]]);
});


console.log("tracking checks");
const fx = (id) => JSON.parse(fs.readFileSync(path.join(FIX, `tracking-${id}.json`), "utf8"));
const tag = (id, seen) => T.checkTag(id, seen);

test("all five tags pass on the sample sales page, UTMs kept", () => {
  const r = T.checkTracking(funnel, "sales", fx("sales"));
  assert.deepStrictEqual(r.map((x) => [x.id, x.status]), [["meta_pixel", "ok"], ["ga4", "ok"], ["google_ads", "ok"], ["hotjar", "ok"], ["lp_tracker", "ok"], ["utm", "ok"]]);
  assert.ok(!T.checkTracking(funnel, "terms", fx("terms")).some((x) => x.id === "lp_tracker" || x.id === "utm"), "LP tracker and UTMs are sales page only");
});

test("a tag that is missing is bad, installed-but-silent is a warning", () => {
  assert.strictEqual(tag("google_ads", { html: "", requests: [] }).status, "bad");
  assert.strictEqual(tag("google_ads", { html: "AW-18513489024", requests: [] }).text, "Didn't load");
  assert.strictEqual(tag("google_ads", { html: "AW-18513489024", requests: ["https://www.googletagmanager.com/gtag/js?id=AW-18513489024"] }).text, "No hit");
  assert.strictEqual(tag("hotjar", { html: "", requests: ["https://t.contentsquare.net/uxa/030939f718551.js"] }).status, "ok");
});

test("a Pixel that fires PageView twice is flagged as installed twice", () => {
  const pv = "https://www.facebook.com/tr/?id=606736752092994&ev=PageView";
  const r = tag("meta_pixel", { html: "", requests: [pv, pv + "&x=2"] });
  assert.strictEqual(r.status, "warn");
  assert.match(r.detail, /installed twice/);
});

test("a Pixel hit sent as a multipart POST counts", () => {
  const body = '------B\r\nContent-Disposition: form-data; name="id"\r\n\r\n606736752092994\r\n------B\r\nContent-Disposition: form-data; name="ev"\r\n\r\nPageView\r\n------B--';
  assert.strictEqual(T.bodyPairs(body), "id=606736752092994&ev=PageView");
  const r = tag("meta_pixel", { html: "", requests: ["https://connect.facebook.net/en_US/fbevents.js", `https://www.facebook.com/tr/ #post ${T.bodyPairs(body)}`] });
  assert.deepStrictEqual([r.status, r.text], ["ok", "Fires"]);
});

test("another site's Pixel or GA4 doesn't count", () => {
  assert.strictEqual(tag("meta_pixel", { html: "", requests: ["https://www.facebook.com/tr/?id=111&ev=PageView"] }).status, "bad");
  assert.strictEqual(tag("ga4", { html: "", requests: ["https://region1.google-analytics.com/g/collect?tid=G-OTHER"] }).status, "bad");
});

test("UTMs: dropped is bad, added on click counts as kept", () => {
  const utm = funnel.tracking.utm;
  assert.strictEqual(T.checkUtm(utm, { links: ["https://go.theuncommonbusiness.co/ucl-dec-2026-checkout"] }).status, "bad");
  assert.strictEqual(T.checkUtm(utm, { links: ["https://go.theuncommonbusiness.co/ucl-dec-2026-checkout"], navigations: [withUtm("https://go.theuncommonbusiness.co/ucl-dec-2026-checkout", utm.params)] }).status, "ok");
  assert.strictEqual(T.checkUtm(utm, { links: [] }).text, "No buy link");
});

test("tracking hits are aborted, scripts and the page itself load", () => {
  const r = T.trackingRoute;
  assert.strictEqual(r("https://www.facebook.com/tr/?id=606736752092994&ev=PageView", "image", "GET"), "abort");
  assert.strictEqual(r("https://region1.google-analytics.com/g/collect?tid=G-6YMW6C4F9S", "ping", "POST"), "abort");
  assert.strictEqual(r("https://www.google.com/pagead/1p-user-list/18513489024/", "image", "GET"), "abort");
  assert.strictEqual(r("https://c.contentsquare.net/pageview", "xhr", "POST"), "abort");
  assert.strictEqual(r("https://x.workers.dev/track", "fetch", "POST"), "abort");
  assert.strictEqual(r("https://x.workers.dev/api/ucl/contact", "fetch", "POST"), "abort");
  assert.strictEqual(r("https://connect.facebook.net/en_US/fbevents.js", "script", "GET"), "allow");
  assert.strictEqual(r("https://www.googletagmanager.com/gtm.js?id=GTM-WCWN26BD", "script", "GET"), "allow");
  assert.strictEqual(r("https://x.workers.dev/track.js", "script", "GET"), "allow");
  assert.strictEqual(r("https://theuncommonleader.co/ucl", "document", "GET"), "allow");
  assert.strictEqual(r("https://x.workers.dev/api/ucl/quote?seats=0", "fetch", "GET"), "allow");
});

console.log("grid");

test("the grid has one column per page and a row per check, grouped", () => {
  const rows = funnel.pages.map((p) => {
    const r = run(p.id);
    return { id: p.id, label: p.label, url: p.url, problems: r.problems, facts: r.facts, tracking: T.checkTracking(funnel, p.id, fx(p.id)) };
  });
  const g = buildGrid(funnel, rows);
  assert.deepStrictEqual(g.pages.map((p) => p.id), ["sales", "checkout", "alumni", "terms"]);
  assert.deepStrictEqual(g.groups.map((x) => x.label), ["Prices and dates", "Links", "Tracking", "Copy"]);
  const fee = g.groups[0].rows.find((r) => r.id === "monthly_fee");
  assert.deepStrictEqual(Object.keys(fee.cells), ["sales", "checkout", "alumni", "terms"]);
  assert.strictEqual(fee.cells.sales.s, "ok");
  assert.strictEqual(fee.cells.sales.t, "$1,997");
  assert.strictEqual(g.counts.bad, 0);
  const lp = g.groups[2].rows.find((r) => r.id === "lp_tracker").cells.terms;
  assert.strictEqual(lp.s, "na", "a check that isn't needed on a page says so");
  assert.strictEqual(lp.t, "Not needed");
  assert.match(lp.d, /landing pages/);
  assert.strictEqual(g.groups[1].rows.find((r) => r.id === "terms_link").cells.terms.d, "This is the terms page itself.");
  for (const grp of g.groups) for (const r of grp.rows) assert.deepStrictEqual(Object.keys(r.cells).sort(), ["alumni", "checkout", "sales", "terms"], "no blank spots: " + r.id);
  assert.strictEqual(g.counts.ok + g.counts.warn + g.counts.bad + g.counts.none, 70); // 66 checks + text-blending on 4 pages
});

test("a wrong price and a missing tag show as bad cells", () => {
  const rows = funnel.pages.map((p) => {
    const r = run(p.id, p.id === "sales" ? md("sales").replace("$1,997 per month", "$1,797 per month") : null);
    const seen = fx(p.id);
    if (p.id === "terms") seen.requests = seen.requests.filter((u) => !/18513489024/.test(u)), seen.html = "";
    return { id: p.id, label: p.label, url: p.url, problems: r.problems, facts: r.facts, tracking: T.checkTracking(funnel, p.id, seen) };
  });
  const g = buildGrid(funnel, rows);
  const fee = g.groups[0].rows.find((r) => r.id === "monthly_fee").cells.sales;
  assert.strictEqual(fee.s, "bad");
  assert.strictEqual(fee.t, "$1,797");
  const ads = g.groups[2].rows.find((r) => r.id === "google_ads").cells.terms;
  assert.deepStrictEqual([ads.s, ads.t], ["bad", "Missing"]);
});

console.log("text that blends into the background");
{
  const R = require("../copy/readability");
  const zlib = require("zlib");
  // A 200x100 RGB picture: dark green top half (#23392f), light bottom half (#fdfff2).
  const png = (() => {
    const w = 200, h = 100, rows = [];
    for (let y = 0; y < h; y++) {
      const row = Buffer.alloc(1 + w * 3);
      for (let x = 0; x < w; x++) row.set(y < 50 ? [0x23, 0x39, 0x2f] : [0xfd, 0xff, 0xf2], 1 + x * 3);
      row[0] = y % 2 ? 2 : 0; // mix filters: "up" filter on odd rows
      if (row[0] === 2 && y !== 50) for (let i = 1; i < row.length; i++) row[i] = 0; // same as the row above
      rows.push(row);
    }
    const chunk = (type, data) => { const b = Buffer.alloc(12 + data.length); b.writeUInt32BE(data.length, 0); b.write(type, 4, "ascii"); data.copy(b, 8); return b; };
    const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
    return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(Buffer.concat(rows))), chunk("IEND", Buffer.alloc(0))]);
  })();
  test("the PNG reader reads both halves", () => {
    const img = R.decodePng(png);
    assert.deepStrictEqual([img.width, img.height, img.px[0], img.px[(70 * 200) * 3 + 1]], [200, 100, 0x23, 0xff]);
  });
  test("dark text on the dark hero is flagged; light text there and dark text on light are not", () => {
    const items = [
      { text: "Lead with AI", tag: "h1", color: "rgb(25, 37, 32)", box: { x: 10, y: 5, w: 150, h: 30 } },
      { text: "Secure my seat", tag: "a", color: "rgb(240, 254, 145)", box: { x: 10, y: 10, w: 100, h: 20 } },
      { text: "Build alongside leaders", tag: "p", color: "rgb(25, 37, 32)", box: { x: 10, y: 60, w: 150, h: 30 } },
      { text: "Faded caption", tag: "p", color: "rgba(25, 37, 32, 0.05)", box: { x: 10, y: 60, w: 150, h: 30 } },
    ];
    const r = R.findBlended(items, png);
    assert.strictEqual(r.checked, 4);
    assert.deepStrictEqual(r.blended.map((b) => b.text), ["Lead with AI", "Faded caption"]);
    assert.ok(r.blended[0].ratio < R.BLEND && r.blended[0].background === "#23392f");
  });
  test("blended text is red in the grid, with the text named", () => {
    const f = { id: "x", label: "X", pages: [{ id: "a", label: "A", url: "https://example.com/a" }] };
    const row = { id: "a", label: "A", url: "https://example.com/a", readability: { checked: 3 }, problems: [{ level: "red", kind: "blend", message: '"Lead with AI" blends into the background.' }] };
    const g = buildGrid(f, [row]);
    const cell = g.groups.flatMap((x) => x.rows).find((x) => x.id === "readable").cells.a;
    assert.strictEqual(cell.s, "bad");
    assert.ok(cell.d.includes("Lead with AI"));
  });
}

console.log("copy monitor (end to end on fixtures)");

// UCL enrollment closed Dec 17, so runs are pinned to Dec 10 (open) unless a test says otherwise.
function runMonitor(stateDir, extra = [], fixtures = path.join(__dirname, "fixtures"), at = "2026-12-10T15:00:00Z") {
  return execFileSync(process.execPath, [path.join(ROOT, "copy-monitor.js"), "--state", stateDir, "--from-fixtures", fixtures, "--funnel", "ucl-dec26", ...extra], { encoding: "utf8", env: { ...process.env, COPY_SLACK_WEBHOOK_URL: "", MONITOR_NOW: at } });
}

test("after enrollment closes: anything still selling is red, pages taken down count as closed", () => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), "copy-state-"));
  const fx = fs.mkdtempSync(path.join(os.tmpdir(), "copy-fx-"));
  fs.cpSync(path.join(__dirname, "fixtures"), fx, { recursive: true });
  const AFTER = "2026-12-19T15:00:00Z";
  // UCL reopened Dec 18 with no end date, so give this test its own copy of the config with the Dec 17 close.
  const fdir = fs.mkdtempSync(path.join(os.tmpdir(), "copy-funnels-"));
  fs.cpSync(DEC14_DIR, fdir, { recursive: true });
  const fpath = path.join(fdir, "ucl-dec26.json");
  fs.writeFileSync(fpath, JSON.stringify({ ...JSON.parse(fs.readFileSync(fpath, "utf8")), closes_at: "2026-12-17T23:59:00-06:00" }, null, 2));
  process.env.FUNNELS_DIR = fdir;
  try {
  runMonitor(state, [], fx);
  // Closed, but the checkouts still load and the sales page still has the buy button.
  let out = runMonitor(state, [], fx, AFTER);
  assert.match(out, /Buy button target is still on the page, though enrollment closed Dec 17/);
  assert.match(out, /Checkout: red/);
  assert.match(out, /The page still loads, though enrollment closed Dec 17/);
  // Close done right: checkouts down, the sales page now points to the waitlist.
  for (const p of ["checkout", "alumni"]) { fs.rmSync(path.join(fx, "ucl-dec26", `${p}.md`)); fs.rmSync(path.join(fx, "ucl-dec26", `tracking-${p}.json`)); }
  const f = path.join(fx, "ucl-dec26", "sales.md");
  fs.writeFileSync(f, fs.readFileSync(f, "utf8").replace(/https:\/\/go\.theuncommonbusiness\.co\/ucl-[a-z0-9-]*checkout[^)\s]*/g, "https://go.theuncommonbusiness.co/a2a-waitlist-form").replace("Earn your seat through A2A", "Join the spring waitlist"));
  out = runMonitor(state, [], fx, AFTER);
  assert.match(out, /Checkout: green/);
  assert.match(out, /Alumni checkout: green/);
  assert.doesNotMatch(out, /Old: .* New: /, "the closed sales page gets its own snapshot");
  const st = JSON.parse(fs.readFileSync(path.join(state, "copy-status.json"), "utf8")).funnels[0];
  assert.strictEqual(st.closed.state, "closed");
  assert.strictEqual(st.status, "green", JSON.stringify(st.pages.map((p) => [p.id, p.problems])));
  const cells = st.grid.groups.flatMap((g) => g.rows.map((r) => [g.label, r.id, r.cells]));
  const cell = (rid, pid) => cells.find((x) => x[1] === rid)[2][pid];
  assert.deepStrictEqual([cell("loads", "checkout").s, cell("loads", "checkout").t], ["ok", "Closed"]);
  assert.strictEqual(cell("monthly_fee", "sales").t, "Closed");
  assert.deepStrictEqual([cell("buy_link", "sales").s, cell("buy_link", "sales").t], ["ok", "Gone"]);
  assert.ok(Object.values(st.grid.counts).length && !st.grid.counts.bad);
  const base = JSON.parse(fs.readFileSync(path.join(state, "copy-baselines.json"), "utf8"))["ucl-dec26"];
  assert.ok(base["sales@closed"] && base.sales.approvedAt < base["sales@closed"].approvedAt);
  // A later change to the closed page is still caught.
  fs.writeFileSync(f, fs.readFileSync(f, "utf8").replace("Join the spring waitlist", "Join the summer waitlist"));
  assert.match(runMonitor(state, [], fx, AFTER), /Old: .* New: /);
  } finally { process.env.FUNNELS_DIR = DEC14_DIR; }
});

test("first run takes a baseline, a copy change turns amber, approval clears it", () => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), "copy-state-"));
  const fx = fs.mkdtempSync(path.join(os.tmpdir(), "copy-fx-"));
  fs.cpSync(path.join(__dirname, "fixtures"), fx, { recursive: true });
  let out = runMonitor(state, [], fx);
  assert.match(out, /Sales page: green \(baseline taken\)/);
  assert.doesNotMatch(out, /\[slack disabled\]/);
  const g0 = JSON.parse(fs.readFileSync(path.join(state, "copy-status.json"), "utf8")).funnels[0].grid;
  assert.ok(g0 && g0.groups.some((x) => x.label === "Tracking"), "status file carries the grid");
  assert.strictEqual(g0.counts.bad, 0);

  const f = path.join(fx, "ucl-dec26", "sales.md");
  fs.writeFileSync(f, fs.readFileSync(f, "utf8").replace("Earn your seat through A2A", "Earn your place through A2A"));
  out = runMonitor(state, [], fx);
  assert.match(out, /Sales page: amber/);
  assert.match(out, /Old: .* New: /);
  const st = JSON.parse(fs.readFileSync(path.join(state, "copy-status.json"), "utf8"));
  const sales = st.funnels[0].pages.find((p) => p.id === "sales");
  assert.ok(sales.diff.added.some((l) => l.includes("Earn your place")));

  out = runMonitor(state, ["--approve", "ucl-dec26:sales", "--approved-by", "Frederick + Nick"], fx);
  assert.match(out, /Sales page: green \(baseline approved\)/);
  const base = JSON.parse(fs.readFileSync(path.join(state, "copy-baselines.json"), "utf8"));
  assert.strictEqual(base["ucl-dec26"].sales.approvedBy, "Frederick + Nick");

  fs.writeFileSync(f, fs.readFileSync(f, "utf8").replace("$1,997 per month", "$1,797 per month"));
  out = runMonitor(state, [], fx);
  assert.match(out, /Sales page: red/);
  assert.match(out, /\[slack disabled\] :red_circle: \*UCL Dec '26 · Sales page\*/);
  out = runMonitor(state, [], fx);
  assert.doesNotMatch(out, /\[slack disabled\]/, "a page that stays red with the same reasons doesn't alert again");
});

test("--every skips a run while the last copy check is fresh", () => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), "copy-state-"));
  runMonitor(state);
  assert.match(runMonitor(state, ["--every", "55"]), /Skipping/);
});

test("Slack: red alerts once, amber never, recovery once", () => {
  const pg = (status, msgs = []) => ({ id: "sales", label: "Sales page", url: "https://x", status, problems: msgs.map((m) => ({ level: status === "red" ? "red" : "amber", message: m })) });
  const st = (p) => ({ funnels: [{ id: "f", label: "F", pages: [p] }] });
  assert.strictEqual(slackMessages(st(pg("green")), st(pg("amber", ["changed"]))).length, 0);
  assert.strictEqual(slackMessages(st(pg("amber")), st(pg("red", ["a"]))).length, 1);
  assert.strictEqual(slackMessages(st(pg("red", ["a"])), st(pg("red", ["a"]))).length, 0);
  assert.strictEqual(slackMessages(st(pg("red", ["a"])), st(pg("red", ["a", "b"]))).length, 1);
  assert.match(slackMessages(st(pg("red", ["a"])), st(pg("green")))[0], /again/);
});

test("a page that won't load is red", () => {
  const fx = fs.mkdtempSync(path.join(os.tmpdir(), "copy-fx-"));
  fs.cpSync(path.join(__dirname, "fixtures"), fx, { recursive: true });
  fs.rmSync(path.join(fx, "ucl-dec26", "terms.md"));
  const out = runMonitor(fs.mkdtempSync(path.join(os.tmpdir(), "copy-state-")), [], fx);
  assert.match(out, /Terms: red/);
  assert.match(out, /Page didn't load/);
});

test("every funnel config is valid and its grid has no blank spot", () => {
  const dir = path.join(ROOT, "funnels");
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".json"));
  assert.ok(files.length >= 9, "all active funnels are configured");
  const { buildGrid } = require("../copy/grid");
  for (const file of files) {
    const f = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));
    assert.strictEqual(file, `${f.id}.json`, `${file}: id matches the file name`);
    const ids = f.pages.map((p) => p.id);
    assert.strictEqual(new Set(ids).size, ids.length, `${f.id}: page ids are unique`);
    for (const p of f.pages) assert.match(p.url, /^https:\/\//, `${f.id}/${p.id}: https url`);
    for (const x of [...(f.facts || []), ...(f.links || [])]) for (const pid of [...(x.pages || []), ...(x.required_on || [])]) assert.ok(ids.includes(pid), `${f.id}/${x.id}: page ${pid} exists`);
    for (const re of [...(f.ignore_patterns || []), ...(f.links || []).map((l) => l.match), ...(f.banned || []).map((b) => b.pattern)]) new RegExp(re);
    const rows = f.pages.map((p) => ({ id: p.id, label: p.label, url: p.url, problems: [], facts: {}, tracking: [] }));
    const g = buildGrid(f, rows);
    for (const grp of g.groups) { assert.ok(grp.rows.length, `${f.id}: no empty group (${grp.label})`); for (const r of grp.rows) for (const p of f.pages) assert.ok(r.cells[p.id], `${f.id}: ${r.label} has a cell for ${p.label}`); }
  }
});

// ------------------------------------------------------------------ Slack decisions
const SD = require("../copy/slack-decisions");
function fakeSlack(history, replies) {
  const calls = [];
  const fetchImpl = async (url) => {
    const u = new URL(url); calls.push(u.pathname.split("/").pop() + " " + u.searchParams.get("channel") + " " + (u.searchParams.get("oldest") || ""));
    const ch = u.searchParams.get("channel");
    const body = u.pathname.endsWith("conversations.history") ? { ok: true, messages: (history[ch] || []).filter((m) => Number(m.ts) > Number(u.searchParams.get("oldest"))) }
      : { ok: true, messages: (replies[`${ch}:${u.searchParams.get("ts")}`] || []).filter((m) => Number(m.ts) >= Number(u.searchParams.get("oldest"))) };
    return { status: 200, headers: { get: () => null }, json: async () => body };
  };
  return { fetchImpl, calls };
}
const T0 = Date.parse("2026-12-18T11:00:00Z") / 1000;

atest("Slack check without a token says not connected and reads nothing", async () => {
  const r = await SD.scanSlack({ token: "", state: null, nowIso: "2026-12-18T11:00:00Z" });
  assert.strictEqual(r.connected, false);
});

atest("Slack check flags a watched author naming a funnel and a change, with a link and no text", async () => {
  const { fetchImpl } = fakeSlack({ C0BV40LU0QZ: [
    { ts: `${T0 - 3600}.000100`, user: "U0A8CE2HH8V", text: "CalChat FAQ: change Jan 9 to Jan 30" },
    { ts: `${T0 - 3500}.000100`, user: "U0SOMEONE", text: "CalChat price $497" },
    { ts: `${T0 - 3400}.000100`, user: "U0A644AJM2L", text: "lunch at noon" },
  ] }, {});
  const r = await SD.scanSlack({ token: "x", state: { checkpoint: T0 - 7200 }, nowIso: new Date(T0 * 1000).toISOString(), fetchImpl });
  assert.strictEqual(r.found, 1);
  const i = r.state.open[0];
  assert.deepStrictEqual(i.funnels, ["calchat"]);
  assert.strictEqual(i.authorName, "Nick Muscolino");
  assert.strictEqual(i.link, `https://theuncommonbusiness.slack.com/archives/C0BV40LU0QZ/p${T0 - 3600}000100`);
  assert.ok(!JSON.stringify(r.state).includes("Jan 30"), "message text is never stored");
  assert.strictEqual(r.state.checkpoint, T0);
});

atest("Slack check reads only after the checkpoint and catches a reply in a funnel thread", async () => {
  const parent = `${T0 - 86400 * 2}.000100`;
  const { fetchImpl, calls } = fakeSlack({ C0ALB4UTMJ6: [] }, { [`C0ALB4UTMJ6:${parent}`]: [
    { ts: parent, user: "U0A644AJM2L", text: "CalChat debrief" },
    { ts: `${T0 - 600}.000200`, user: "U0A644AJM2L", text: "It extends to Jan 29!!" },
  ] });
  const state = { checkpoint: T0 - 3600, threads: { [`C0ALB4UTMJ6:${parent}`]: { funnels: ["calchat"], until: T0 + 86400 } }, open: [] };
  const r = await SD.scanSlack({ token: "x", state, nowIso: new Date(T0 * 1000).toISOString(), fetchImpl });
  assert.ok(calls.filter((c) => c.startsWith("conversations.history")).every((c) => c.endsWith(String(T0 - 3600))), "history reads from the checkpoint");
  assert.strictEqual(r.found, 1);
  assert.ok(r.state.open[0].reply);
  assert.match(r.state.open[0].link, /\?thread_ts=/);
});

test("a Slack item already in the decisions list is not shown as new", () => {
  const state = { open: [{ key: "C0ALB4UTMJ6:1797468156.208769", funnels: ["calchat"], at: "2026-12-16T19:00:00Z", link: "https://theuncommonbusiness.slack.com/archives/C0ALB4UTMJ6/p1797468156208769" },
    { key: "C0BV40LU0QZ:1797587575.960539", funnels: ["calchat"], at: "2026-12-18T09:52:00Z", link: "https://theuncommonbusiness.slack.com/archives/C0BV40LU0QZ/p1797587575960539" }] };
  assert.deepStrictEqual(SD.openFor("calchat", state).map((i) => i.key), ["C0BV40LU0QZ:1797587575.960539"]);
});

test("CalChat date changes match Lex's Dec 16 decision; terms still need Nicholas", () => {
  const m = SD.matchDecisions("calchat", "welcome", { added: ["2January 30, 2027. Your founder's price starts"], removed: ["2January 9, 2027. Your founder's price starts"], addedCount: 1, removedCount: 1 });
  assert.ok(m.covered); assert.strictEqual(m.signoff, "");
  const t = SD.matchDecisions("calchat", "terms", { added: ["through January 29, 2027"], removed: ["through January 8, 2027"], addedCount: 1, removedCount: 1 });
  assert.ok(t.covered); assert.strictEqual(t.signoff, "Nicholas Hunley");
});

test("a copy change no decision covers stays a change to look at", () => {
  const m = SD.matchDecisions("calchat", "sales", { added: ["Now $397"], removed: ["Now $497"], addedCount: 1, removedCount: 1 });
  assert.ok(!m.covered); assert.strictEqual(m.uncovered.length, 2);
});

Promise.all(pending).then(() => console.log(`\n${passed} copy tests passed${process.exitCode ? ", some FAILED" : ""}.`));

test("a copy change says where it is and what it was before", () => {
  const C = require("../copy/checks");
  const base = "Hero title\nBuy now for $500\nFAQ\nCan I cancel?\nYes, anytime.";
  const cur = "Hero title\nBuy now for $600\nFAQ\nCan I cancel?\nYes, within 14 days.";
  const d = C.describeChanges(cur, base, ["Hero title", "FAQ"], ["Hero title", "FAQ"]);
  assert.strictEqual(d.sectionCount, 2);
  assert.deepStrictEqual(d.sections.map((s) => s.where), ["Hero title", "FAQ"]);
  const msg = C.changeSummary(d);
  assert.match(msg, /Old: "Buy now for \$500" New: "Buy now for \$600"/);
  assert.match(msg, /Old: "Yes, anytime\." New: "Yes, within 14 days\."/);
  assert.deepStrictEqual(d.sections.map((s) => s.below), ["Hero title", "Can I cancel?"]);
  // An empty approved copy (page read while it moved on) is called out, not listed line by line.
  assert.match(C.changeSummary(C.describeChanges(cur, "", [], [])), /nothing approved yet/);
});
