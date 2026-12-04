// Single source of truth for the Content Value model.
//
// Mixed philosophy:
//   - Subscribe clicks, newsletter signups, and loyal readers use RAW COUNTS
//     — an article that draws 150 loyal readers is better than one that
//     draws 50, regardless of how big its total audience was. These are
//     output/reach metrics: absolute scale is the point, not deflating a
//     big-reach piece just because its loyal readers are a smaller SHARE of
//     a much bigger crowd.
//   - In-market (DFW) share, engagement time, and ad RPM use PER-READER
//     RATES — these are quality signals where efficiency matters regardless
//     of scale.
//   - Engagement is reading time, LIFTED by reader response (Disqus
//     commenters and emoji reactions, as raw counts). Response only ever
//     adds: most articles draw none, and they score on reading time alone.
//
// A confidence factor shrinks scores for very low-traffic articles so a single
// signup from 50 readers doesn't dominate over proven high-volume articles.
//
// Loyal and In-Market were originally one blended dimension (their GA4-derived
// intersection, ga4_loyal_inmarket_pv — see sync/ga4.js). Split into two
// independent dimensions so each strategic signal — repeat readership vs.
// local/DFW-market readership — can be weighted and read on its own, rather
// than one article's low score on one silently dragging down the other.

// Benchmarks: the count/rate that earns a score of 100 on each dimension.
// These are DEFAULTS/fallbacks — the live values are DB-backed settings
// (benchmark_* keys, read via getScoreParams below) so the 30-day
// recalibration check (see utils/benchmarkCheck.js) can propose new values
// without a code deploy. Keep these in sync with whatever's actually live
// when a recalibration is applied, so a fresh install starts from the
// current best understanding, not a stale historical one.
export const DEFAULT_BENCHMARKS = {
  subCount:      5,     // subscribe clicks in 30 days (5 = excellent for one article)
  newsCount:     5,     // newsletter signups in 30 days
  // Loyal (repeat) readers in 30 days. Originally 125 (p90 across a stale
  // dataset at the time), but that let a modestly-good story (~150 loyal
  // readers) max out the dimension at 100 with no room above it — the real
  // best-ever story pulls ~1,400 loyal readers, an order of magnitude more.
  // Raised so 100 means genuinely exceptional, not just "decent."
  loyalCount:    1400,
  inmarketShare: 0.51,  // DFW-area ("in-market") users ÷ total users (p90 ≈ 0.51)
  // Avg engagement seconds. Originally 375 (an old p90), but by the time real
  // data caught up almost 7% of articles were maxing this dimension, with the
  // real p99 at ~812s and the max running to ~10,950s (29x the benchmark) —
  // the same "too easy to max out" pattern as the old Loyal Readers
  // benchmark. Raised to p99 so 100 is a genuinely rare, top-tier result.
  engSeconds:    800,
  // Ad revenue per 1,000 readers ($) — NOTIONAL, not real revenue: ad
  // impressions × a flat assumed CPM (see sync/ga4.js's AD_CPM), per the
  // executive team's call to isolate traffic's ad-supported value from
  // real-world CPM noise. Recalibrated for that switch (p90 ≈ 71, roughly
  // half the old real-revenue-based benchmark of 140) — if AD_CPM ever
  // changes, this benchmark scales linearly with it and should be
  // recalibrated too, or every article's Ad Revenue dimension score will
  // silently shift.
  adRpm:         71,
  // Reader response: either of these on its own is a full response score, and
  // mixes add up. Roughly the p99 of articles in the 30 days to 2026-12-04.
  commenterCount: 5,   // distinct people commenting
  reactionCount:  50,  // Disqus emoji votes
};

// How many Engagement points a full response score adds on top of reading
// time (setting score_response_boost; 0 turns the lift off).
export const DEFAULT_RESPONSE_BOOST = 50;

// Metadata for each benchmark — shared by the recalibration check
// (utils/benchmarkCheck.js, for rounding a computed percentile into a sane
// proposed value) and the Settings UI (label/unit for display). `settingKey`
// is the DB-backed settings row this benchmark reads from.
export const BENCHMARK_META = {
  subCount:      { settingKey: 'benchmark_sub_count',      label: 'Subscribe Clicks',      unit: 'count', round: 1 },
  newsCount:     { settingKey: 'benchmark_news_count',      label: 'Newsletter Signups',    unit: 'count', round: 1 },
  loyalCount:    { settingKey: 'benchmark_loyal_count',     label: 'Loyal Readers',         unit: 'count', round: 10 },
  inmarketShare: { settingKey: 'benchmark_inmarket_share',  label: 'In-Market Share',       unit: 'share', round: 0.01 },
  engSeconds:    { settingKey: 'benchmark_eng_seconds',     label: 'Engagement Seconds',    unit: 'seconds', round: 10 },
  adRpm:         { settingKey: 'benchmark_ad_rpm',          label: 'Ad Revenue per 1,000',  unit: 'dollars', round: 1 },
  commenterCount:{ settingKey: 'benchmark_commenter_count', label: 'Commenters',            unit: 'count', round: 1 },
  reactionCount: { settingKey: 'benchmark_reaction_count',  label: 'Emoji Reactions',       unit: 'count', round: 5 },
};

export function getBenchmarks(settings = {}) {
  const b = {};
  for (const [key, meta] of Object.entries(BENCHMARK_META)) {
    b[key] = parseFloat(settings[meta.settingKey] ?? DEFAULT_BENCHMARKS[key]);
  }
  return b;
}

export function getScoreParams(settings = {}) {
  return {
    wSub:      parseFloat(settings.score_w_subscription ?? 40),
    wLoyal:    parseFloat(settings.score_w_loyal         ?? 15),
    wInmarket: parseFloat(settings.score_w_inmarket      ?? 10),
    wNews:     parseFloat(settings.score_w_newsletter    ?? 15),
    wEng:      parseFloat(settings.score_w_engagement    ?? 15),
    wAd:       parseFloat(settings.score_w_ad_revenue    ?? 5),
    confK:     Math.max(0, parseFloat(settings.score_confidence_k ?? 100)),
    responseBoost: Math.max(0, parseFloat(settings.score_response_boost ?? DEFAULT_RESPONSE_BOOST)),
    benchmarks: getBenchmarks(settings),
  };
}

function signals(snap) {
  return {
    users:      snap.ga4_users               || 0,
    pageviews:  snap.ga4_pageviews           || 0,
    sub:        snap.ga4_subscribe_clicks    || 0,
    newsletter: snap.mf_newsletter_signups   || 0,
    loyalUsers:    snap.ga4_loyal_users      || 0,
    inmarketUsers: snap.ga4_inmarket_pageviews || 0, // DFW-geo active users — see sync/ga4.js Query 2 (field name predates that clarification)
    engagement: snap.ga4_avg_engagement_time || 0,
    ad:         snap.ga4_ad_revenue          || 0,
    // Not on the snapshot: attached from utils/engagement.js's responseInputs().
    commenters: snap.disqus_commenters       || 0,
    reactions:  snap.disqus_reactions        || 0,
  };
}

const cap100 = x => Math.max(0, Math.min(100, x));

// Per-dimension 0-100 sub-scores.
// Reach signals (sub, newsletter, loyal) use raw counts — more is better,
// regardless of total audience size.
// Quality signals (inmarket, engagement, ad) use per-reader rates —
// efficiency matters, not raw volume.
// `benchmarks` defaults to DEFAULT_BENCHMARKS but every real call site
// passes the DB-backed values from getScoreParams()/getBenchmarks() so a
// recalibration (see utils/benchmarkCheck.js) takes effect without a
// code deploy.
export function dimensionScores(snap, benchmarks = DEFAULT_BENCHMARKS, responseBoost = DEFAULT_RESPONSE_BOOST) {
  const s = signals(snap);
  const per1k = s.users > 0 ? 1000 / s.users : 0;
  const reading = cap100(s.engagement / benchmarks.engSeconds * 100);
  const response = cap100((s.commenters / benchmarks.commenterCount + s.reactions / benchmarks.reactionCount) * 100);
  return {
    subscription: cap100(s.sub        / benchmarks.subCount   * 100),
    newsletter:   cap100(s.newsletter / benchmarks.newsCount  * 100),
    loyal:        cap100(s.loyalUsers / benchmarks.loyalCount * 100),
    inmarket:     cap100((s.users > 0 ? s.inmarketUsers / s.users : 0) / benchmarks.inmarketShare * 100),
    engagement:   cap100(reading + response * responseBoost / 100),
    reading,
    response,
    ad:           cap100((s.ad * per1k) / benchmarks.adRpm * 100),
  };
}

// Low-traffic articles can't reliably demonstrate conversion, so we shrink their
// score toward 0 until they accumulate enough readers: users / (users + K).
export function confidence(snap, K) {
  const u = snap.ga4_users || 0;
  if (K <= 0) return u > 0 ? 1 : 0;
  return u / (u + K);
}

function compositeScore(d, p) {
  const totalW = p.wSub + p.wLoyal + p.wInmarket + p.wNews + p.wEng + p.wAd || 1;
  return (
    d.subscription * p.wSub +
    d.loyal        * p.wLoyal +
    d.inmarket     * p.wInmarket +
    d.newsletter   * p.wNews +
    d.engagement   * p.wEng +
    d.ad           * p.wAd
  ) / totalW;
}

export function valueToScore(snap, p) {
  return Math.round(compositeScore(dimensionScores(snap, p.benchmarks, p.responseBoost), p) * confidence(snap, p.confK));
}

// Full breakdown for the detail panel — reconciles exactly with the table score.
export function getValueBreakdown(snap, settings) {
  const p = getScoreParams(settings);
  const d = dimensionScores(snap, p.benchmarks, p.responseBoost);
  const s = signals(snap);
  const conf = confidence(snap, p.confK);
  const composite = compositeScore(d, p);
  return {
    score: Math.round(composite * conf),
    composite: Math.round(composite),
    confidence: conf,
    dimensions: d,
    engagementParts: {
      reading: d.reading, response: d.response, lift: d.engagement - d.reading,
      commenters: s.commenters, reactions: s.reactions,
    },
    weights: { subscription: p.wSub, loyal: p.wLoyal, inmarket: p.wInmarket, newsletter: p.wNews, engagement: p.wEng, ad: p.wAd },
  };
}

// "Lifetime Content Value" — the same model, weights and 0-100 scale fed an
// article's WHOLE life instead of the trailing ~30 days: Subscribe Clicks and
// Newsletter use their combined historical + live totals, and Users/Loyal/
// In-Market/Engagement/Ad-Revenue come from `lifetime` (lifetime_metrics, fed
// by syncGA4Lifetime — GA4 asked for the whole date range at once, so users
// are distinct readers over the article's life). The counts only move up
// (until an article hits a dimension's ceiling); engagement and in-market
// share are rates and can move either way. An article's score stays 0-100;
// it's a magazine issue's TOTAL (the sum over its articles) that can exceed
// 100 — see /by-issue in routes/analytics.js.
//
// Deliberately a SEPARATE score from true_value/dimensionScores() above, not a
// replacement — true_value stays rolling-only and keeps feeding the grouped
// rollups (Sections, Writers, User Needs, Overview, Insights, AI
// Vulnerability), which the VP of Audience Development wants to keep
// reflecting current performance. Lifetime is for judging individual articles
// and magazine issues (Content tab, article detail, Publications) — see
// server/routes/content.js and routes/analytics.js's /by-issue.
//
// `totals` is { subscribeClicksTotal, newsletterSignupsTotal } — the same
// historical+live merge already computed for display everywhere else in the
// app (search this codebase for the "non-overlap merge" pattern) — plus
// `responses`, the article's lifetime { commenters, reactions }.
// `lifetime` is a lifetime_metrics row, or null/undefined for an article it
// hasn't reached yet — that article falls back to its rolling numbers, so it
// still gets a score until the next sync fills it in.
export function shapeForLifetime(snap, totals, lifetime = null) {
  const shaped = {
    ...snap,
    ga4_subscribe_clicks:  totals.subscribeClicksTotal  ?? snap.ga4_subscribe_clicks,
    mf_newsletter_signups: totals.newsletterSignupsTotal ?? snap.mf_newsletter_signups,
    disqus_commenters:     totals.responses?.commenters  ?? snap.disqus_commenters,
    disqus_reactions:      totals.responses?.reactions   ?? snap.disqus_reactions,
  };
  if (!lifetime) return shaped;
  return {
    ...shaped,
    ga4_users:               lifetime.users,
    ga4_pageviews:           lifetime.pageviews,
    ga4_sessions:            lifetime.sessions,
    ga4_loyal_users:         lifetime.loyal_users,
    ga4_inmarket_pageviews:  lifetime.inmarket_users, // DFW users — field name predates that clarification
    ga4_avg_engagement_time: lifetime.avg_engagement_time,
    ga4_ad_revenue:          lifetime.ad_revenue,
  };
}
