# Card market backtest

**Current strategy — `gain-taking-sell-90d-v1`, summary schema 9 (4.5.1):**
Historical-gain Sell adds the S15 rule: a fresh positive exact-finish Market
Price at least 15% above the prior 30-calendar-day median, rounded up to cents.
The median excludes the analyzed date and needs 24 distinct prior quotes.
The existing printed-rarity eligibility applies: C/UC are excluded, R needs
$1, and SR/SEC/SP/TR/L/PR/DON qualify at any positive price. This path requires
both existing high references and their coverage: 35 elapsed days / 24 recent
quotes for the 30-day reference, and 95 elapsed days / 72 recent quotes for the
90-day reference. Each usable rolling seven-day median needs four quotes.
Market Price must be at least 95% of the 30-day high reference and 90% of the
90-day high reference, inclusive. Prices above either reference qualify.
Rise speed and the lowest listing, including a missing listing, do not affect
this path. The 20% mark remains a stronger milestone; 15% is the Sell floor.

This is the user's historical gain-taking preference, not a prediction of an
imminent decline, an optimal threshold, or profit versus acquisition cost.
The December 12 S15/S20 research was inspected retrospectively. Subsequent
prices sometimes rose, especially among added signals priced at least $1;
selling can forgo upside. Correlated cards/finishes, current-catalog selection,
missing quotes, and limited forward cohorts constrain the study. No Buy or
stabilization/listing threshold changed. Historical-gain Sell has priority,
then the near-high path, then the existing percentile rules. Frozen earlier
ledgers remain unchanged and are excluded from current-strategy forward stats.

**Previous strategy — `near-high-sell-90d-v1`, summary schema 8 (3.15.0):** The
near-high Sell path accepts Market Price at or below the 30-day high reference
and no more than 5% below it, inclusive. Its latest weekly median can be
falling, flat, or up to 2% above the prior weekly median. Every Sell path still
needs the 90-day high guard described below. The near-high path keeps the $1
minimum, printed-rarity restrictions, quote freshness, and history coverage.
Buy conditions and the original percentile Sell conditions are unchanged;
the near-high path retains priority when Buy also qualifies.

This change reflects the user's preference for an acceptable historical exit
price without needing to predict a further decline. It is not the threshold
with the strongest predictive evidence. In the Dec3 private weekly-anchor
study, the training marginal 0–3% decline group with falling weekly medians
declined further after 14 days in 66.17% of observations. The marginal
positive weekly-growth group above 1% through 2% declined in only 35.83%,
and 21.44% rebounded at least 5%; its equal-product median forward return was
positive 0.68%. Flat weekly observations also showed weak decline prediction,
including 1,601 observations with flat recent prices. These groups are allowed
for the stated exit-price preference, not labeled weakening or proven optimal.
Retrospective validation was already inspected and is not untouched research.
Under that previous strategy, 15%/20% gain milestones were informational.
The strategy and schema change keep earlier frozen verdicts separate.

**Previous strategy — `bounded-sell-90d-v1`, summary schema 7 (3.14.0):** Every
Sell path must also pass a longer-term high guard. Its reference is the highest
rolling seven-day median with an endpoint on the latest 90 calendar dates,
including the latest date. Each usable median needs four actual quotes. The
guard needs at least 95 elapsed history days and 72 actual quotes on those
90 dates; missing coverage does not pass. Market Price must be at least 90%
of that reference, inclusive. Buy conditions are unchanged.

The December 3 private study classified the same bounded-decline event dates,
with observed crossings and a 30-day cooldown, under 5% and 10% guards. On the
training cohort with valid 90-day history, the 10% guard retained 971 of 1,848
events; 71.78% declined further after 14 days, versus 64.18% before the guard.
The 5% guard retained only 760. The previously inspected retrospective
validation cohort retained 806 of 1,495 under 10%, versus 562 under 5%.
This supports 10% as a practical guard, not a universally optimal price or a
prediction of recovery. Events blocked by either guard often still declined.
Only the recent-decline path was researched; applying this high-distance
limit to the original percentile Sell path is a consistent product rule,
not separately validated predictive performance. Missing 90-day coverage was
reported separately. Current catalog selection and correlated cards remain
limitations. Earlier frozen signal ledgers are not relabeled.

**Previous correction — `bounded-sell-v1`, summary schema 6:** The recent-decline
Sell path accepts an inclusive **3%–5%** decline, not an unbounded decline of
at least 3%. Every Sell path, including the original percentile path, requires
a valid recent-high reference and rejects declines beyond 5%. Once past that
window, the verdict is Hold unless the unchanged Buy conditions qualify.
That Hold does not predict recovery. The earlier uncapped research below does
not validate the bounded strategy, and its frozen flags remain separated.

Compact badges show one actual cause: historical-gain Sell uses its gain
versus the prior 30-day median, near-high Sell uses its high-reference position,
and a blocked late-exit Hold identifies the failed high guard. Other Buy/Hold
badges have no extra context line. The 20% milestone and reference definitions
remain in expanded Price position / analysis details.

The
30-day median uses at least 24 distinct quotes on the 30 calendar dates before
the latest quote, excluding the latest date. Signed median change compares
Market Price with that baseline. Signed recent-high change compares it with
the highest rolling seven-day median used by the recent-decline rule. These
are different references, so one can be positive while the other is negative.
The 15% floor and 20% milestone use rounded-up cent targets. After 20%, no
arbitrary higher target is invented. A strongly rising card can qualify for
historical-gain Sell when its eligibility, freshness, coverage, median gain,
and both high guards pass. Earlier gain research found positive forward
returns after gain triggers, which can cut winners short; the current policy
accepts that tradeoff and does not claim predictive validation. The earlier `direct-sell-v1` strategy and
schema 5 added uncapped exit/context data; current bounded flags are tracked
separately without relabeling past verdicts.

**Earlier rules:** The published figures below used a $10 minimum for both Buy
and Sell. The subsequent `rarity-sell-v1` strategy applied rarity-based
eligibility only to Sell while keeping Buy at $10. The later
`rarity-trades-v1` strategy applies the same eligibility to **both** directions:
Common and Uncommon are excluded, Rare must be at least $1, and other known
printed rarities qualify at any positive Market Price. Alternate-art stars do
not change the printed C/UC/R restrictions. These figures have not been rerun
or relabeled as evidence for newer strategies. The earlier `direct-sell-v1`
strategy preserves those percentile paths and also issues Sell after a 3%
decline from the highest rolling seven-day median over the last 30 endpoint
dates, with the latest weekly median below the preceding weekly median.
That added path requires Market Price of at least $1 for every eligible
rarity, 35 elapsed history days, at least 24 quotes in the last 30 days, four
quotes per usable seven-day median, and a quote within the last four UTC
dates. One qualifying snapshot confirms Sell; it persists while conditions
hold and takes priority over a simultaneous Buy. It does not use listings,
fees, acquisition cost, or vendor offers. The original paths keep their
existing eligibility and listing requirements, including sub-$1 Sell for
eligible rarities other than R. Current-rule forward tracking excludes all
earlier strategies' frozen flags.

The December 2 private research selected one snapshot rather than waiting a
second day for confirmation. On the already-inspected descriptive holdout,
there were 2,676 qualifying events; the median observed drop at detection
was 6.62%, not exactly the 3% trigger. Over the next 14 days, 73.32% declined
further and 11.66% rebounded at least 5%. These event observations used an
observed crossing and a 30-day cooldown; live recommendations use the ongoing
condition, so they are not the same sample as every daily Sell label. The
holdout had already been inspected, metadata reflects the current catalog,
and daily Market Price is not an executable sale quote. This is descriptive
research, not independent validation or a guarantee for individual cards.

The historical table uses the original rule names. In the app these flags are
now called Buy, Sell, and Hold. The table evaluates the earlier
full-history rules. The app also offers a limited-evidence Hold when shorter
history supports a recent trend, or when a listing is missing. Those cases
are outside this backtest. Forward results in Market Scanner are collected
separately by the daily price job.

The card analysis uses TCGplayer price snapshots from November 13, 2025 through
November 12, 2026. The backtest evaluates every eligible Monday for printings
matched to the local singles catalog. Each decision uses only quotes available
on or before that Monday. Outcomes use the exact 30- or 90-day forward quote
when available. The first six months supply the minimum history required to
make a call, and the longer horizon leaves fewer dates with a known outcome.

| Signal | Horizon | Observations | Median market move | Direction hit | Median estimated buy and resale return |
|---|---:|---:|---:|---:|---:|
| Buy Now | 30 days | 18 | +0.4% | 55.6% | −37.5% |
| Sell Now | 30 days | 62 | 0.0% | 50.0% | |
| Hold | 30 days | 123,237 | 0.0% | | |
| Buy Now | 90 days | 14 | +9.1% | 57.1% | −26.1% |
| Sell Now | 90 days | 39 | −21.0% | 71.8% | |
| Hold | 90 days | 70,066 | +0.7% | | |

The directional measure counts Buy calls followed by a rise and Sell calls
followed by a decline. The resale estimate assumes a purchase at the reported
lowest listing, a later sale at Market Price, standard US Marketplace Level
1–4 fees, and $5 seller-paid shipping. Buyer tax and acquisition shipping are
excluded. Quotes do not establish that either trade could have filled.

The rules were revised using this same archive after the first run flagged
low-priced cards whose moves were outweighed by fees and shipping. These are
in-sample observations, repeated cards and overlapping windows can influence the
results, and the directional samples are small. The Sell signal showed a
stronger 90-day result. Buy flags are leads for collection purchases, with
negative median resale estimates at both horizons.

Run `node backtest-market.cjs` with the local `mockapi/` catalog fixture and
generated `price-history/` directory to evaluate the **current** rule. Its
console output identifies the strategy and uses the fixture's current printed
rarities; it does not reproduce the earlier-rule figures above or establish
what rarity metadata was known historically.
