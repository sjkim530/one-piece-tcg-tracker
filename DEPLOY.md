# Deploying OPTCG Quant v2

## Price history

The **Daily prices and Pages** workflow uses a standard runner on a public
GitHub repository. It runs at 21:37 UTC and publishes the app and shared
history through GitHub Pages. It also publishes after pushes to the default
branch. The workflow skips private repositories.

To enable it, put the project at the root of your public GitHub repository,
including `.github/workflows/daily-prices.yml` and `price-history/`. Keep
`mockapi/`, `.price-cache/`, and any private collection data out of the
repository. In **Settings → Pages**, select **GitHub Actions** as the source.
Then open **Actions → Daily prices and Pages → Run workflow** and confirm that
both jobs succeed. The app shows the saved feed's timestamp above the tabs'
content. GitHub can delay scheduled runs and disables schedules after 60 days
without repository activity.

The job checks TCGCSV's build timestamp before fetching the One Piece groups.
A repeated build is skipped. If the job misses days, the historical importer
can fill them when archives are available. For a manual local update, run
`python sync_prices.py` from this folder. The script uses Python's standard
library.

Publish `price-history.js` and the generated `price-history/` directory with the
site. Each chart loads one small file for the selected TCGplayer product.
The hosted app defaults to the existing Grand Line Vault Worker. Settings can
override the URL per browser. Local HTTP development defaults to the sample
catalog. On app opens and refreshes, the
browser saves the dated quotes in IndexedDB. These snapshots belong to that
browser and cover days when it successfully loads the feed.
Market Scanner also stores Buy and Sell calls from complete live-feed scans in
that browser. Subsequent scans check recorded 30- and 90-day prices when available.

To backfill or extend shared history, run the importer with Python and
`py7zr` installed. Supply the complete date range you want to publish.

```sh
python -m pip install py7zr
python backfill_prices.py --start 2025-11-13 --end 2026-11-12
```

The importer reuses downloads in `.price-cache/`. Resume with the same command
after a rate-limit cooldown. Use `--cached-only` to publish the dates already
downloaded. Keep the raw cache local. Deploy only the compact One Piece output.

v2 changed where data comes from. Card data and prices now come from
TCGplayer's catalogue via [tcgcsv.com](https://tcgcsv.com/), which **refuses
browser requests** — it returns 401 the moment a request carries an `Origin`
header, and their docs say plainly it is meant for back-end use. So there are
now two things to deploy: the site, and a small Cloudflare Worker that fetches
on the site's behalf.

The Worker proxies public catalogue data. Its optional last-sold adapter uses
a server-side provider secret, described below. Custom Worker URLs are saved
in browser storage. The app stores collection backups in a file you choose.

## 1. The Worker

You can configure the Worker in Cloudflare's **web editor**.

1. Sign up at [dash.cloudflare.com](https://dash.cloudflare.com) (free plan is
   enough — see "Why the Worker is dumb" below).
2. **Workers & Pages → Create → Start with Hello World → Deploy**, then **Edit
   code**.
3. In the code editor, add both `worker/worker.js` as `worker.js` and
   `worker/last-sold.js` as `last-sold.js`. Keep the import in `worker.js`, then **Deploy**.
4. Copy the URL it gives you, like
   `https://optcg-quant-data.<you>.workers.dev`.
5. In the app: **Settings → Data source**, paste it, **Save and reload data**.
   It refuses to save a URL that does not respond, so a typo cannot leave you
   with an app that boots empty.

If you ever do install Node, `cd worker && wrangler deploy` uses the included
`wrangler.toml` instead.

### Worker runtime check

From the repository root, with Node 24 (or Node 22.19+):

```sh
npm ci --no-audit --no-fund
npm run test:worker-runtime
```

This runs the actual `worker/worker.js` and `worker/last-sold.js` modules in
Cloudflare's local **workerd** runtime through pinned, test-only Miniflare.
The entry point, compatibility date and compatibility flags come from
`worker/wrangler.toml`; the check does not choose a newer runtime configuration
to make a test pass. Update the pinned runtime dependency when deliberately
moving the Worker to a compatibility date it does not support.

Four smoke checks cover exact sale normalization (including numeric timezone
offsets), missing-key behavior, redirect refusal, and catalogue routing/cache/
CORS/method handling. Native `fetch` still runs inside workerd, which catches
runtime option errors that the Node unit-test stubs cannot catch. Only its
outbound network service is replaced with deterministic fixtures, so no
TCGCSV/CompSniper requests, account login, real keys or provider allowance are
used. Instances and temporary runtime storage are disposed after each test.

The Pages workflow runs this as a required step before price-data commits,
app staging or publication, alongside the existing Node tests. These smoke
checks validate local runtime compatibility; they do not verify live provider
availability or Cloudflare's production quota limits.

### Locking it down (optional)

`ALLOWED_ORIGINS` in `worker.js` defaults to `['*']`. To restrict browser access,
replace `'*'` with your Pages origin, e.g. `['https://yourname.github.io']`.
CORS is a browser restriction, not authentication: anyone who knows the public
Worker URL can make direct requests and consume the provider allowance.

### Optional TCGplayer sale references (4.8.0)

The core app and Market Price feed work without a provider account. Last sold
is configuration pending until these steps are complete:

1. Create a free account at [CompSniper](https://compsniper.com/tcgplayer-api)
   and obtain its API key. Its documented free tier currently includes 100
   requests per month. Check the provider dashboard for the current allowance;
   this app does not select a paid fallback or create a subscription.
2. Deploy **both** Worker modules above. In Cloudflare, select the existing
   Worker → **Settings → Variables and Secrets → Add → Secret**. Use the name
   `COMPSNIPER_API_KEY`, paste the key as its value, save and deploy.
   For CLI setup, run these commands from `worker/` and paste the key only
   into Wrangler's secret prompt:

   ```sh
   npx wrangler deploy
   npx wrangler secret put COMPSNIPER_API_KEY
   ```

   Never paste the key into the app, source, `wrangler.toml`, a URL, a backup,
   an issue, or a committed environment file. The browser has no key field.
3. Open `<Worker URL>/sales/status`: `configured` confirms a secret exists;
   it does **not** validate its credentials or prove live data is available.
   Without a secret, this returns `not_connected` and makes no provider call.
   An older Worker returns 404, which the app identifies as needing an update.
4. In the app, open one exact product, select its finish and raw condition,
   and verify the returned price and sale time against TCGplayer before
   considering the feed activated. A rejected key, exhausted quota, malformed
   provider record, missing exact match or network failure remains explicit.
   Do not call `/sales` for every card to test the integration.

`GET /sales/<positive productId>?printing=Foil&condition=NM` accepts only
`Normal`/`Foil` and `NM`/`LP`/`MP`/`HP`/`DMG`. English is forced. The Worker
makes at most one request to the fixed CompSniper TCGplayer sold endpoint on
an uncached lookup (`count=100`, `history=none`) and never proxies a caller URL.
Successful exact-scope results, including no matching sale, are cached for
24 hours at the edge; errors are not cached there. Provider requests have a
10-second timeout and a bounded response size. Provider data beyond the small
normalized sale reference is never returned to the browser.

The optional, single-valued `recent=10` query requests the latest ten matching
valid recorded sales from that same response. It has a separate edge-cache key
so a newly upgraded client does not receive an old single-sale edge entry.
Schema 1 and the existing `sale` field remain compatible with 4.7 clients;
`recentSales` is additive and its first row agrees with `sale`. Explicit sale
IDs deduplicate provider repeats; equal prices/times alone do not. All links
remain fixed TCGplayer product URLs.

Card details keep the list collapsed. Its median is recomputed in the client
from the displayed records' per-copy prices, one observation per sale regardless
of quantity, rounded to the nearest cent. The displayed count may be below ten.
It is a median of this available sample, not a full-market or 30-day median.
Older browser/Worker-cache single-sale records stay valid but never become a
sample of one implicitly. Their panel offers **Check recent sales** to request
the sample explicitly, or the ordinary 24-hour expiry upgrades it later.
An old Worker that rejects the optional query shows **Worker update needed**
while retaining the saved price; failures retain the normal cooldown.

The display says **latest recorded sale** because it selects the newest valid
matching sale from a bounded provider sample, not a guaranteed global latest
transaction. Product ID, finish, raw condition, English, USD, positive exact
cents and a nonfuture sale time must agree. Price is **per copy excluding
shipping**, not the order total or Market Price. The sale date and feed check
time are separate: an old sale can have a fresh check, while an old check is
marked stale. Provider URLs are discarded; links use the official HTTPS
TCGplayer product URL.

The browser separately keeps up to 200 exact-scope references, scoped by
Worker URL, outside collection backups and price history. Opening a card
automatically checks only that selected scope when its 24-hour cache expires;
concurrent requests are deduplicated. Failures have a five-minute device
cooldown. Lists read only the local cache, with “Not checked” for missing
references. Storage failures can still display confirmed data for the current
session, with a save warning. Graded holdings do not reuse raw sale records.
These references do not affect portfolio values, purchase costs, signals,
targets, or manually entered slab values.

Unavailable lookups distinguish unverified data, failed/timed-out connections,
provider failures, missing configuration, and request limits. Only fixed reason
codes are accepted; provider bodies, headers and exception text never appear.
Failure explanations and retry times are session-only and never replace a
confirmed saved reference. Reopening after the five-minute cooldown permits
another selected-card lookup. The configured status alone does not prove live
provider availability for any particular card.

### Why the Worker is dumb on purpose

The catalogue routes proxy exactly one upstream file per request and stream the body through
without parsing it. That is not laziness — the free plan allows **50
subrequests and 10 ms of CPU** per request, and assembling the whole catalogue
in one call needs 84 fetches and far more CPU than that. As a thin proxy it
uses 1 subrequest and almost no CPU, so it fits the free plan with room to
spare. The client does the assembly, where CPU is free.

It caches each file until just after TCGCSV's next daily build (~20:00 UTC), so
opening the app fifty times in a day still costs upstream one fetch per file.
That is also what their usage guidelines ask for.

## 2. The site

Commit everything in this folder **except** `mockapi/`, plus `icons/`.

### Required app and Worker files

| File | Why |
|---|---|
| `index.html` | The page. Must sit at the root of whatever Pages publishes. |
| `styles.css` | All styling. |
| `data.js` | Sets, group ids, pull-rate profiles, colours, variant tags. |
| `engine.js` | Classification, EV, odds, signals. Pure functions. |
| `collection.js` | Collection model, value maths, key migration. |
| `source.js` | Fetches and parses TCGCSV through the Worker. **New in v2.** |
| `price-history.js` | Loads price charts and saves dated snapshots. |
| `last-sold.js` | Exact raw sale validation and the separate bounded browser cache. |
| `market-analysis.js` | Evaluates card price signals and estimates sale proceeds. |
| `MARKET-BACKTEST.md` | Summarizes the card signal backtest and assumptions. |
| `price-history/` | Generated historical prices for singles and sealed products. |
| `app.js` | State, rendering, local persistence. |
| `backup.js` | Versioned JSON backup, automatic file updates, and restore validation. |
| `worker/worker.js`, `worker/last-sold.js` | Deploy together to Cloudflare, not to Pages. Keep the secret in Worker settings. |

### PWA (4 files + icons)

`manifest.json`, `sw.js`, and `icons/` — `icon-192.png`, `icon-512.png`,
`icon-maskable-512.png`, `apple-touch-icon.png`.

Install on the S25 Ultra: open the Pages URL in Chrome, menu → **Add to Home
screen**.

### Tests — optional, worth keeping

`tests.html` (79 engine + collection), `tests-source.html` (69 parser, mapping
and key migration), `worker/tests-worker.html` (29 routing). Nothing links to
them. Keeping them deployed means you can run the suite from any machine before
trusting a change.

## Do NOT commit

- **`mockapi/`** — a 3 MB development snapshot of TCGCSV. It exists so the app
  can be built and tested without the Worker. If you publish it, the app will
  silently read stale frozen prices instead of telling you the Worker is
  missing. Add it to `.gitignore`.
- Personal backup files and any private URLs.
- `_backups/` lives outside this folder and should stay out of the repo.

## First run after deploying

1. Open the Pages URL. Settings → Data source lets you override the default Worker.
2. On Android Chrome, open Settings → Collection backup → Enable automatic backup
   and select a file. The app updates that file while it has write permission.
3. Use Restore from file to load a backup. After moving devices, choose the
   restored file again to resume automatic updates. Keep an off-device copy
   if you want to recover after losing the phone.

### Your collection migrates itself

v1 keyed collection rows on a `set_id|card_image_id|card_name` composite,
because optcgapi had nothing unique. v2 keys on TCGplayer's `productId`, which
genuinely is unique. On the first v2 load, saved rows are repointed
automatically by matching card name plus card number.

Rows that match exactly one card are migrated in browser storage. **Anything that does not match exactly
one card is left completely alone and reported in a banner on My Collection** —
nothing is deleted, and nothing is guessed, because a wrong match looks fine
while pointing at the wrong card. Fix those by re-adding them by hand.

The original key is kept on each row as `oldKey`, so the migration can be
audited or reversed.

## Every time you deploy

Push to the default branch. **Daily prices and Pages** publishes that version.

The service worker is network-first: online it always fetches the current file
and only falls back to cache when the network fails.

### The one caching subtlety, if you ever edit `sw.js`

A plain `fetch()` inside a service worker still consults the browser's HTTP
cache, which silently turns network-first into cache-first. `fromNetwork()`
uses `cache: 'reload'` to force a real network request. Remove that and deploys
stop arriving — it looks like it works, because the app loads fine. It is just
old.
