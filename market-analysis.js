/* Card market signals and single-item sale estimates. All prices are cents. */
const OQ_MARKET = (() => {
  'use strict';

  const defaultShipping = 500;
  const summaryVersion = 9;
  const strategy = 'gain-taking-sell-90d-v1';
  const earlyExitConfirmations = 1;
  const tradeRarities = new Set(['R', 'SR', 'SEC', 'SP', 'TR', 'L', 'PR', 'DON']);

  function eligibility(market, effectiveRarity) {
    const rarity = typeof effectiveRarity === 'string' ? effectiveRarity.trim().toUpperCase() : '';
    const positive = Number.isFinite(market) && market > 0;
    const sellEligible = positive && tradeRarities.has(rarity) && (rarity !== 'R' || market >= 100);
    const buyEligible = sellEligible;
    const buyReason = !positive ? 'Buy recommendations require a positive Market Price.'
      : rarity === 'C' || rarity === 'UC' ? 'Common and Uncommon cards are excluded from Buy, including alternate art.'
      : !tradeRarities.has(rarity) ? 'Buy needs a known printed rarity.'
      : rarity === 'R' && market < 100 ? 'Rare cards need Market Price of at least $1 for Buy.'
      : rarity === 'R' ? 'Rare meets the $1 Buy minimum.'
      : 'This printed rarity qualifies for Buy at any positive Market Price.';
    const sellReason = !positive ? 'Sell recommendations require a positive Market Price.'
      : rarity === 'C' || rarity === 'UC' ? 'Common and Uncommon cards are excluded from Sell, including alternate art.'
      : !tradeRarities.has(rarity) ? 'Sell needs a known printed rarity.'
      : rarity === 'R' && market < 100 ? 'Rare cards need Market Price of at least $1 for Sell.'
      : rarity === 'R' ? 'Rare meets the $1 Sell minimum.'
      : 'This printed rarity qualifies for the original Sell path at any positive Market Price.';
    return { rarity, buyEligible, sellEligible, buyReason, sellReason };
  }

  function percentile(values, fraction) {
    const sorted = values.slice().sort((a, b) => a - b);
    const index = (sorted.length - 1) * fraction;
    const lower = Math.floor(index);
    return sorted[lower] + (sorted[Math.ceil(index)] - sorted[lower]) * (index - lower);
  }

  function recentExit(points, day, policy) {
    const prices = new Map();
    let first = Infinity;
    for (const [date, price] of points) {
      if (!Number.isInteger(date) || date > day || !Number.isFinite(price) || price <= 0) continue;
      first = Math.min(first, date); prices.set(date, price);
    }
    const medians = new Map();
    const medianAt = end => {
      if (medians.has(end)) return medians.get(end);
      const values = [];
      for (let date = end - 6; date <= end; date++) if (prices.has(date)) values.push(prices.get(date));
      const median = values.length >= 4 ? percentile(values, .5) : null;
      medians.set(end, median);
      return median;
    };
    const at = end => {
      const market = prices.get(end), currentMedian = medianAt(end), priorMedian = medianAt(end - 7);
      const quotes30 = [...prices.keys()].filter(date => date >= end - 29 && date <= end).length;
      let reference = null, referenceDay = null;
      for (let endpoint = end - 29; endpoint <= end; endpoint++) {
        const median = medianAt(endpoint);
        if (median != null && (reference == null || median > reference)) { reference = median; referenceDay = endpoint; }
      }
      const ready = end - first >= 35 && quotes30 >= 24 && currentMedian != null && priorMedian != null && reference != null;
      const drop = reference > 0 && market > 0 ? 1 - market / reference : null;
      const weekMomentum = priorMedian > 0 && currentMedian != null ? currentMedian / priorMedian - 1 : null;
      const withinCap = ready && market >= reference * .95 - 1e-9;
      const inWindow = withinCap && market <= reference + 1e-9;
      const trendMet = ready && currentMedian <= priorMedian * 1.02 + 1e-9;
      return { ready, market, currentMedian, priorMedian, quotes30, reference, referenceDay, drop, weekMomentum,
        withinCap, inWindow, trendMet, outsideWindow: ready && !withinCap,
        elapsedDays: Number.isFinite(first) ? end - first : 0,
        matched: inWindow && market >= 100 && trendMet };
    };
    const latest = at(day);
    let reference90 = null, reference90Day = null;
    for (let endpoint = day - 89; endpoint <= day; endpoint++) {
      const median = medianAt(endpoint);
      if (median != null && (reference90 == null || median > reference90)) { reference90 = median; reference90Day = endpoint; }
    }
    const quotes90 = [...prices.keys()].filter(date => date >= day - 89 && date <= day).length;
    const ready90 = day - first >= 95 && quotes90 >= 72 && reference90 != null;
    const longerHigh = { ready: ready90, reference: reference90, referenceDay: reference90Day, quotes90,
      elapsedDays: Number.isFinite(first) ? day - first : 0, maximumDrop: .10,
      drop: reference90 > 0 && latest.market > 0 ? 1 - latest.market / reference90 : null,
      withinCap: ready90 && latest.market >= reference90 * .90 - 1e-9 };
    let confirmations = 0;
    for (let endpoint = day; endpoint > day - earlyExitConfirmations; endpoint--) {
      if (!(endpoint === day ? latest : at(endpoint)).matched) break;
      confirmations++;
    }
    return { ...latest, longerHigh, eligible: policy.sellEligible && latest.market >= 100, threshold: 0, maximumDrop: .05, maximumWeekMomentum: .02,
      confirmations, requiredConfirmations: earlyExitConfirmations,
      confirmed: policy.sellEligible && latest.matched && longerHigh.withinCap && confirmations >= earlyExitConfirmations,
      triggered: policy.sellEligible && latest.matched && longerHigh.withinCap && confirmations >= earlyExitConfirmations };
  }

  function recentExitReason(exit) {
    const position = Math.abs(exit.drop) < 1e-12 ? 'at its 30-day high reference'
      : `${(exit.drop * 100).toFixed(1)}% below its 30-day high reference`;
    return `Sell: Market Price is ${position}, within your 0–5% exit range.`;
  }

  const pastExitReason = exit => `Hold: already ${(exit.drop * 100).toFixed(1)}% below recent high, outside the 5% exit window.`;
  const longHighReason = guard => !guard.ready
    ? 'Hold: Sell needs 95 elapsed history days and at least 72 quotes in the last 90 days to verify the longer-term high.'
    : `Hold: already ${(guard.drop * 100).toFixed(1)}% below the 90-day high reference, beyond the 10% Sell limit.`;

  function priceContext(points, day, market, earlyExit = {}) {
    if (!Number.isInteger(day) || !Number.isFinite(market) || market <= 0) return null;
    const prior = new Map();
    for (const [date, price] of points) {
      if (Number.isInteger(date) && date >= day - 30 && date < day && Number.isFinite(price) && price > 0) prior.set(date, price);
    }
    const median = prior.size >= 24 ? percentile([...prior.values()], .5) : null;
    const gain = median > 0 ? market / median - 1 : null;
    const price15 = median > 0 ? Math.ceil(median * 1.15 - 1e-9) : null;
    const price20 = median > 0 ? Math.ceil(median * 1.20 - 1e-9) : null;
    const milestone = median == null ? null : market >= price20 ? 20 : market >= price15 ? 15 : 0;
    return { day, priorQuotes: prior.size, median, gain, price15, price20, milestone,
      nextMilestone: milestone == null || milestone === 20 ? null : milestone === 15 ? 20 : 15,
      nextPrice: milestone == null || milestone === 20 ? null : milestone === 15 ? price20 : price15,
      recentHigh: earlyExit.ready ? earlyExit.reference : null,
      recentHighChange: earlyExit.ready ? earlyExit.drop === 0 ? 0 : -earlyExit.drop : null };
  }

  const historicalGainReason = context => `Sell · +${(context.gain * 100).toFixed(1)}% vs 30-day median`;

  function ebaySoldSearch(card, printing) {
    const number = /^\d+$/.test(card.card_set_id) ? '' : card.card_set_id;
    const query = [card.card_name.replace(/[()]/g, ' '), number || card.set_name,
      card.alt_printing && printing !== 'Normal' ? printing : '', 'One Piece TCG English']
      .filter(Boolean).join(' ').replace(/\s+/g, ' ');
    const params = new URLSearchParams({ _nkw: query, LH_Sold: '1', LH_Complete: '1' });
    return 'https://www.ebay.com/sch/i.html?' + params;
  }

  function ebayItemId(value) {
    try {
      const url = new URL(value);
      if (url.protocol !== 'https:' || !/^(www\.)?ebay\.com$/.test(url.hostname)) return null;
      return url.pathname.match(/^\/itm\/(?:[^/]+\/)?(\d{9,15})\/?$/)?.[1] || null;
    } catch (_) { return null; }
  }

  function summarizeComps(sales, today) {
    const day = Date.parse(today) / 86400000;
    const recent = sales.filter(sale => {
      const age = day - Date.parse(sale.sold) / 86400000;
      return age >= 0 && age < 90;
    });
    const totals = recent.map(sale => sale.price + sale.shipping);
    const latest = recent.reduce((date, sale) => sale.sold > date ? sale.sold : date, '');
    return { count: totals.length, median: totals.length ? percentile(totals, .5) : null,
      latest, age: latest ? (Date.parse(today) - Date.parse(latest)) / 86400000 : null };
  }

  function saleProceeds(price, shipping) {
    // US Marketplace Level 1–4, one item, seller-paid shipping, before buyer tax.
    const commission = Math.min(7500, Math.round(price * .1075));
    const processing = Math.round(price * .025) + 30;
    return price - commission - processing - shipping;
  }

  function watchTargets(targets, quote, today) {
    const [day, market, low] = quote || [];
    const net = targets.sell != null && market > 0 ? saleProceeds(market, targets.shipping) : null;
    const fresh = day >= today - 3 && day <= today;
    return {
      net, fresh,
      buyHit: fresh && targets.buy != null && low > 0 && low <= targets.buy,
      sellHit: fresh && targets.sell != null && net != null && net >= targets.sell
    };
  }

  function analyze(points, today, effectiveRarity) {
    const last = points.at(-1);
    const insufficient = reason => ({ call: 'Insufficient data', reason });
    if (!last || last[0] > today || today - last[0] > 3) {
      return insufficient('Wait for a Market Price from the last four UTC dates.');
    }
    const [day, market, low] = last;
    if (!(Number.isFinite(market) && market > 0)) return insufficient('Wait for a positive Market Price.');
    const policy = eligibility(market, effectiveRarity);
    const earlyExit = recentExit(points, day, policy);
    const longerHigh = earlyExit.longerHigh;
    const context = priceContext(points, day, market, earlyExit);
    const gainPriceMet = context?.price15 != null && market >= context.price15;
    const historicalGain = { threshold: .15, median: context?.median ?? null, gain: context?.gain ?? null,
      price: context?.price15 ?? null, milestone: context?.milestone ?? null, priceMet: gainPriceMet,
      ready: context?.median > 0 && earlyExit.ready && longerHigh.ready,
      triggered: policy.sellEligible && gainPriceMet && earlyExit.withinCap && longerHigh.withinCap };
    const gainCandidate = policy.sellEligible && gainPriceMet;
    const recentSellBlocked = policy.sellEligible && earlyExit.outsideWindow && (gainCandidate || market >= 100 && earlyExit.trendMet);
    const longSellBlocked = policy.sellEligible && (earlyExit.matched || gainCandidate) && longerHigh.ready && !longerHigh.withinCap;
    const gainMissingLongHistory = gainCandidate && !longerHigh.ready;

    const history = [];
    const quarter = [];
    const recent = [];
    const prior = [];
    const twoWeeksAgo = [];
    let last21 = 1;
    let last40 = 1;
    for (let i = points.length - 2; i >= 0; i--) {
      const [pastDay, price] = points[i];
      const age = day - pastDay;
      if (age > 365) break;
      history.push(price);
      if (age <= 90) quarter.push(price);
      if (age <= 6) recent.push(price);
      if (age >= 27 && age <= 33) prior.push(price);
      if (age >= 11 && age <= 17) twoWeeksAgo.push(price);
      if (age <= 21) last21++;
      if (age <= 40) last40++;
    }
    recent.push(market);
    const enoughFor30 = recent.length >= 4 && prior.length >= 4;
    const full = history.length >= 180 && quarter.length >= 60 && enoughFor30;
    if (!full || (!(low > 0) && !historicalGain.triggered)) {
      if (historicalGain.triggered) return { ...policy, call: 'Sell Now', reason: historicalGainReason(context),
        day, market, low, momentum: earlyExit.weekMomentum, horizon: 7, evidence: 'recent', earlyExit,
        sellPath: 'historical-gain', sellEligible: true, eligible: true, priceContext: context, historicalGain };
      if (earlyExit.triggered) return { ...policy, call: 'Sell Now', reason: recentExitReason(earlyExit),
        day, market, low, momentum: earlyExit.weekMomentum, horizon: 7, evidence: 'recent', earlyExit,
        sellPath: 'recent-decline', sellEligible: true, eligible: true, priceContext: context, historicalGain };
      const horizon = enoughFor30 && (last40 >= 18 || full) ? 30 :
        last21 >= 10 && recent.length >= 4 && twoWeeksAgo.length >= 4 ? 14 : null;
      if (!horizon) {
        return insufficient('Too few recent prices for a trend. A short-term verdict needs at least 10 quotes and enough observations near both ends of a two-week comparison.');
      }
      const first = percentile(horizon === 30 ? prior : twoWeeksAgo, .5);
      const momentum = percentile(recent, .5) / first - 1;
      let reason = 'Recent prices are steady. Keep the card or wait for a better entry while the price history builds.';
      if (!(low > 0)) reason = 'Hold: keep the card or wait for a better entry. The near-high Sell conditions are not met, and the longer-term rule lacks a current lowest listing.';
      else if (momentum >= .05) reason = 'Recent prices are rising. If you already own it, keep it for now. If you’re buying, wait for a pullback or more price history.';
      else if (momentum <= -.05) reason = 'Hold: keep the card for now and wait for prices to stabilize before buying. The Sell conditions are not met.';
      if (recentSellBlocked) reason = pastExitReason(earlyExit);
      if (longSellBlocked || gainMissingLongHistory || (policy.sellEligible && earlyExit.matched && !longerHigh.ready)) reason = longHighReason(longerHigh);
      return { ...policy, call: 'Hold', reason, day, market, low, momentum, horizon, evidence: 'limited', earlyExit, priceContext: context, historicalGain,
        sellEligible: policy.sellEligible && earlyExit.withinCap && longerHigh.withinCap, sellBlockedByWindow: recentSellBlocked,
        sellBlockedByLongHigh: longSellBlocked, sellMissingLongHistory: gainMissingLongHistory || policy.sellEligible && earlyExit.matched && !longerHigh.ready };
    }

    const recentMedian = percentile(recent, .5);
    const priorMedian = percentile(prior, .5);
    const momentum = (recentMedian - priorMedian) / priorMedian;
    const year = [percentile(history, .1), percentile(history, .9)];
    const recentRange = [percentile(quarter, .1), percentile(quarter, .9)];
    const buyPrice = Math.floor(Math.min(percentile(history, .35), percentile(quarter, .35)));
    const sellPrice = Math.ceil(Math.max(percentile(history, .65), percentile(quarter, .65)));
    const buy = {
      price: buyPrice, minListing: Math.ceil(market / 2), maxListing: Math.floor(market * 95 / 100),
      priceMet: market <= buyPrice, trendMet: momentum >= .05
    };
    const sell = {
      price: sellPrice, minListing: Math.ceil(market * 90 / 100), maxListing: Math.floor(market * 125 / 100),
      priceMet: market >= sellPrice, trendMet: momentum <= -.05
    };
    for (const rule of [buy, sell]) {
      rule.listingMet = low >= rule.minListing && low <= rule.maxListing;
    }
    const distinct = buyPrice < sellPrice;
    const buyEligible = policy.buyEligible && distinct;
    const sellEligible = policy.sellEligible && distinct && earlyExit.withinCap && longerHigh.withinCap;
    buy.eligible = buyEligible; sell.eligible = sellEligible;
    const eligible = buyEligible || sellEligible;
    const originalSellCandidate = policy.sellEligible && distinct && sell.priceMet && sell.trendMet && sell.listingMet;
    const sellBlockedByWindow = recentSellBlocked || (earlyExit.outsideWindow && originalSellCandidate);
    const sellBlockedByLongHigh = longSellBlocked || (originalSellCandidate && earlyExit.withinCap && longerHigh.ready && !longerHigh.withinCap);
    const sellMissingLongHistory = gainMissingLongHistory || policy.sellEligible && !longerHigh.ready && (earlyExit.matched || (originalSellCandidate && earlyExit.withinCap));
    let call = 'Hold';
    let reason = 'Keep the card or wait for a better entry. The price and trend do not support making a trade today.';
    if (historicalGain.triggered) {
      call = 'Sell Now'; reason = historicalGainReason(context);
    } else if (earlyExit.triggered) {
      call = 'Sell Now'; reason = recentExitReason(earlyExit);
    } else if (!distinct) {
      reason = 'Prices have stayed too close together to justify a trade. Wait for a meaningful move.';
    } else if (!eligible) {
      reason = 'Hold: keep the card or wait for a better entry. ' + policy.buyReason + ' ' + policy.sellReason;
    } else if (buyEligible && buy.priceMet && buy.trendMet && buy.listingMet) {
      call = 'Buy Now';
      reason = 'Buy: Market Price is low in both historical ranges, momentum has turned up, and the lowest listing is 5% to 50% below market.';
    } else if (sellEligible && sell.priceMet && sell.trendMet && sell.listingMet) {
      call = 'Sell Now';
      reason = 'Sell: Market Price is high in both historical ranges, momentum has turned down, and the lowest listing is close enough to market to support the price comparison.';
    } else if (buyEligible && buy.priceMet && buy.trendMet) {
      reason = 'Hold: keep the card or wait to buy. The price and rebound qualify, but the lowest listing is outside the Buy range.';
    } else if (sellEligible && sell.priceMet && sell.trendMet) {
      reason = 'Hold: keep the card for now. The original Sell price and trend qualify, but the listing is outside its range and the near-high Sell conditions are not met.';
    } else if (buyEligible && buy.priceMet) {
      reason = 'Wait for an entry. The card is cheap relative to its history. Look for a sustained rebound and a qualifying listing before buying.';
    } else if (sellEligible && sell.priceMet) {
      reason = 'Hold: keep the card at the upper end of the range while waiting for the Sell conditions.';
    } else if (momentum >= .05) {
      reason = 'Keep it for now. Recent prices are rising, so let the price come down before buying.';
    } else if (momentum <= -.05) {
      reason = 'Hold: keep the card for now and wait for prices to stabilize before buying. The Sell conditions are not met.';
    }
    if (call === 'Hold' && sellBlockedByWindow) reason = pastExitReason(earlyExit);
    if (call === 'Hold' && (sellBlockedByLongHigh || sellMissingLongHistory)) reason = longHighReason(longerHigh);
    const originalSellReason = !longerHigh.ready ? 'Sell needs 95 elapsed history days and at least 72 quotes in the last 90 days to verify the longer-term high.'
      : !longerHigh.withinCap ? 'Sell is unavailable more than 10% below the 90-day high reference.'
      : !earlyExit.ready ? 'Sell needs a valid recent-high reference to verify the 5% maximum decline.'
      : earlyExit.outsideWindow ? 'Sell is unavailable beyond the 5% exit window.'
      : distinct ? policy.sellReason : 'The original Sell path needs distinct buy and sell thresholds.';
    return { call, reason, day, market, low, momentum, horizon: 30, evidence: 'full', year, recentRange,
      ...policy, buyEligible, sellEligible: sellEligible || earlyExit.triggered || historicalGain.triggered, eligible: eligible || earlyExit.triggered || historicalGain.triggered,
      earlyExit, priceContext: context, historicalGain, sellBlockedByWindow, sellBlockedByLongHigh, sellMissingLongHistory,
      sellPath: call === 'Sell Now' ? historicalGain.triggered ? 'historical-gain' : earlyExit.triggered ? 'recent-decline' : 'percentile' : null,
      buyReason: distinct ? policy.buyReason : 'Buy needs distinct buy and sell thresholds.',
      originalSellReason,
      sellReason: historicalGain.triggered ? historicalGainReason(context) : earlyExit.triggered ? recentExitReason(earlyExit) : originalSellReason, buy, sell };
  }

  function marketWindow(points, day) {
    const recent = [];
    const prior = [];
    for (let i = points.length - 1; i >= 0; i--) {
      const [date, price] = points[i];
      const age = day - date;
      if (age > 33) break;
      if (age >= 0 && age <= 6) recent.push(price);
      if (age >= 27) prior.push(price);
    }
    if (recent.length < 4 || prior.length < 4) return null;
    const priorMedian = percentile(prior, .5);
    return (percentile(recent, .5) - priorMedian) / priorMedian;
  }

  function sealedQuote(points) {
    const last = points.at(-1);
    const day = last?.[0];
    const market = last?.[1];
    const listing = last?.[2];
    const history = points.filter(point => point[0] < day && point[0] >= day - 90).map(point => point[1]);
    const median = history.length >= 60 ? percentile(history, .5) : null;
    const momentum = marketWindow(points, day);
    return { day, market, listing, median, momentum };
  }

  function analyzeSealedQuote(quote, today, singlesMoves, singlesCount) {
    const { day, market, listing, median, momentum } = quote;
    const singles = singlesMoves.length >= Math.max(10, Math.ceil(singlesCount * .6))
      ? percentile(singlesMoves, .5) : null;
    const result = { day, market, listing, median, momentum, singles, matched: singlesMoves.length, singlesCount };
    const insufficient = reason => ({ ...result, call: 'Insufficient data', reason });
    if (day == null || day > today || today - day > 3) {
      return insufficient('A box quote from the last four UTC dates is required.');
    }
    if (!(listing > 0)) return insufficient('The latest box quote has no lowest listing.');
    if (median == null || momentum == null) {
      return insufficient('The box needs 60 prices in the prior 90 days and four prices near each end of the 30-day trend.');
    }
    if (singles == null) return insufficient('At least 10 singles and 60% of the pullable catalog need comparable prices.');

    const buyPrice = Math.floor(Math.min(market * .95, median * .90));
    const passPrice = Math.ceil(median * (singles <= -.10 ? 1 : 1.10));
    const eligible = momentum >= -.10 && singles >= -.05;
    let call = 'Watch';
    let reason = 'The listing sits between the buy and pass prices.';
    if (listing <= buyPrice && !eligible) {
      const weak = [];
      if (momentum < -.10) weak.push('the box trend reaches −10% or higher');
      if (singles < -.05) weak.push('the singles trend reaches −5% or higher');
      reason = 'The listing meets the buy price. Wait until ' + weak.join(' and ') + '.';
    }
    if (eligible && listing <= buyPrice) {
      call = 'Buy';
      reason = 'The listing is at least 5% below market and 10% below its 90-day median. Box and singles trends meet the buy rule.';
    } else if (listing >= passPrice) {
      call = 'Pass';
      reason = singles <= -.10
        ? 'The listing is at or above its 90-day median while singles are down at least 10%.'
        : 'The listing is at least 10% above its 90-day median.';
    }
    return { ...result, call, reason, buyPrice, passPrice };
  }

  function analyzeSealed(points, today, singlesMoves, singlesCount) {
    return analyzeSealedQuote(sealedQuote(points), today, singlesMoves, singlesCount);
  }

  return { analyze, eligibility, recentExit, priceContext, strategy, analyzeSealed, analyzeSealedQuote, sealedQuote, marketWindow, saleProceeds, defaultShipping, summaryVersion,
    ebaySoldSearch, ebayItemId, summarizeComps, watchTargets };
})();

if (typeof module === 'object' && module.exports) module.exports = OQ_MARKET;
