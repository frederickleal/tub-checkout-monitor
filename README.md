# TUB Checkout Monitor

Every 15 minutes, a real headless Chrome opens **every live Whop checkout** and only calls it healthy when
**Whop's payment fields have actually rendered** — the thing a buyer has to see before they can pay.

Built after 16 Sep 2026, when every checkout page returned HTTP 200 all day while the payment form was blank
for anyone on certain home/office networks. A "does the page load" check would have said everything was fine.

## What one check does

1. Opens the checkout in Chrome (1280×900, real user agent).
2. Waits for **our** embed to render (`#aieb-checkout` / `#a2a-checkout`). Missing → `embed_missing`.
3. **A2A (two-step) pages only:** fills step 1 with `Checkout Monitor <checkout-monitor@theuncommonbusiness.co>`
   and clicks *Continue to Payment*. The `POST /api/a2a/contact` call is **blocked**, so no GHL contact and no
   abandoned-cart ping is ever created by the monitor.
4. Watches the request for Whop's `elements/amber/elements.js` on **any** Whop-owned host (status, `cf-mitigated`, timing).
   Whop moved it from `js.whop.cloud` to `cdn.whop.com` on 19 Sep 2026 without notice; the monitor no longer cares which host it is.
5. Waits up to 30s for the Whop payment iframe inside `#…-payment-element` to grow to **≥ 100px**. It is 0px until
   the card fields draw and ~574px after. This is the pass/fail signal.
6. Confirms the `.…-error` box is hidden and *Complete Order* is visible.
7. Any FAIL is **re-checked once after 20s** before alerting. A screenshot is saved for every failure.

Result per page: `PASS` (rendered < 10s) · `WARN` (rendered, but > 10s) · `FAIL` with a reason:

| reason | meaning |
|---|---|
| `cloudflare_challenge` | Cloudflare challenged the request for elements.js (`cf-mitigated: challenge`). A script tag can't answer a challenge, so checkout renders blank. **This is what happened on 16 Sep.** |
| `elements_js_network_error` | elements.js never arrived (connection reset, DNS, TLS, timeout). |
| `elements_js_http_error` / `elements_js_blocked` | elements.js came back 4xx/5xx, or the browser refused to execute the response. |
| `elements_js_not_executed` | Downloaded, but `window.WhopElements` never appeared (broken bundle). |
| `payment_not_mounted` | Script ran but no payment iframe was created (`payments.create()` or our `quote()` failed). |
| `payment_iframe_empty` | Iframe created but stayed 0px — Whop's side never drew the fields. |
| `checkout_error_shown` | Our error box is visible to the buyer (text included in the alert). |
| `step1_blocked` / `step2_missing` | A2A step 1 → 2 flow broken (quote/validation). |
| `redirected` | The checkout URL now lands on a different page (e.g. the sales page) — buyers never reach checkout. **Seen 24–25 Sep 2026:** all A2A checkout URLs redirected to the SuperHuman Work page for ~18h. |
| `embed_missing` / `page_http_error` | Our worker didn't render, or the page itself is 4xx/5xx. |
| `monitor_pattern_stale` | Whop's script ran and a Whop iframe exists, but its URL didn't match what the monitor expects. **Checkout is probably fine** — Whop moved hosts again; update `WHOP_SCRIPT_RE` in `monitor.js`. |

### 19 Sep 2026 false alarm (why the rule above exists)
At 02:05 ART Whop switched the script host from `js.whop.cloud` to `cdn.whop.com`. The monitor matched the old
hostname literally, so from 02:11 it reported every page as `elements_js_not_requested` while real buyers checked
out normally. Fixed by matching any `*.whop.*` host and adding `monitor_pattern_stale`, which says "probably the
monitor, not the checkout" when Whop's code is clearly running. When many pages fail at once with one identical
reason, the Slack alert now also carries a "check the monitor first" note.

Blocked in the monitor browser so runs leave **no trace in analytics or the CRM**: Meta pixel, GA/GTM,
Convert, WiserNotify, ManyChat, FirstPromoter, Cloudflare Insights, and the `contact` / `pay` / `claritypay` API routes.

## Where to see it

- **Slack** — alerts post to **#war-room** (since 29 Sep 2026) via the `SLACK_WEBHOOK_URL` repo secret; DOWN alerts
  start with `@here` (override with repo variable `ALERT_MENTION`, empty = no mention). You get: 🔴 one alert when a page goes down (with reason,
  elements.js status and links), a "still down" reminder every 30 min while it stays down, ✅ one message when it
  recovers, ⚠️ a note when a page turns slow, 🚨 a message if the *monitor itself* crashes. **Nothing is sent while everything is healthy** — no daily
  summary (removed 23 Sep 2026 at Frederick's request). To confirm the monitor is alive, glance at the status
  page: it shows a banner if the last check is older than 2.5× the interval. A summary can still be sent on demand:
  Actions → Run workflow → `summary: true`.
- **Status page** — `docs/index.html`, published by the workflow to the `monitor-state` branch together with
  `status.json` / `history.json`. Enable GitHub Pages → *Deploy from branch* → `monitor-state` / root, then put
  that URL in the repo variable `STATUS_PAGE_URL` so alerts link to it. Shows current status, render time, the
  elements.js response and a 48-check history strip per page.
- **GitHub Actions tab** — every run writes a job summary table; failure screenshots are attached as an artifact.

## Setup (10 minutes)

```bash
# 1. Create the repo in the The-Uncommon-Business org and push this folder
git init && git add -A && git commit -m "checkout monitor" && git branch -M main
git remote add origin git@github.com:The-Uncommon-Business/mktg-checkout-monitor.git && git push -u origin main
```

2. **Slack**: create an Incoming Webhook (Slack → Apps → Incoming Webhooks) for the channel you want alerts in
   (#war-room, or a new #checkout-monitor). Repo → Settings → Secrets → Actions → `SLACK_WEBHOOK_URL`.
3. **Pages**: Settings → Pages → Deploy from branch → `monitor-state` / `(root)`. The branch appears after the
   first run. Copy the Pages URL into Settings → Variables → Actions → `STATUS_PAGE_URL`.
4. Actions tab → *Checkout monitor* → **Run workflow** once to seed the state and confirm the Slack hook.
5. Optional: repo variable `MONITOR_EMAIL` if you want a different identity on the A2A step-1 form.

### Filter the monitor identity out of GHL (belt and braces)
The contact call is blocked client-side, so nothing should reach GHL. If you ever see
`checkout-monitor@theuncommonbusiness.co` in GHL or Whop, that means a new code path is creating records —
tell the build team, and add an exclusion for that email in the W2 abandoned-cart workflow meanwhile.

## Day-to-day

- **Change cadence**: edit the first `cron` line in `.github/workflows/checkout-monitor.yml`
  (`*/30` → `*/15` for cart-open / cart-close days). Also update `INTERVAL_MINUTES` there so the page says the right thing.
- **Add / pause a checkout**: edit `pages.json`. `type` is `aieb` (one-step), `a2a` (two-step) or `a2a-clarity`.
  Set `"enabled": false` to pause.
- **Check one page now**: Actions → Run workflow → `only: a2a-founder`.
- **Fire drill** (recommended weekly): temporarily change a URL in `pages.json` to a non-existent slug, run the
  workflow, confirm the 🔴 alert arrives, revert. Or run `npm test` locally — it replays every failure mode against
  a mock and asserts the verdicts, including the 16 Sep Cloudflare-challenge case.

## Funnel copy checks

The same workflow also checks that each funnel's pages agree with each other and with the approved
facts: prices, dates, the minimum term, seat limits and where the terms and buy links go. Funnels live
in `funnels/<id>.json`, one file per funnel that gets traffic (picked from LP views in TUB Data,
`web.v_lp_views_daily`, Dec 16 2026): UCL Dec '26, CalChat, A2A Spring '27 waitlist, Newsletter opt-in,
AI Quick Start Lab, A2A Fall '26, Bootcamp 2026, AI Org Chart Masterclass and the Founder of the Future
waitlist. `order` sets the order on the page. Only UCL has approved prices and dates so far; the others
check page loads, tracking, links to the next step, banned copy and a copy baseline (the first run
approves the live copy). Funnels run three at a time (`COPY_PARALLEL`). For now it runs only when started by hand
(Actions → Checkout monitor → Run workflow, tick `copy`); the schedule is commented out in the workflow.

The status page shows one line per funnel (status, page count, tallies and the first thing to look at);
tap it to open the funnel's grid. "Open all" opens every funnel, and open funnels stay open when the page
refreshes. Checkout payment forms are one more line at the bottom. Each funnel's grid has the funnel's pages across the top, every check down the side
(prices and dates, links, tracking, copy). Every cell says one of: OK, Look (worth a look), Missing or
Wrong (needs fixing), Not needed (that page doesn't carry the item by design), Optional (allowed but not
there) or Not checked (the page didn't load). Hover a cell for the detail. A check covers the pages in its
`pages` list; every other page shows "Not needed" with the reason from the check's `not_needed` field
(a string, or `{ "<page id>": "…" }`; `tracking.not_needed` keys by tag id), or a plain default.
The page uses the TUB brand palette, Georgia/Inter type and the logo in `docs/brand/`.

### Tracking checks

Per the tracking SOP (Khai, Dec 9 2026) every page needs Meta Pixel `606736752092994`, GA4 `G-6YMW6C4F9S`,
Google Ads `AW-18513489024` and Hotjar `030939f718551`; landing pages also keep the TUB LP tracker. The
funnel file's `tracking` block says which tags apply to which page, and `tracking.utm` opens the sales page
with test UTMs and checks the buy button keeps them. Tags are defined in `copy/tracking.js`.

The check loads each page once more with tracking scripts allowed, records every request, and **aborts every
tracking hit before it leaves** (page views, events, conversions, Hotjar recordings), so it adds no data to
Meta, GA4, Google Ads, Hotjar or the CRM. A tag is green when it fires (Hotjar and the LP tracker: when their
script loads), amber when it's in the code but sends nothing, red when it's missing.

| Status | Means | Slack |
|---|---|---|
| 🔴 Wrong | A fact on the page contradicts the approved value, a required fact or link is missing, banned copy (placeholder, `{{merge field}}`, `NaN`) is on the page, or the page didn't load | Yes, once when it turns red or its reasons change, and once when it recovers |
| 🟠 Changed | The copy changed since it was last approved, a shared block (e.g. the seat picker) reads differently on two checkouts, or the config and the live worker price disagree | No, status page only |
| 🟢 Matches | Everything matches | No |

- **Where the approved values come from**: prices and the seat limit are read live from the checkout
  worker's quote API (`apis` in the funnel file), so a price change in the worker is the new truth. Everything
  else (dates, minimum term, terms date, links) is in the funnel file. Change a value there only once
  Frederick and the funnel's copy owner agree.
- **Intended differences** are declared, not guessed: `value_by_page` (e.g. the alumni checkout's Due today
  includes the activation fee). Anything not declared that changes turns amber.
- **Approving copy after an edit**: Actions → Run workflow → `approve: ucl-dec26:sales` (or `ucl-dec26`, or `all`)
  and `approved_by: Frederick + Nick`. The current copy becomes the baseline. The first run takes the baseline by itself.
- **Run copy checks now**: Actions → Run workflow → tick `copy`.
- **Slack** (on since Dec 22 2026): red problems and new copy changes to look at post to **#war-room** through the `SLACK_WEBHOOK_URL` secret (or `COPY_SLACK_WEBHOOK_URL` if set). Each problem posts once, when it first appears or changes, plus one "is OK again" when fixed. Set the repo variable `COPY_SLACK_ALERTS` to `off` to stop them.
- **Advisory**: a red copy check never fails the run or blocks anything.
- **Add a funnel**: copy `funnels/ucl-dec26.json`, change the pages and facts, save a text copy of each page under
  `test/fixtures/<id>/` and run `npm run test:copy` (or `node copy-monitor.js --from-fixtures test/fixtures --state /tmp/s`).
  Each pattern needs one capture group around the value; keep them narrow so other prices on the page
  (e.g. the $1,500 legacy fee in the UCL terms) aren't read as the fact.

## Run locally

```bash
npm install && npx playwright install chromium
node monitor.js                         # all pages, prints results, writes ./state/status.json
node monitor.js --only aieb-vip         # one page
SLACK_WEBHOOK_URL=https://hooks.slack.com/... node monitor.js --summary
npm test                                # copy-check unit tests + mock-based checkout tests (no network needed)
npm run test:copy                       # copy-check tests only (no browser needed)
node copy-monitor.js --state state      # funnel copy checks against the live pages
```

## Known limits (read this)

- **Vantage point.** Runs come from GitHub's cloud runners (US datacenter IPs). The 16 Sep incident also hit
  *residential and office* networks specifically. A green board plus customer complaints means **believe the
  customers** — the monitor cannot see every ISP. To add a home/office vantage point, install a
  [self-hosted GitHub runner](https://docs.github.com/en/actions/hosting-your-own-runners) on a spare machine in
  an office and add it to the `runs-on` matrix; the code needs no changes.
- **Schedule drift.** GitHub may delay cron jobs by a few minutes under load. The status page shows a banner if
  the last check is older than 2.5× the interval.
- **It tests rendering, not paying.** The monitor never submits a payment. A Whop-side decline storm or a broken
  webhook after payment would not show here; watch the InitiateCheckout → Purchase ratio for that.
