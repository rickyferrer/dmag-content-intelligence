import { Router } from 'express';
import { getDb, getSettings } from '../db.js';
import { fetchUsersForRange, fetchLoyalUsersForRange, fetchInMarketUsersForRange, fetchWeeklyUsers } from '../sync/ga4.js';
import { computeTrendRisk } from '../utils/gscTrend.js';
import { pctChange, previousPeriodRange } from '../utils/period.js';
import { CUSTOM_CHANNELS, customChannelFor } from '../utils/channels.js';
import { DATA_START } from '../utils/dataStart.js';
import { resolveWindow, getWindowMetrics } from '../utils/rangeMetrics.js';
import { getIssueSales, getShopifyProducts, getIssueSalesParams, issueSalesScore } from '../utils/issueSales.js';
import express from 'express';
import { requireAdmin } from '../auth.js';
import { attachGroupComments, engagementReport } from '../utils/engagement.js';
import { importShopifyHistory } from '../sync/shopifyCsv.js';

const router = Router();

// Content-strategy metrics: total_content and avg_true_value are inherently
// about articles PUBLISHED in the range (filtered by c.published_at).
// total_newsletter_signups also stays on this per-article approach for now —
// Marfeel's API doesn't yet give us a clean site-wide daily breakdown for it.
//
// `asOf`, when set, pulls each article's most recent snapshot AT OR BEFORE
// that timestamp instead of its latest snapshot overall, which is what makes
// comparing avg_true_value across periods meaningful: GA4 metrics here are a
// rolling trailing-30-day window as of sync time (see sync/ga4.js), so
// comparing "today's snapshot" to "the snapshot from ~30 days ago" for the
// SAME set of articles gives a real trend.
function computeContentSummary(db, dateFrom, dateTo, section, type, userNeed, asOf = null) {
  const dateWhere = [];
  const dateParams = [];
  if (dateFrom)  { dateWhere.push('c.published_at >= ?'); dateParams.push(dateFrom); }
  if (dateTo)    { dateWhere.push('c.published_at <= ?'); dateParams.push(dateTo + 'T23:59:59'); }
  if (section)   { dateWhere.push('c.section = ?'); dateParams.push(section); }
  if (type)      { dateWhere.push('c.content_type = ?'); dateParams.push(type); }
  if (userNeed)  { dateWhere.push('c.user_need = ?'); dateParams.push(userNeed); }
  const dateFilter = dateWhere.length ? 'WHERE ' + dateWhere.join(' AND ') : '';

  const total = db.prepare(`SELECT COUNT(*) as count FROM content c ${dateFilter}`).get(...dateParams);

  const snapshotCutoff = asOf ? 'WHERE snapshot_at <= ?' : '';
  const snapshotParams = asOf ? [asOf] : [];

  const latestSubquery = `
    SELECT wp_id, MAX(snapshot_at) as latest FROM analytics_snapshots ${snapshotCutoff} GROUP BY wp_id
  `;

  // Historical backfill (older than ~30 days before the reference point —
  // "now" for the current period, `asOf` for a prior-period comparison) +
  // the live rolling value, same non-overlap pattern used everywhere else
  // this app totals subscribe clicks / newsletter signups.
  const referenceTime = asOf ? new Date(asOf).getTime() : Date.now();
  const historyCutoff = new Date(referenceTime - 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

  const latest = db.prepare(`
    SELECT
      AVG(CASE WHEN a.true_value > 0 THEN a.true_value END) as avg_true_value,
      SUM(a.ga4_pageviews) as total_pageviews,
      SUM(a.ga4_users) as total_users,
      SUM(a.ga4_loyal_users) as total_loyal_users,
      SUM(a.ga4_inmarket_pageviews) as total_inmarket_users,
      SUM(COALESCE(hs.hist_subscribe_clicks, 0) + COALESCE(a.ga4_subscribe_clicks, 0)) as total_subscribe_clicks,
      SUM(a.ga4_ad_revenue) as total_ad_revenue,
      SUM(COALESCE(h.hist_newsletter_signups, 0) + COALESCE(a.mf_newsletter_signups, 0)) as total_newsletter_signups,
      AVG(a.ga4_avg_engagement_time) as avg_engagement_time,
      COUNT(DISTINCT c.wp_id) as matched_count
    FROM content c
    JOIN (${latestSubquery}) lx ON c.wp_id = lx.wp_id
    JOIN analytics_snapshots a ON a.wp_id = lx.wp_id AND a.snapshot_at = lx.latest
    LEFT JOIN (
      SELECT wp_id, SUM(signups) AS hist_newsletter_signups
      FROM newsletter_history_all
      WHERE period_start < ?
      GROUP BY wp_id
    ) h ON h.wp_id = c.wp_id
    LEFT JOIN (
      SELECT wp_id, SUM(subscribe_clicks) AS hist_subscribe_clicks
      FROM subscribe_clicks_history
      WHERE date < ?
      GROUP BY wp_id
    ) hs ON hs.wp_id = c.wp_id
    ${dateFilter}
  `).get(...snapshotParams, historyCutoff, historyCutoff, ...dateParams);

  return {
    total_content: total.count,
    avg_true_value: latest.avg_true_value || 0,
    total_pageviews: latest.total_pageviews || 0,
    total_users: latest.total_users || 0,
    total_loyal_users: latest.total_loyal_users || 0,
    total_inmarket_users: latest.total_inmarket_users || 0,
    total_subscribe_clicks: latest.total_subscribe_clicks || 0,
    total_ad_revenue: latest.total_ad_revenue || 0,
    total_newsletter_signups: latest.total_newsletter_signups || 0,
    avg_engagement_time: latest.avg_engagement_time || 0,
    matched_count: latest.matched_count || 0,
  };
}

// Site-wide traffic by calendar date — independent of which articles were
// published in the range. This is what makes "Users"/"Loyal Users" correct
// for a date range with no new posts (e.g. a weekend): the site still had
// real readers that day even though nothing new went out. Only valid when
// there's no section/type filter, since site_daily_metrics has no such
// breakdown — those views fall back to the per-article numbers instead.
//
// Users/loyal users are fetched LIVE from GA4 with a single consolidated
// date range rather than summed from the daily table. They're distinct-count
// metrics, not additive event counts like pageviews/clicks — summing per-day
// snapshots across a range over-counts every repeat visitor once per day
// they showed up (a reader active 15 of 30 days would be counted 15 times,
// not once). That's especially severe for loyal users, since "loyal" is by
// definition a repeat visitor. Pageviews/subscribe_clicks/ad_revenue ARE
// genuinely additive, so those still come from the fast pre-aggregated table.
async function computeTrafficSummary(db, dateFrom, dateTo) {
  const where = [];
  const params = [];
  if (dateFrom) { where.push('date >= ?'); params.push(dateFrom); }
  if (dateTo)   { where.push('date <= ?'); params.push(dateTo); }
  const filter = where.length ? 'WHERE ' + where.join(' AND ') : '';

  const row = db.prepare(`
    SELECT
      SUM(pageviews) as total_pageviews,
      SUM(subscribe_clicks) as total_subscribe_clicks,
      SUM(ad_revenue) as total_ad_revenue,
      SUM(newsletter_signups) as total_newsletter_signups,
      AVG(avg_engagement_time) as avg_engagement_time,
      COUNT(*) as day_count
    FROM site_daily_metrics
    ${filter}
  `).get(...params);

  const [total_users, rawLoyalUsers, rawInmarketUsers] = await Promise.all([
    fetchUsersForRange(dateFrom, dateTo),
    fetchLoyalUsersForRange(dateFrom, dateTo),
    fetchInMarketUsersForRange(dateFrom, dateTo),
  ]);

  return {
    total_users,
    total_loyal_users: Math.min(rawLoyalUsers, total_users), // cap, same rationale as the per-article sync
    total_inmarket_users: Math.min(rawInmarketUsers, total_users), // same cap rationale
    total_pageviews: row.total_pageviews || 0,
    total_subscribe_clicks: row.total_subscribe_clicks || 0,
    total_ad_revenue: row.total_ad_revenue || 0,
    total_newsletter_signups: row.total_newsletter_signups || 0,
    avg_engagement_time: row.avg_engagement_time || 0,
    day_count: row.day_count || 0,
  };
}

// Shared aggregate query for grouped leaderboards (by-section, by-writer) —
// groupCol is a raw SQL column reference (e.g. 'c.section'), only ever
// called with a hardcoded value from this file, never user input.
//
// `asOf`, when set, uses each article's snapshot AT OR BEFORE that time
// instead of its latest, and shifts the historical/live split to match — the
// same pattern as computeContentSummary. The previous-period query needs this:
// every metric here is a rolling trailing-30-day figure, so an article
// published 30–60 days ago read from TODAY's snapshot has mostly aged out of
// the window and looks tiny next to a fresh one, inflating every comparison
// by hundreds of percent. Read as of the end of its own period instead, it's
// measured over the same early-life window as the current cohort.
// `matched_count` = articles that actually had a snapshot to read.
function fetchGroupedAggregates(db, groupCol, groupAlias, whereSql, params, asOf = null) {
  const snapshotCutoff = asOf ? 'WHERE snapshot_at <= ?' : '';
  const snapshotParams = asOf ? [asOf] : [];
  const historyCutoff = new Date((asOf ? new Date(asOf).getTime() : Date.now()) - 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  return db.prepare(`
    SELECT
      ${groupCol} AS ${groupAlias},
      COUNT(c.wp_id)              AS article_count,
      COUNT(a.wp_id)              AS matched_count,
      SUM(a.true_value)           AS total_true_value,
      -- Excludes true_value = 0 (excluded-from-scoring or not enough
      -- traffic yet) so an average isn't dragged down by pieces that were
      -- never meant to carry a real score — same convention Overview's
      -- KPI card, Insights, and the Writers tab already use.
      AVG(CASE WHEN a.true_value > 0 THEN a.true_value END) AS avg_true_value,
      SUM(a.ga4_users)            AS total_users,
      SUM(a.ga4_loyal_users)      AS total_loyal_users,
      SUM(a.ga4_pageviews)        AS total_pageviews,
      SUM(COALESCE(hs.hist_subscribe_clicks, 0) + COALESCE(a.ga4_subscribe_clicks, 0)) AS total_subscribe_clicks,
      AVG(a.ga4_avg_engagement_time) AS avg_engagement_time,
      SUM(COALESCE(h.hist_newsletter_signups, 0) + COALESCE(a.mf_newsletter_signups, 0)) AS total_newsletter_signups
    FROM content c
    LEFT JOIN (
      SELECT wp_id, MAX(snapshot_at) AS latest FROM analytics_snapshots ${snapshotCutoff} GROUP BY wp_id
    ) lx ON c.wp_id = lx.wp_id
    LEFT JOIN analytics_snapshots a ON a.wp_id = lx.wp_id AND a.snapshot_at = lx.latest
    LEFT JOIN (
      SELECT wp_id, SUM(signups) AS hist_newsletter_signups
      FROM newsletter_history_all
      WHERE period_start < ?
      GROUP BY wp_id
    ) h ON h.wp_id = c.wp_id
    LEFT JOIN (
      SELECT wp_id, SUM(subscribe_clicks) AS hist_subscribe_clicks
      FROM subscribe_clicks_history
      WHERE date < ?
      GROUP BY wp_id
    ) hs ON hs.wp_id = c.wp_id
    WHERE ${whereSql}
    GROUP BY ${groupCol}
  `).all(...snapshotParams, historyCutoff, historyCutoff, ...params);
}

// Per-group traffic measured over a date window instead of the stored
// trailing-30-day snapshot (see utils/rangeMetrics.js). Content Value
// (true_value) is NOT recomputed — it keeps its rolling-30-day meaning, and
// only the raw traffic columns below follow the range.
const WINDOW_METRICS = [
  'total_users', 'total_loyal_users', 'total_pageviews', 'avg_pageviews',
  'total_subscribe_clicks', 'total_newsletter_signups', 'avg_engagement_time',
];

async function windowedGroupTotals(db, groupCol, whereSql, params, win) {
  const metrics = win.empty ? new Map() : await getWindowMetrics(win.from, win.to);
  const members = db.prepare(`SELECT ${groupCol} AS g, c.wp_id FROM content c WHERE ${whereSql}`).all(...params);
  const out = new Map();
  for (const { g, wp_id } of members) {
    if (!out.has(g)) out.set(g, { n: 0, users: 0, loyal: 0, pv: 0, sub: 0, news: 0, engSum: 0, engN: 0 });
    const t = out.get(g);
    t.n++;
    const m = metrics.get(wp_id);
    if (!m) continue;
    t.users += m.users; t.loyal += m.loyal_users; t.pv += m.pageviews;
    t.sub += m.subscribe_clicks; t.news += m.newsletter_signups;
    if (m.users > 0) { t.engSum += m.avg_engagement_time; t.engN++; }
  }
  return out;
}

// Overwrites the traffic fields of grouped rows with the window's totals.
async function applyWindowToGroups(db, rows, groupCol, groupKey, whereSql, params, win) {
  const totals = await windowedGroupTotals(db, groupCol, whereSql, params, win);
  for (const r of rows) {
    const t = totals.get(r[groupKey]) || { n: 0, users: 0, loyal: 0, pv: 0, sub: 0, news: 0, engSum: 0, engN: 0 };
    r.total_users = t.users;
    r.total_loyal_users = t.loyal;
    r.total_pageviews = t.pv;
    r.avg_pageviews = t.n ? t.pv / t.n : 0;
    r.total_subscribe_clicks = t.sub;
    r.total_newsletter_signups = t.news;
    r.avg_engagement_time = t.engN ? t.engSum / t.engN : 0;
  }
  return rows;
}

// Applies the range window to `rows` when the range isn't the default
// trailing 30 days. Returns the window used, or null when the stored snapshot
// figures stand (default range, or GA4 unavailable).
async function tryWindow(db, rows, groupCol, groupKey, whereSql, params, dateFrom, dateTo) {
  const win = resolveWindow(dateFrom, dateTo);
  if (!win) return null;
  try {
    await applyWindowToGroups(db, rows, groupCol, groupKey, whereSql, params, win);
    return win;
  } catch (err) {
    console.error('[Server] windowed group metrics failed, using snapshot:', err.message);
    return null;
  }
}

// Same for the previous period's rows. `ok` is false when the prior window
// reaches back before DATA_START (the data isn't there to compare against).
async function tryPrevWindow(db, prevRows, groupCol, groupKey, whereSql, params, prevPeriod, win) {
  if (!win) return null;
  const ok = prevPeriod.from >= DATA_START;
  if (!ok) return { ok };
  try {
    const pw = resolveWindow(prevPeriod.from, prevPeriod.to) || { from: prevPeriod.from, to: prevPeriod.to };
    await applyWindowToGroups(db, prevRows, groupCol, groupKey, whereSql, params, pw);
    return { ok };
  } catch (err) {
    console.error('[Server] windowed prior group metrics failed:', err.message);
    return { ok: false };
  }
}

const COMPARABLE_METRICS = [
  'article_count', 'total_true_value', 'avg_true_value', 'total_users',
  'total_loyal_users', 'total_pageviews', 'total_subscribe_clicks',
  'total_newsletter_signups', 'avg_engagement_time',
];

// Attaches a `changes` object (% change per metric) to each row by matching
// against a same-shape previous-period row set on groupKey. `changes` is
// null for a row with no counterpart in the previous period (e.g. a writer
// who published nothing last period) — nothing to compare against, not a
// 0% change. article_count is a plain count of what was published, so it's
// always comparable; every other metric comes from analytics snapshots, and
// is only compared when at least half of that period's articles have a
// snapshot from the end of their own period (see fetchGroupedAggregates'
// `asOf` — snapshots are only retained SNAPSHOT_RETENTION_DAYS (scheduler.js),
// so a range that began further back than that has nothing valid to compare against, and
// comparing against today's aged-out numbers instead is what produced
// +1,000% "growth"). Omitted metrics are undefined, which ChangeBadge
// renders as nothing.
function attachChanges(rows, groupKey, prevRows, { windowed = false, windowOk = false } = {}) {
  const prevMap = Object.fromEntries(prevRows.map(r => [r[groupKey], r]));
  return rows.map(r => {
    const prev = prevMap[r[groupKey]];
    if (!prev) return { ...r, changes: null };
    const changes = { article_count: pctChange(r.article_count, prev.article_count) };
    const covered = prev.article_count > 0 && prev.matched_count / prev.article_count >= 0.5;
    for (const m of COMPARABLE_METRICS) {
      if (m === 'article_count') continue;
      // Windowed traffic columns compare against the prior period measured
      // over the prior window; Content Value still needs a snapshot.
      const ok = windowed && WINDOW_METRICS.includes(m) ? windowOk : covered;
      if (ok) changes[m] = pctChange(r[m], prev[m]);
    }
    return { ...r, changes };
  });
}

// True when the previous period had enough snapshot coverage overall for
// metric comparisons to mean anything — lets the UI say so when it's false.
function metricsComparable(prevRows) {
  const total = prevRows.reduce((n, r) => n + r.article_count, 0);
  const matched = prevRows.reduce((n, r) => n + r.matched_count, 0);
  return total > 0 && matched / total >= 0.5;
}

// GET /api/analytics/summary
router.get('/summary', async (req, res) => {
  try {
    const db = getDb();
    const { dateFrom, dateTo, section, type, userNeed } = req.query;

    const contentCurrent = computeContentSummary(db, dateFrom, dateTo, section, type, userNeed);
    const useSiteWide = !section && !type && !userNeed;
    const trafficCurrent = useSiteWide ? await computeTrafficSummary(db, dateFrom, dateTo) : null;

    const current = {
      total_content: contentCurrent.total_content,
      avg_true_value: contentCurrent.avg_true_value,
      total_pageviews: useSiteWide ? trafficCurrent.total_pageviews : contentCurrent.total_pageviews,
      total_users: useSiteWide ? trafficCurrent.total_users : contentCurrent.total_users,
      total_loyal_users: useSiteWide ? trafficCurrent.total_loyal_users : contentCurrent.total_loyal_users,
      total_inmarket_users: useSiteWide ? trafficCurrent.total_inmarket_users : contentCurrent.total_inmarket_users,
      total_subscribe_clicks: useSiteWide ? trafficCurrent.total_subscribe_clicks : contentCurrent.total_subscribe_clicks,
      total_ad_revenue: useSiteWide ? trafficCurrent.total_ad_revenue : contentCurrent.total_ad_revenue,
      total_newsletter_signups: useSiteWide ? trafficCurrent.total_newsletter_signups : contentCurrent.total_newsletter_signups,
      avg_engagement_time: useSiteWide ? trafficCurrent.avg_engagement_time : contentCurrent.avg_engagement_time,
    };
    // Displayed as a rate (In-Market %), not a raw count like total_loyal_users
    // — so its "change" badge should reflect the rate moving, not the
    // headcount moving (a rate can hold steady even while both numbers grow).
    // See where `changes.inmarket_pct` is computed the same way below.
    current.inmarket_pct = current.total_users > 0 ? (current.total_inmarket_users / current.total_users) * 100 : 0;

    // Only compute a comparison when there's an explicit range to derive a
    // duration from — "all time" has no meaningful "N days ago".
    let changes = {};
    let previous_period = null;
    if (dateFrom && dateTo) {
      const from = new Date(dateFrom + 'T00:00:00Z');
      const to = new Date(dateTo + 'T00:00:00Z');
      const durationDays = Math.max(1, Math.round((to.getTime() - from.getTime()) / (24 * 60 * 60 * 1000)));

      // The comparison window, exposed to the client so the UI can label
      // the % badges with what they're actually being compared against
      // instead of leaving it implicit.
      const fmtDate = (d) => d.toISOString().slice(0, 10);
      const priorTo = new Date(from.getTime() - 24 * 60 * 60 * 1000);
      const priorFrom = new Date(priorTo.getTime() - durationDays * 24 * 60 * 60 * 1000);
      previous_period = { from: fmtDate(priorFrom), to: fmtDate(priorTo) };

      // Content-side previous period (avg_true_value, newsletter signups):
      // same cohort of articles, snapshot from ~N days ago.
      const asOf = new Date(Date.now() - durationDays * 24 * 60 * 60 * 1000).toISOString();
      const contentPrevious = computeContentSummary(db, dateFrom, dateTo, section, type, userNeed, asOf);
      const contentCoverage = contentCurrent.total_content > 0
        ? contentPrevious.matched_count / contentCurrent.total_content
        : 0;

      if (contentCoverage >= 0.5) {
        changes.avg_true_value = pctChange(contentCurrent.avg_true_value, contentPrevious.avg_true_value);
      }

      if (useSiteWide) {
        // Traffic-side previous period: a real shifted calendar window.
        const trafficPrevious = await computeTrafficSummary(db, fmtDate(priorFrom), fmtDate(priorTo));

        // Users/loyal users are live GA4 queries — always an exact count for
        // whatever range was requested, no historical-depth gating needed.
        changes.total_users = pctChange(current.total_users, trafficPrevious.total_users);
        changes.total_loyal_users = pctChange(current.total_loyal_users, trafficPrevious.total_loyal_users);
        const trafficPreviousPct = trafficPrevious.total_users > 0 ? (trafficPrevious.total_inmarket_users / trafficPrevious.total_users) * 100 : 0;
        changes.inmarket_pct = pctChange(current.inmarket_pct, trafficPreviousPct);

        // Pageviews/subscribe_clicks/ad_revenue/newsletter still come from the
        // pre-aggregated daily table, so still need the depth check.
        const expectedDays = durationDays + 1;
        const trafficCoverage = trafficPrevious.day_count / expectedDays;
        if (trafficCoverage >= 0.5) {
          changes.total_subscribe_clicks = pctChange(current.total_subscribe_clicks, trafficPrevious.total_subscribe_clicks);
          changes.total_ad_revenue = pctChange(current.total_ad_revenue, trafficPrevious.total_ad_revenue);
          changes.total_newsletter_signups = pctChange(current.total_newsletter_signups, trafficPrevious.total_newsletter_signups);
        }
      } else if (contentCoverage >= 0.5) {
        // Section/type-scoped view — no site-wide breakdown available, so
        // fall back to the per-article comparison for these too.
        changes.total_users = pctChange(current.total_users, contentPrevious.total_users);
        changes.total_newsletter_signups = pctChange(current.total_newsletter_signups, contentPrevious.total_newsletter_signups);
        changes.total_loyal_users = pctChange(current.total_loyal_users, contentPrevious.total_loyal_users);
        const contentPreviousPct = contentPrevious.total_users > 0 ? (contentPrevious.total_inmarket_users / contentPrevious.total_users) * 100 : 0;
        changes.inmarket_pct = pctChange(current.inmarket_pct, contentPreviousPct);
        changes.total_subscribe_clicks = pctChange(current.total_subscribe_clicks, contentPrevious.total_subscribe_clicks);
        changes.total_ad_revenue = pctChange(current.total_ad_revenue, contentPrevious.total_ad_revenue);
      }
    }

    res.json({ ...current, changes, previous_period });
  } catch (err) {
    // GA4 (or any other external call in here) failing shouldn't take the
    // whole server down — see server/index.js's unhandledRejection note.
    console.error('[Server] /api/analytics/summary error:', err.message);
    res.status(500).json({ error: 'Failed to load summary', message: err.message });
  }
});

// GET /api/analytics/engagement — reader comments (Disqus) for a date range,
// by the day each comment was posted, plus a longer trend for the chart.
router.get('/engagement', (req, res) => {
  try {
    const { dateFrom, dateTo, section, type, userNeed } = req.query;
    const grain = ['week', 'month', 'all'].includes(req.query.grain) ? req.query.grain : 'month';
    res.json(engagementReport(getDb(), { dateFrom, dateTo, section, type, userNeed, grain }));
  } catch (err) {
    console.error('[Server] /api/analytics/engagement error:', err.message);
    res.status(500).json({ error: 'Failed to load engagement', message: err.message });
  }
});

// GET /api/analytics/by-need
router.get('/by-need', async (req, res) => {
  try {
  const db = getDb();
  const { dateFrom, dateTo, section, type, writer, userNeed } = req.query;

  const dateWhere = ['c.user_need IS NOT NULL'];
  const dateParams = [];
  if (dateFrom)  { dateWhere.push('c.published_at >= ?'); dateParams.push(dateFrom); }
  if (dateTo)    { dateWhere.push('c.published_at <= ?'); dateParams.push(dateTo + 'T23:59:59'); }
  if (section)   { dateWhere.push('c.section = ?'); dateParams.push(section); }
  if (type)      { dateWhere.push('c.content_type = ?'); dateParams.push(type); }
  if (writer)    { dateWhere.push('c.writer = ?'); dateParams.push(writer); }
  if (userNeed)  { dateWhere.push('c.user_need = ?'); dateParams.push(userNeed); }
  const where = 'WHERE ' + dateWhere.join(' AND ');

  const rows = db.prepare(`
    SELECT
      c.user_need,
      COUNT(c.wp_id) as article_count,
      AVG(a.true_value) as avg_true_value,
      SUM(a.true_value) as total_true_value,
      AVG(a.ga4_pageviews) as avg_pageviews,
      SUM(a.ga4_pageviews) as total_pageviews,
      AVG(a.ga4_avg_engagement_time) as avg_engagement_time,
      SUM(COALESCE(hs.hist_subscribe_clicks, 0) + COALESCE(a.ga4_subscribe_clicks, 0)) as total_subscribe_clicks,
      SUM(COALESCE(h.hist_newsletter_signups, 0) + COALESCE(a.mf_newsletter_signups, 0)) as total_newsletter_signups,
      AVG(c.user_need_confidence) as avg_confidence
    FROM content c
    LEFT JOIN (
      SELECT wp_id, MAX(snapshot_at) as latest FROM analytics_snapshots GROUP BY wp_id
    ) lx ON c.wp_id = lx.wp_id
    LEFT JOIN analytics_snapshots a ON a.wp_id = lx.wp_id AND a.snapshot_at = lx.latest
    LEFT JOIN (
      SELECT wp_id, SUM(signups) AS hist_newsletter_signups
      FROM newsletter_history_all
      WHERE period_start < date('now', '-30 days')
      GROUP BY wp_id
    ) h ON h.wp_id = c.wp_id
    LEFT JOIN (
      SELECT wp_id, SUM(subscribe_clicks) AS hist_subscribe_clicks
      FROM subscribe_clicks_history
      WHERE date < date('now', '-30 days')
      GROUP BY wp_id
    ) hs ON hs.wp_id = c.wp_id
    ${where}
    GROUP BY c.user_need
    ORDER BY total_true_value DESC
  `).all(...dateParams);

  // Find top performing article per need
  const topArticles = db.prepare(`
    SELECT c.user_need, c.wp_id, c.title, c.url, c.cover_image_url, a.true_value
    FROM content c
    JOIN (
      SELECT wp_id, MAX(snapshot_at) as latest FROM analytics_snapshots GROUP BY wp_id
    ) lx ON c.wp_id = lx.wp_id
    JOIN analytics_snapshots a ON a.wp_id = lx.wp_id AND a.snapshot_at = lx.latest
    ${where}
    ORDER BY a.true_value DESC
  `).all(...dateParams);

  const topByNeed = {};
  for (const art of topArticles) {
    if (!topByNeed[art.user_need]) topByNeed[art.user_need] = art;
  }

  await tryWindow(db, rows, 'c.user_need', 'user_need', dateWhere.join(' AND '), dateParams, dateFrom, dateTo);

  const result = rows.map(r => ({
    ...r,
    top_article: topByNeed[r.user_need] || null,
  }));

  res.json(result);
  } catch (err) {
    console.error('[Server] /api/analytics/by-need error:', err.message);
    res.status(500).json({ error: 'Failed to load user needs', message: err.message });
  }
});

// GET /api/analytics/scatter
router.get('/scatter', (req, res) => {
  const db = getDb();
  const { dateFrom, dateTo, section, type, userNeed } = req.query;

  const where = ['c.user_need IS NOT NULL'];
  const params = [];
  if (dateFrom) { where.push('c.published_at >= ?'); params.push(dateFrom); }
  if (dateTo)   { where.push('c.published_at <= ?'); params.push(dateTo + 'T23:59:59'); }
  if (section)  { where.push('c.section = ?');       params.push(section); }
  if (type)     { where.push('c.content_type = ?');  params.push(type); }
  if (userNeed) { where.push('c.user_need = ?');     params.push(userNeed); }

  const rows = db.prepare(`
    SELECT
      c.user_need,
      COUNT(c.wp_id) as article_count,
      AVG(a.true_value) as avg_true_value,
      SUM(a.ga4_pageviews) as total_pageviews,
      AVG(a.ga4_avg_engagement_time) as avg_engagement
    FROM content c
    LEFT JOIN (
      SELECT wp_id, MAX(snapshot_at) as latest FROM analytics_snapshots GROUP BY wp_id
    ) lx ON c.wp_id = lx.wp_id
    LEFT JOIN analytics_snapshots a ON a.wp_id = lx.wp_id AND a.snapshot_at = lx.latest
    WHERE ${where.join(' AND ')}
    GROUP BY c.user_need
  `).all(...params);

  res.json(rows);
});

// GET /api/analytics/trend
router.get('/trend', (req, res) => {
  const db = getDb();
  const { days = 30 } = req.query;

  const rows = db.prepare(`
    SELECT
      DATE(snapshot_at) as date,
      AVG(CASE WHEN true_value > 0 THEN true_value END) as avg_true_value,
      SUM(ga4_pageviews) as total_pageviews,
      SUM(ga4_subscribe_clicks) as total_subscribe_clicks,
      COUNT(DISTINCT wp_id) as content_count
    FROM analytics_snapshots
    WHERE snapshot_at >= datetime('now', '-' || ? || ' days')
    GROUP BY DATE(snapshot_at)
    ORDER BY date ASC
  `).all(parseInt(days));

  res.json(rows);
});

// ── Overview card trends ─────────────────────────────────────────────────────
// GET /api/analytics/overview-trend?metric=<key>[&section=&type=&userNeed=]
//
// Weekly trend (Mon–Sun) for one of the Overview tab's top cards, over the
// last 13 full weeks plus the current partial week. Weekly, not daily: it's
// smooth enough to read at a glance, and it's the only grain at which the
// distinct-count metrics (users / loyal / in-market) are exact — each week is
// its own GA4 query, because summing daily unique-user counts would count a
// reader once per day they showed up (see computeTrafficSummary's comment).
//
// Where each metric's history comes from:
//   total_content ........ content.published_at (exact, full history)
//   avg_true_value ....... analytics_snapshots, one row/article/day — only as
//                          far back as snapshots exist (daily since ~Aug 22,
//                          2026), so early weeks come back null
//   total_users, loyal_users, inmarket_pct
//                          live GA4, one weekly-unique query (cached 10 min)
//   subscribe_clicks, ad_revenue, newsletter_signups
//                          site_daily_metrics, summed per week
//
// Section/type/need filters apply only to the two content-based metrics —
// site_daily_metrics and GA4 have no such breakdown. `filters_ignored` tells
// the client when a filter was sent but couldn't be honored.
//
// A point's `value` is null when that week has no data (before history
// starts), and `partial` is true for the in-progress current week.

// Dates before which a metric has no site-wide history, even though the
// site_daily_metrics row exists (it defaults to 0). Matches the Overview
// card's own caption ("tracking began Jul 20, 2026"). It was Jul 21 until
// the daily series was corrected for being labeled one day late (see db.js):
// the first capture ran Jul 21 but recorded Jul 20.
const NEWSLETTER_SITE_TRACKING_START = '2026-07-20';

// A change in HOW a metric is computed, not in what readers did, drawn as a
// marker on the chart (and the panel stops showing a week-over-week % across
// it). Empty on purpose right now: the Sep 25 GA4 sync fix steps down the
// all-articles average sharply, but Avg Content Value here is the card's
// recently-published cohort, which that fix barely touches (21.1 -> 21.2
// across it in production), so a marker there would claim a drop that isn't
// there. Add an entry, keyed by metric, when a real discontinuity shows up:
//   { date: 'YYYY-MM-DD', label: 'short name', note: 'why the numbers jump' }
const OVERVIEW_TREND_BREAKS = {};

const OVERVIEW_TREND_METRICS = {
  total_content:      { label: 'Total Content Items', unit: 'count',    about: 'Articles published per week.', filtersApply: true },
  avg_true_value:     { label: 'Avg Content Value',   unit: 'score',    about: null /* built per request — depends on the card's window, see below */, filtersApply: true },
  total_users:        { label: 'Total Users',         unit: 'count',    about: 'Unique readers per week (Google Analytics). Someone who visits in several weeks counts once in each, so the weeks don’t add up to the card’s period total.', filtersApply: false },
  loyal_users:        { label: 'Loyal Users',         unit: 'count',    about: 'Unique readers in GA4’s “3 or more sessions, last 30 days” audience who visited that week.', filtersApply: false },
  inmarket_pct:       { label: 'In-Market %',         unit: 'percent',  about: 'Share of each week’s unique readers located in the DFW area, from GA4 geo data.', filtersApply: false },
  subscribe_clicks:   { label: 'Subscribe Clicks',    unit: 'count',    about: 'Subscribe-click events per week (GA4), site-wide.', filtersApply: false },
  newsletter_signups: { label: 'Newsletter Signups',  unit: 'count',    about: 'Newsletter signups per week (Marfeel), site-wide. Site-wide tracking began Jul 20, 2026, so earlier weeks are blank.', filtersApply: false },
  ad_revenue:         { label: 'Ad Revenue',          unit: 'currency', about: 'Potential ad revenue per week — ad impressions × a flat assumed CPM, not real tracked revenue.', filtersApply: false },
};

const OVERVIEW_TREND_WEEKS = 13; // full weeks shown before the current partial one
const DAY_MS = 24 * 60 * 60 * 1000;
const isoDay = (d) => d.toISOString().slice(0, 10);
const addDaysISO = (iso, n) => isoDay(new Date(new Date(iso + 'T00:00:00Z').getTime() + n * DAY_MS));
const mondayOf = (iso) => {
  const d = new Date(iso + 'T00:00:00Z');
  return isoDay(new Date(d.getTime() - ((d.getUTCDay() + 6) % 7) * DAY_MS));
};
// '202640' (GA4 isoYearIsoWeek) → that ISO week's Monday. ISO week 1 is the
// week containing Jan 4th.
const isoWeekToMonday = (isoWeek) => {
  const year = parseInt(isoWeek.slice(0, 4), 10), week = parseInt(isoWeek.slice(4), 10);
  return addDaysISO(mondayOf(`${year}-01-04`), (week - 1) * 7);
};

// Weekly unique-user rows from GA4 are the slow part, and three cards share
// them — cache so flipping between Total Users / Loyal / In-Market is instant.
const weeklyUsersCache = new Map();
async function cachedWeeklyUsers(from, to) {
  const key = `${from}|${to}`;
  const hit = weeklyUsersCache.get(key);
  if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.rows;
  const rows = await fetchWeeklyUsers(from, to);
  weeklyUsersCache.set(key, { at: Date.now(), rows });
  return rows;
}

router.get('/overview-trend', async (req, res) => {
  try {
    const db = getDb();
    const { metric, section, type, userNeed } = req.query;
    // Avg Content Value only: the card's "Published" window length in days (omitted = All time).
    const windowDays = parseInt(req.query.windowDays, 10) > 0 ? parseInt(req.query.windowDays, 10) : null;
    const def = OVERVIEW_TREND_METRICS[metric];
    if (!def) return res.status(400).json({ error: `metric must be one of: ${Object.keys(OVERVIEW_TREND_METRICS).join(', ')}` });

    // Week buckets: 13 full weeks + the current one (through today).
    const today = isoDay(new Date());
    const currentMonday = mondayOf(today);
    const firstMonday = addDaysISO(currentMonday, -7 * OVERVIEW_TREND_WEEKS);
    const weeks = [];
    for (let start = firstMonday; start <= today; start = addDaysISO(start, 7)) {
      const fullEnd = addDaysISO(start, 6);
      const partial = fullEnd > today;
      weeks.push({ week_start: start, week_end: partial ? today : fullEnd, partial, days_in_bucket: partial ? Math.round((new Date(today) - new Date(start)) / DAY_MS) + 1 : 7 });
    }
    const weekIndex = (iso) => weeks.findIndex(w => iso >= w.week_start && iso <= addDaysISO(w.week_start, 6));

    const filtersSent = !!(section || type || userNeed);
    const filtersApplied = def.filtersApply && filtersSent;
    const values = weeks.map(() => ({ value: null, days_with_data: 0 }));

    if (metric === 'total_content' || metric === 'avg_true_value') {
      const where = [], params = [];
      if (section)  { where.push('c.section = ?');   params.push(section); }
      if (type)     { where.push('c.content_type = ?'); params.push(type); }
      if (userNeed) { where.push('c.user_need = ?');  params.push(userNeed); }

      if (metric === 'total_content') {
        const rows = db.prepare(`
          SELECT DATE(c.published_at) AS d, COUNT(*) AS n FROM content c
          WHERE c.published_at >= ? AND c.published_at <= ? ${where.map(w => 'AND ' + w).join(' ')}
          GROUP BY d
        `).all(firstMonday, today + 'T23:59:59', ...params);
        for (const r of rows) { const i = weekIndex(r.d); if (i >= 0) values[i].value = (values[i].value || 0) + r.n; }
        // Publishing counts are exact for every day, so every week has data.
        values.forEach((v, i) => { v.value = v.value || 0; v.days_with_data = weeks[i].days_in_bucket; });
      } else {
        // The card shows the average Content Value of articles PUBLISHED in
        // its window (Last 30 days by default), read from their latest
        // snapshot. So each point here is what the card would have shown on
        // that day: only articles published in the `windowDays` days up to
        // that snapshot's date, valued by that day's snapshot. (Averaging
        // every article's snapshot instead — ~9,500 mostly old, low-traffic
        // pieces — lands at a completely different number than the card.)
        // A week's point is its last snapshot day, i.e. the state at week end.
        const rows = db.prepare(`
          SELECT DATE(a.snapshot_at) AS d, AVG(CASE WHEN a.true_value > 0 THEN a.true_value END) AS v
          FROM analytics_snapshots a
          JOIN content c ON c.wp_id = a.wp_id
          WHERE a.snapshot_at >= ?
            AND DATE(c.published_at) <= DATE(a.snapshot_at)
            ${windowDays ? 'AND julianday(DATE(a.snapshot_at)) - julianday(DATE(c.published_at)) < ?' : ''}
            ${where.map(w => 'AND ' + w).join(' ')}
          GROUP BY d
        `).all(firstMonday, ...(windowDays ? [windowDays] : []), ...params);
        const lastDay = weeks.map(() => null);
        for (const r of rows) {
          const i = weekIndex(r.d);
          if (i >= 0 && r.v != null && (lastDay[i] == null || r.d > lastDay[i].d)) lastDay[i] = r;
        }
        lastDay.forEach((r, i) => { if (r) { values[i].value = r.v; values[i].days_with_data = weeks[i].days_in_bucket; } });
      }
    } else if (metric === 'total_users' || metric === 'loyal_users' || metric === 'inmarket_pct') {
      const gaRows = await cachedWeeklyUsers(firstMonday, today);
      for (const r of gaRows) {
        const i = weekIndex(isoWeekToMonday(r.iso_week));
        if (i < 0) continue;
        values[i].value = metric === 'total_users' ? r.users
          : metric === 'loyal_users' ? r.loyal_users
          : (r.users > 0 ? (r.inmarket_users / r.users) * 100 : null);
        values[i].days_with_data = weeks[i].days_in_bucket;
      }
    } else {
      const col = { subscribe_clicks: 'subscribe_clicks', ad_revenue: 'ad_revenue', newsletter_signups: 'newsletter_signups' }[metric];
      const startFloor = metric === 'newsletter_signups' ? NEWSLETTER_SITE_TRACKING_START : firstMonday;
      const rows = db.prepare(`SELECT date, ${col} AS v FROM site_daily_metrics WHERE date >= ? AND date <= ?`)
        .all(startFloor > firstMonday ? startFloor : firstMonday, today);
      for (const r of rows) {
        const i = weekIndex(r.date);
        if (i < 0) continue;
        values[i].value = (values[i].value || 0) + (r.v || 0);
        values[i].days_with_data++;
      }
    }

    const points = weeks.map((w, i) => ({ ...w, value: values[i].value, days_with_data: values[i].days_with_data }));
    const firstWithData = points.find(p => p.value != null);
    res.json({
      metric, label: def.label, unit: def.unit, granularity: 'week',
      about: metric === 'avg_true_value'
        ? `What the card would have shown at the end of each week: the average Content Value of articles published in the ${windowDays ? `${windowDays} days` : 'whole archive'} up to that day, valued by that day’s snapshot. It follows the Published range selected on the Overview. Snapshots are only kept from late August, so earlier weeks are blank.`
        : def.about,
      scope: filtersApplied ? 'filtered' : 'site',
      filters_ignored: filtersSent && !def.filtersApply,
      range: { from: firstMonday, to: today },
      points,
      breaks: OVERVIEW_TREND_BREAKS[metric] || [],
      first_data_week: firstWithData?.week_start || null,
    });
  } catch (err) {
    // Same reasoning as /summary: GA4 failing shouldn't take the server down.
    console.error('[Server] /api/analytics/overview-trend error:', err.message);
    res.status(500).json({ error: 'Failed to load trend', message: err.message });
  }
});

// GET /api/analytics/by-section
router.get('/by-section', async (req, res) => {
  try {
  const db = getDb();
  const { dateFrom, dateTo, type } = req.query;

  const where = ["c.section IS NOT NULL AND c.section != ''"];
  const params = [];
  if (dateFrom) { where.push('c.published_at >= ?'); params.push(dateFrom); }
  if (dateTo)   { where.push('c.published_at <= ?'); params.push(dateTo + 'T23:59:59'); }
  if (type)     { where.push('c.content_type = ?'); params.push(type); }

  let rows = fetchGroupedAggregates(db, 'c.section', 'section', where.join(' AND '), params);
  rows.sort((a, b) => (b.total_true_value || 0) - (a.total_true_value || 0));
  const win = await tryWindow(db, rows, 'c.section', 'section', where.join(' AND '), params, dateFrom, dateTo);

  // Previous period — same length window immediately before the current
  // one (e.g. Last 30 Days vs. the 30 days before that), distinct from the
  // prior-year comparison below.
  const previous_period = previousPeriodRange(dateFrom, dateTo);
  let previous_metrics_available = null;
  if (previous_period) {
    const prevWhere = ["c.section IS NOT NULL AND c.section != ''", 'c.published_at >= ?', 'c.published_at <= ?'];
    const prevParams = [previous_period.from, previous_period.to + 'T23:59:59'];
    if (type) { prevWhere.push('c.content_type = ?'); prevParams.push(type); }
    // Read the previous cohort as of the end of its own period — see fetchGroupedAggregates.
    const prevRows = fetchGroupedAggregates(db, 'c.section', 'section', prevWhere.join(' AND '), prevParams, previous_period.to + 'T23:59:59');
    const prevWin = await tryPrevWindow(db, prevRows, 'c.section', 'section', prevWhere.join(' AND '), prevParams, previous_period, win);
    previous_metrics_available = prevWin ? prevWin.ok || metricsComparable(prevRows) : metricsComparable(prevRows);
    rows = attachChanges(rows, 'section', prevRows, { windowed: !!prevWin, windowOk: !!prevWin?.ok });
  } else {
    rows = rows.map(r => ({ ...r, changes: null }));
  }

  // Prior year query — same date range shifted back 1 year
  const pyWhere = ["c.section IS NOT NULL AND c.section != ''"];
  const pyParams = [];
  if (dateFrom) { pyWhere.push('c.published_at >= date(?, \'-1 year\')'); pyParams.push(dateFrom); }
  else          { pyWhere.push("c.published_at >= date('now', '-2 years')"); }
  if (dateTo)   { pyWhere.push('c.published_at <= date(?, \'-1 year\', \'+1 day\')'); pyParams.push(dateTo); }
  else          { pyWhere.push("c.published_at <= date('now', '-1 year')"); }
  if (type)     { pyWhere.push('c.content_type = ?'); pyParams.push(type); }

  const pyRows = db.prepare(`
    SELECT
      c.section,
      COUNT(c.wp_id)    AS py_article_count,
      SUM(a.true_value) AS py_total_true_value,
      SUM(a.ga4_pageviews) AS py_total_pageviews
    FROM content c
    LEFT JOIN (
      SELECT wp_id, MAX(snapshot_at) AS latest FROM analytics_snapshots GROUP BY wp_id
    ) lx ON c.wp_id = lx.wp_id
    LEFT JOIN analytics_snapshots a ON a.wp_id = lx.wp_id AND a.snapshot_at = lx.latest
    WHERE ${pyWhere.join(' AND ')}
    GROUP BY c.section
  `).all(...pyParams);

  const pyMap = Object.fromEntries(pyRows.map(r => [r.section, r]));

  // Top article per section
  const topRows = db.prepare(`
    SELECT c.section, c.wp_id, c.title, c.url, c.cover_image_url, a.true_value
    FROM content c
    JOIN (
      SELECT wp_id, MAX(snapshot_at) AS latest FROM analytics_snapshots GROUP BY wp_id
    ) lx ON c.wp_id = lx.wp_id
    JOIN analytics_snapshots a ON a.wp_id = lx.wp_id AND a.snapshot_at = lx.latest
    WHERE ${where.join(' AND ')}
    ORDER BY a.true_value DESC
  `).all(...params);

  const topBySection = {};
  for (const art of topRows) {
    if (!topBySection[art.section]) topBySection[art.section] = art;
  }

  // Reader comments (Disqus), with their own change figures: comment history is
  // complete by date, so it doesn't depend on analytics snapshots.
  const engagement = attachGroupComments(db, rows, {
    groupCol: 'c.section', groupKey: 'section',
    baseWhere: ["c.section IS NOT NULL AND c.section != ''", ...(type ? ['c.content_type = ?'] : [])],
    baseParams: type ? [type] : [],
    from: dateFrom, to: dateTo,
  });
  rows = engagement.rows;

  res.json({
    data: rows.map(r => ({
      ...r,
      top_article: topBySection[r.section] || null,
      py: pyMap[r.section] || null,
    })),
    previous_period,
    previous_metrics_available,
    engagement: engagement.status,
    metrics_window: win ? { from: win.from, to: win.to } : null,
  });
  } catch (err) {
    console.error('[Server] /api/analytics/by-section error:', err.message);
    res.status(500).json({ error: 'Failed to load sections', message: err.message });
  }
});

// GET /api/analytics/by-writer — top 10 writers by total Content Value.
// c.writer is a comma-joined byline for multi-author pieces (see
// backfill-writers.mjs), so a joint byline groups as its own bucket rather
// than splitting credit between individual names — same simplification the
// Content tab's writer filter already makes, kept consistent here.
router.get('/by-writer', async (req, res) => {
  try {
  const db = getDb();
  const { dateFrom, dateTo, type } = req.query;

  const where = ["c.writer IS NOT NULL AND c.writer != ''"];
  const params = [];
  if (dateFrom) { where.push('c.published_at >= ?'); params.push(dateFrom); }
  if (dateTo)   { where.push('c.published_at <= ?'); params.push(dateTo + 'T23:59:59'); }
  if (type)     { where.push('c.content_type = ?'); params.push(type); }

  let rows = fetchGroupedAggregates(db, 'c.writer', 'writer', where.join(' AND '), params);
  rows.sort((a, b) => (b.total_true_value || 0) - (a.total_true_value || 0));
  rows = rows.slice(0, 10);
  const win = await tryWindow(db, rows, 'c.writer', 'writer', where.join(' AND '), params, dateFrom, dateTo);

  // Previous period — same length window immediately before the current
  // one. Computed only for the 10 writers actually shown, after the
  // top-10 cut, so a writer's comparison always matches the row on screen.
  const previous_period = previousPeriodRange(dateFrom, dateTo);
  let previous_metrics_available = null;
  if (previous_period) {
    const prevWhere = ["c.writer IS NOT NULL AND c.writer != ''", 'c.published_at >= ?', 'c.published_at <= ?'];
    const prevParams = [previous_period.from, previous_period.to + 'T23:59:59'];
    if (type) { prevWhere.push('c.content_type = ?'); prevParams.push(type); }
    // Read the previous cohort as of the end of its own period — see fetchGroupedAggregates.
    const prevRows = fetchGroupedAggregates(db, 'c.writer', 'writer', prevWhere.join(' AND '), prevParams, previous_period.to + 'T23:59:59');
    const prevWin = await tryPrevWindow(db, prevRows, 'c.writer', 'writer', prevWhere.join(' AND '), prevParams, previous_period, win);
    previous_metrics_available = prevWin ? prevWin.ok || metricsComparable(prevRows) : metricsComparable(prevRows);
    rows = attachChanges(rows, 'writer', prevRows, { windowed: !!prevWin, windowOk: !!prevWin?.ok });
  } else {
    rows = rows.map(r => ({ ...r, changes: null }));
  }

  // Top article per writer
  const topRows = db.prepare(`
    SELECT c.writer, c.wp_id, c.title, c.url, c.cover_image_url, a.true_value
    FROM content c
    JOIN (
      SELECT wp_id, MAX(snapshot_at) AS latest FROM analytics_snapshots GROUP BY wp_id
    ) lx ON c.wp_id = lx.wp_id
    JOIN analytics_snapshots a ON a.wp_id = lx.wp_id AND a.snapshot_at = lx.latest
    WHERE ${where.join(' AND ')}
    ORDER BY a.true_value DESC
  `).all(...params);

  const topByWriter = {};
  for (const art of topRows) {
    if (!topByWriter[art.writer]) topByWriter[art.writer] = art;
  }

  // Reader comments (Disqus), with their own change figures: comment history is
  // complete by date, so it doesn't depend on analytics snapshots.
  const engagement = attachGroupComments(db, rows, {
    groupCol: 'c.writer', groupKey: 'writer',
    baseWhere: ["c.writer IS NOT NULL AND c.writer != ''", ...(type ? ['c.content_type = ?'] : [])],
    baseParams: type ? [type] : [],
    from: dateFrom, to: dateTo,
  });
  rows = engagement.rows;

  res.json({
    data: rows.map(r => ({
      ...r,
      top_article: topByWriter[r.writer] || null,
    })),
    previous_period,
    previous_metrics_available,
    engagement: engagement.status,
    metrics_window: win ? { from: win.from, to: win.to } : null,
  });
  } catch (err) {
    console.error('[Server] /api/analytics/by-writer error:', err.message);
    res.status(500).json({ error: 'Failed to load writers', message: err.message });
  }
});

// GET /api/analytics/by-issue
// Groups /publications/{pub}/{year}/{month}/* content into issues. Every figure
// is a lifetime total for the issue's articles (Lifetime Value is the sum of
// their lifetime scores, each 0-100, so the total can pass 100) — a magazine issue's shelf life is months,
// not the 30-day window the rest of the dashboard reads.
router.get('/by-issue', (req, res) => {
  const db = getDb();
  const { publication, year } = req.query;

  // Sub clicks / newsletter = historical backfill (older than the live
  // rolling window, so it can't double-count with the live number) + the
  // live rolling-30-day value — same non-overlap pattern as the Content
  // tab's /api/content merge, so the two views agree instead of one
  // silently showing only the live number for older issues.
  const rows = db.prepare(`
    SELECT c.wp_id, c.url, c.title, c.published_at, c.cover_image_url, c.publication_override,
      a.lifetime_value,
      COALESCE(lm.users, a.ga4_users) AS ga4_users,
      COALESCE(lm.pageviews, a.ga4_pageviews) AS ga4_pageviews,
      (COALESCE(hs.hist_subscribe_clicks, 0) + COALESCE(a.ga4_subscribe_clicks, 0)) AS ga4_subscribe_clicks,
      (COALESCE(h.hist_newsletter_signups, 0) + COALESCE(a.mf_newsletter_signups, 0)) AS mf_newsletter_signups,
      COALESCE(lm.loyal_users, a.ga4_loyal_users) AS ga4_loyal_users,
      COALESCE(lm.avg_engagement_time, a.ga4_avg_engagement_time) AS ga4_avg_engagement_time
    FROM content c
    LEFT JOIN (
      SELECT wp_id, MAX(snapshot_at) AS latest FROM analytics_snapshots GROUP BY wp_id
    ) lx ON c.wp_id = lx.wp_id
    LEFT JOIN analytics_snapshots a ON a.wp_id = lx.wp_id AND a.snapshot_at = lx.latest
    -- Lifetime users/pageviews/loyal/engagement (see sync/ga4.js's
    -- syncGA4Lifetime). An article the lifetime pass hasn't reached yet falls
    -- back to its rolling numbers rather than showing nothing.
    LEFT JOIN lifetime_metrics lm ON lm.wp_id = c.wp_id
    LEFT JOIN (
      SELECT wp_id, SUM(signups) AS hist_newsletter_signups
      FROM newsletter_history_all
      WHERE period_start < date('now', '-30 days')
      GROUP BY wp_id
    ) h ON h.wp_id = c.wp_id
    LEFT JOIN (
      SELECT wp_id, SUM(subscribe_clicks) AS hist_subscribe_clicks
      FROM subscribe_clicks_history
      WHERE date < date('now', '-30 days')
      GROUP BY wp_id
    ) hs ON hs.wp_id = c.wp_id
    -- A manual publication_override (see PUT /api/content/:id/publication)
    -- always counts, regardless of published_at — the whole point of
    -- overriding is to fold in something like an annually-updated guide
    -- post whose actual publish date can be much older than 2 years.
    WHERE (c.url LIKE '%/publications/%' AND c.published_at >= date('now', '-2 years'))
      OR c.publication_override IS NOT NULL
  `).all();

  const MONTH_ORDER = { january:1, february:2, march:3, april:4, may:5, june:6, july:7, august:8, september:9, october:10, november:11, december:12 };
  const issueMap = {};

  for (const row of rows) {
    // A manual override wins over the URL — see the publication_override
    // column comment in db.js. Falls through to the normal URL parse when
    // it's not set. A slug segment after the month is optional in the URL
    // form, so the issue's own bare landing page (…/month/ with nothing
    // after it — e.g. a page literally titled "June") counts as part of
    // the issue too, same as any article.
    let pub, yr, mo, match = null;
    if (row.publication_override) {
      [pub, yr, mo] = row.publication_override.split('/');
    } else {
      match = row.url.match(/\/publications\/([^/]+)\/(\d{4})\/([^/]+)\//);
      if (!match) continue;
      [, pub, yr, mo] = match;
    }

    if (publication && pub !== publication) continue;
    if (year && yr !== year) continue;

    const key = `${pub}|${yr}|${mo}`;
    if (!issueMap[key]) {
      issueMap[key] = {
        publication: pub, year: yr, month: mo,
        article_count: 0, total_lifetime_value: 0, total_users: 0,
        total_pageviews: 0, total_subscribe_clicks: 0, total_newsletter_signups: 0,
        total_loyal_users: 0, _eng_sum: 0, _eng_count: 0,
        top_article: null, cover_image_url: null,
      };
    }
    const issue = issueMap[key];
    issue.article_count++;
    issue.total_lifetime_value += row.lifetime_value || 0;
    issue.total_users += row.ga4_users || 0;
    issue.total_pageviews += row.ga4_pageviews || 0;
    issue.total_subscribe_clicks += row.ga4_subscribe_clicks || 0;
    issue.total_newsletter_signups += row.mf_newsletter_signups || 0;
    issue.total_loyal_users += row.ga4_loyal_users || 0;
    if (row.ga4_avg_engagement_time) {
      issue._eng_sum += row.ga4_avg_engagement_time;
      issue._eng_count++;
    }
    if (!issue.top_article || (row.lifetime_value || 0) > (issue.top_article.lifetime_value || 0)) {
      issue.top_article = { wp_id: row.wp_id, title: row.title, url: row.url, lifetime_value: row.lifetime_value, cover_image_url: row.cover_image_url };
    }
    // The issue's own bare landing page (…/month/ with no slug after it —
    // same page the comment above already treats as part of the issue)
    // carries the actual magazine cover, so prefer it over whichever
    // individual article happens to score highest. Only meaningful for a
    // URL-derived issue — an override'd guide post is never that page.
    if (match && !issue.cover_image_url && row.cover_image_url && row.url.slice(match.index + match[0].length) === '') {
      issue.cover_image_url = row.cover_image_url;
    }
  }

  // Single-issue sales (Shopify, since DATA_START) are an issue-level score
  // dimension — see utils/issueSales.js. null when the store isn't connected,
  // so the columns show "—" instead of a misleading 0.
  const issueSales = getIssueSales(db);
  const salesParams = getIssueSalesParams(getSettings());

  // Match sales to an issue by its URL slug. Some issues carry a decorated slug
  // ("september-2025", "july-issue") while the product title just says
  // "September 2025", so after exact matches the rest try the slug without that
  // decoration. Each sales key is used once, so "september" and "september-2025"
  // can't both claim the same units.
  const salesUnits = new Map();
  if (issueSales) {
    const claimed = new Set();
    const rows = Object.entries(issueMap).map(([key, i]) => ({ ...i, key }));
    const keyOf = (i, slug) => `${i.publication}/${i.year}/${slug}`;
    for (const i of rows) {
      const k = keyOf(i, i.month.toLowerCase());
      if (issueSales.has(k)) { claimed.add(k); salesUnits.set(i.key, issueSales.get(k)); }
    }
    for (const i of rows) {
      if (salesUnits.has(i.key)) continue;
      const k = keyOf(i, i.month.toLowerCase().replace(/-(?:\d{4}|issue)$/, ''));
      if (issueSales.has(k) && !claimed.has(k)) { claimed.add(k); salesUnits.set(i.key, issueSales.get(k)); }
    }
  }

  const result = Object.values(issueMap).map(({ _eng_sum, _eng_count, ...issue }) => {
    const units = issueSales ? Math.max(0, salesUnits.get(`${issue.publication}|${issue.year}|${issue.month}`) || 0) : null;
    const salesScore = units == null ? null : issueSalesScore(units, salesParams);
    return {
    ...issue,
    single_issue_sales: units,
    sales_score: salesScore,
    // Articles' Lifetime Value total plus the sales points (weight% of the sales score).
    total_issue_score: issue.total_lifetime_value + (salesScore == null ? 0 : salesScore * salesParams.weight / 100),
    // Fall back to the top article's image when the issue's own landing
    // page has no featured image set.
    cover_image_url: issue.cover_image_url || issue.top_article?.cover_image_url || null,
    avg_engagement_time: _eng_count > 0 ? _eng_sum / _eng_count : 0,
    avg_lifetime_value: issue.article_count > 0 ? issue.total_lifetime_value / issue.article_count : 0,
    };
  });

  result.sort((a, b) => {
    if (b.year !== a.year) return Number(b.year) - Number(a.year);
    return (MONTH_ORDER[b.month.toLowerCase()] || 0) - (MONTH_ORDER[a.month.toLowerCase()] || 0);
  });

  res.json(result);
});

// GET /api/analytics/shopify-products
// Every product with Shopify sales since DATA_START and the issue it counts
// toward (auto = parsed from the title, manual = shopify_product_map,
// unmapped = not recognised as a single issue, so it adds to no issue's score).
router.get('/shopify-products', (req, res) => {
  res.json(getShopifyProducts(getDb()));
});

// PUT /api/analytics/shopify-products/:id  { issue: "d-magazine/2026/june" | "ignore" | null }
// Fixes a product the title parser misread; null clears the override.
const SALES_PUBS = ['d-magazine', 'd-home', 'd-ceo', 'd-weddings'];
router.put('/shopify-products/:id', requireAdmin, (req, res) => {
  const db = getDb();
  const { issue } = req.body || {};
  if (issue == null) {
    db.prepare('DELETE FROM shopify_product_map WHERE product_id = ?').run(req.params.id);
    return res.json({ success: true });
  }
  const m = typeof issue === 'string' && issue.match(/^([a-z-]+)\/(\d{4})\/([a-z0-9-]+)$/);
  if (issue !== 'ignore' && !(m && SALES_PUBS.includes(m[1]))) {
    return res.status(400).json({ error: 'issue must be "ignore" or "{publication}/{year}/{issue slug}", e.g. d-home/2026/fall (the slug is the issue\'s URL segment)' });
  }
  db.prepare('INSERT INTO shopify_product_map (product_id, issue) VALUES (?, ?) ON CONFLICT(product_id) DO UPDATE SET issue = excluded.issue').run(req.params.id, issue);
  res.json({ success: true });
});

// POST /api/analytics/shopify-import[?dryRun=1]   body: the CSV text (admin)
// Backfills sales from before the live sync's 60-day reach — see
// sync/shopifyCsv.js. A dry run returns the same summary without saving.
router.post('/shopify-import', requireAdmin, express.text({ type: '*/*', limit: '10mb' }), (req, res) => {
  if (typeof req.body !== 'string' || !req.body.trim()) return res.status(400).json({ error: 'Send the CSV text as the request body' });
  try {
    res.json(importShopifyHistory(getDb(), req.body, { dryRun: req.query.dryRun === '1' }));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// GET /api/analytics/source-performance
// GA4 channel-level conversion rates — direct measurement, no attribution.
//
// Raw rate (clicks * 1000 / users) is unstable at low volume: a channel with
// 1 click from 9 users reports a 111/1k rate that looks like a top performer
// but is really just noise. `opportunity_per_1k` is the lower bound of a 95%
// Wilson score interval on the click rate — it shrinks toward 0 as sample
// size shrinks, so small-sample channels stop dominating rankings without
// hiding them outright. `low_confidence` flags channels below a minimum
// sample size so the UI can badge/warn on them regardless of which column
// is sorted.
const MIN_USERS_FOR_CONFIDENCE = 50;
const WILSON_Z = 1.96; // 95% CI

function wilsonInterval(successes, n) {
  if (n <= 0) return { lower: 0, upper: 0 };
  const p = successes / n;
  const z2 = WILSON_Z * WILSON_Z;
  const denom = 1 + z2 / n;
  const center = p + z2 / (2 * n);
  const margin = WILSON_Z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n));
  return {
    lower: Math.max(0, (center - margin) / denom),
    upper: Math.min(1, (center + margin) / denom),
  };
}

// Shapes a raw {users, subscribe_clicks, ad_revenue} row into the derived
// rate/confidence fields shared by /source-performance and /channels.
function shapeGA4Row(r) {
  const users = r.users || 0;
  const clicks = r.subscribe_clicks || 0;
  const ci = wilsonInterval(clicks, users);
  return {
    ...r,
    sub_per_1k: users > 0 ? Math.round((clicks * 1000 / users) * 100) / 100 : 0,
    rev_per_1k: users > 0 ? Math.round(((r.ad_revenue || 0) * 1000 / users) * 100) / 100 : 0,
    opportunity_per_1k: Math.round(ci.lower * 1000 * 100) / 100,
    sub_ci_upper_per_1k: Math.round(ci.upper * 1000 * 100) / 100,
    low_confidence: users < MIN_USERS_FOR_CONFIDENCE,
  };
}

router.get('/source-performance', (req, res) => {
  const db = getDb();
  const rows = db.prepare(`
    SELECT channel, users, sessions, subscribe_clicks, avg_engagement_time, ad_revenue
    FROM source_performance
    WHERE snapshot_at = (SELECT MAX(snapshot_at) FROM source_performance)
  `).all();

  const result = rows.map(shapeGA4Row);
  result.sort((a, b) => b.opportunity_per_1k - a.opportunity_per_1k);
  res.json(result);
});

// Shared by /by-traffic-source and /channels: per-Marfeel-source volume
// totals (pageviews, users, loyal/in-market, newsletter signups), across all
// synced content — not scoped to when the underlying articles were
// published, since this is about where CURRENT traffic comes from, not
// which articles happen to have come out in some window. dateFrom/dateTo
// are still accepted for /by-traffic-source callers that want that scoping;
// /channels (the Sources tab) intentionally omits them.
//
// `asOf`, when set, pulls each article's most recent content_sources/
// analytics_snapshots snapshot AT OR BEFORE that timestamp instead of the
// latest overall — same reasoning as computeContentSummary's `asOf` above:
// Marfeel's per-source pageviews are a rolling trailing-30-day window as of
// sync time (see sync/marfeel.js's fetchSourceData), so comparing "today's
// snapshot" to "the snapshot from N days ago" gives a real trend without
// restricting which articles count.
//
// content_sources has one row per (article, source) — a real per-source
// pageview split. analytics_snapshots has only one row per article — GA4
// and Marfeel don't report users/loyal-users/in-market/newsletter broken
// down by referrer at all. A naive join of the two (one article row against
// its N source rows) duplicates that article's FULL user count onto every
// one of its sources — an article with 200 users split across 5 sources
// would contribute 200 users to EACH source, 1,000 total, which is how a
// channel ends up reporting more users than pageviews. Instead we allocate
// each article's user-derived metrics across its sources proportionally by
// that source's share of the article's pageviews — an estimate (GA4/Marfeel
// don't tell us the true per-source split), but one that conserves the
// article's real total instead of multiplying it, and can never let a
// channel's estimated users exceed the traffic that produced them.
function fetchSourceRows(db, { dateFrom, dateTo, type, asOf } = {}) {
  const where = ["cs.snapshot_at = lx.latest"];
  const params = [];
  if (dateFrom) { where.push('c.published_at >= ?'); params.push(dateFrom); }
  if (dateTo)   { where.push('c.published_at <= ?'); params.push(dateTo + 'T23:59:59'); }
  if (type)     { where.push('c.content_type = ?'); params.push(type); }

  const snapshotCutoff = asOf ? 'WHERE snapshot_at <= ?' : '';
  const snapshotParams = asOf ? [asOf] : [];

  // Historical backfill (older than ~30 days before the reference point —
  // "now" for the current snapshot, `asOf` for a prior comparison) + the
  // live rolling value, same non-overlap pattern computeContentSummary uses.
  const referenceTime = asOf ? new Date(asOf).getTime() : Date.now();
  const historyCutoff = new Date(referenceTime - 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

  const rows = db.prepare(`
    WITH article_totals AS (
      SELECT cs.wp_id, SUM(cs.pageviews) AS article_pageviews
      FROM content_sources cs
      JOIN (
        SELECT wp_id, MAX(snapshot_at) AS latest FROM content_sources ${snapshotCutoff} GROUP BY wp_id
      ) lx ON cs.wp_id = lx.wp_id AND cs.snapshot_at = lx.latest
      GROUP BY cs.wp_id
    )
    SELECT
      cs.source,
      SUM(cs.pageviews)               AS total_pageviews,
      COUNT(DISTINCT cs.wp_id)        AS article_count,
      SUM(CASE WHEN at.article_pageviews > 0 THEN a.ga4_users * cs.pageviews * 1.0 / at.article_pageviews ELSE 0 END)             AS total_users,
      SUM(CASE WHEN at.article_pageviews > 0 THEN a.ga4_loyal_users * cs.pageviews * 1.0 / at.article_pageviews ELSE 0 END)       AS total_loyal_users,
      SUM(CASE WHEN at.article_pageviews > 0 THEN a.ga4_loyal_inmarket_pv * cs.pageviews * 1.0 / at.article_pageviews ELSE 0 END) AS total_inmarket,
      SUM(CASE WHEN at.article_pageviews > 0 THEN (COALESCE(h.hist_newsletter_signups, 0) + COALESCE(a.mf_newsletter_signups, 0)) * cs.pageviews * 1.0 / at.article_pageviews ELSE 0 END) AS total_newsletter_signups
    FROM content_sources cs
    JOIN (
      SELECT wp_id, MAX(snapshot_at) AS latest FROM content_sources ${snapshotCutoff} GROUP BY wp_id
    ) lx ON cs.wp_id = lx.wp_id
    JOIN content c ON c.wp_id = cs.wp_id
    JOIN article_totals at ON at.wp_id = cs.wp_id
    LEFT JOIN (
      SELECT wp_id, MAX(snapshot_at) AS latest FROM analytics_snapshots ${snapshotCutoff} GROUP BY wp_id
    ) lxa ON cs.wp_id = lxa.wp_id
    LEFT JOIN analytics_snapshots a ON a.wp_id = lxa.wp_id AND a.snapshot_at = lxa.latest
    LEFT JOIN (
      -- Historical backfill, apportioned by the same pageview-share formula
      -- as the live number above, so old content's newsletter signups don't
      -- vanish from a source's total just because they aged out of the
      -- rolling 30-day window.
      SELECT wp_id, SUM(signups) AS hist_newsletter_signups
      FROM newsletter_history_all
      WHERE period_start < ?
      GROUP BY wp_id
    ) h ON h.wp_id = cs.wp_id
    WHERE ${where.join(' AND ')}
    GROUP BY cs.source
    ORDER BY total_pageviews DESC
  `).all(...snapshotParams, ...snapshotParams, ...snapshotParams, historyCutoff, ...params);

  // Round the now-fractional allocated metrics back to whole numbers for display.
  return rows.map(r => ({
    ...r,
    total_users: Math.round(r.total_users || 0),
    total_loyal_users: Math.round(r.total_loyal_users || 0),
    total_inmarket: Math.round(r.total_inmarket || 0),
    total_newsletter_signups: Math.round(r.total_newsletter_signups || 0),
  }));
}

// Same shape as fetchSourceRows' output, but for an arbitrary [dateFrom,
// dateTo] range, from the site-wide daily table (source_daily). Pageviews per
// source are exact for the range and cover ALL traffic (not just the top
// articles the per-article snapshot holds). Users / loyal / in-market /
// newsletter only exist per article as rolling-30-day figures, so they're
// estimated: each source's latest-snapshot figure per pageview, times the
// range's real pageviews. Not scoped by publish date. Can't be filtered by
// content type (the daily series is site-wide) — the route falls back to the
// snapshot when a type is chosen.
function fetchSourceRowsDaily(db, { dateFrom, dateTo, snapshotRows }) {
  const days = db.prepare(`
    SELECT source, SUM(pageviews) AS total_pageviews
    FROM source_daily
    WHERE date >= ? AND date <= ?
    GROUP BY source
    HAVING total_pageviews > 0
    ORDER BY total_pageviews DESC
  `).all(dateFrom || '0000-01-01', dateTo || '9999-12-31');

  const snap = new Map(snapshotRows.map(r => [r.source, r]));
  return days.map(d => {
    const s = snap.get(d.source);
    const k = s && s.total_pageviews > 0 ? d.total_pageviews / s.total_pageviews : 0;
    return {
      source: d.source,
      total_pageviews: d.total_pageviews,
      article_count: s?.article_count || 0,
      total_users: Math.round((s?.total_users || 0) * k),
      total_loyal_users: Math.round((s?.total_loyal_users || 0) * k),
      total_inmarket: Math.round((s?.total_inmarket || 0) * k),
      total_newsletter_signups: Math.round((s?.total_newsletter_signups || 0) * k),
    };
  });
}

// GET /api/analytics/by-traffic-source
// Returns per-source totals across all content, joined to content metadata for date filtering.
router.get('/by-traffic-source', (req, res) => {
  const db = getDb();
  const { dateFrom, dateTo, type } = req.query;
  res.json(fetchSourceRows(db, { dateFrom, dateTo, type }));
});

// CUSTOM_CHANNELS/customChannelFor now live in utils/channels.js — shared
// with utils/goals.js, whose "Traffic Source" goal scope buckets by the
// same channels rather than duplicating this taxonomy a second time.

// Sums fetchSourceRows() output into per-channel totals for just the
// metrics that come from the Marfeel-apportioned, per-article snapshot join
// (pageviews, users, loyal_users, inmarket_pv, article_count, newsletter
// signups) — used to diff a channel's current (latest) snapshot against an
// `asOf`-shifted one. Deliberately excludes the true GA4 channel-level
// metrics (Subscribe Clicks, Rev/1K, Clicks/1K, Score) sourced from
// source_performance, since THAT table is always its own trailing-30-day
// snapshot regardless of what we ask for, so comparing it against a shifted
// snapshot would compare two overlapping or nonsensical windows — see
// GA4_UNAVAILABLE_NOTES/note above for the same reasoning applied to the
// Efficiency columns.
function buildChannelTotals(sourceRows) {
  const buckets = {};
  for (const key of Object.keys(CUSTOM_CHANNELS)) {
    buckets[key] = { key, pageviews: 0, users: 0, loyal_users: 0, inmarket_pv: 0, article_count: 0, newsletter_signups: 0 };
  }
  for (const row of sourceRows) {
    const key = customChannelFor(row.source);
    const b = buckets[key];
    b.pageviews          += row.total_pageviews || 0;
    b.users              += row.total_users || 0;
    b.loyal_users         += row.total_loyal_users || 0;
    b.inmarket_pv         += row.total_inmarket || 0;
    b.article_count      += row.article_count || 0;
    b.newsletter_signups += row.total_newsletter_signups || 0;
  }
  return buckets;
}

// GA4's `sessionDefaultChannelGrouping` is a DIFFERENT taxonomy than the
// Marfeel-source buckets above, built by a different vendor with different
// detection logic, over a fixed trailing-30-day window (GA4's API doesn't
// support the arbitrary date ranges this page filters by). We only attach
// GA4 conversion metrics to a custom channel where the mapping is a
// reasonable single-channel match — everywhere else we say so explicitly
// instead of guessing a split. See notes below for the two known conflations.
const GA4_TO_CUSTOM_CHANNEL = {
  'Organic Search': 'search',
  'Organic Social': 'social',
  'Email': 'email',
  'AI Assistant': 'ai',
  'Referral': 'referral',
};

const GA4_UNAVAILABLE_NOTES = {
  discover: 'GA4 groups Google Discover into "Organic Search" and can\'t isolate it — conversion metrics are included in the Search Engines row instead of shown here.',
  direct: 'GA4\'s "Direct" channel can\'t distinguish true direct/bookmark traffic from dark social — conversion metrics aren\'t split between the two, so neither is shown here.',
  dark_social: 'GA4\'s "Direct" channel can\'t distinguish dark social from true direct/bookmark traffic — conversion metrics aren\'t split between the two, so neither is shown here.',
};

// GET /api/analytics/channels
// The unified Sources view: custom (Marfeel-source-derived) volume metrics
// merged with GA4 (channel-level, trailing-30-day) conversion metrics,
// joined through an explicit, honest mapping between the two taxonomies
// rather than a blended/approximated single metric set.
//
// The date range picks WHICH SNAPSHOT of traffic-source data to view, not
// which articles count — Volume totals are never scoped by c.published_at
// (an article published outside the range can still be driving current
// traffic, and should still count). `dateTo` becomes the `asOf` cutoff
// fetchSourceRows uses for the CURRENT figures — pulling the most recent
// snapshot at or before that point — except when `dateTo` is today (or
// unset), where "current" just means the true latest snapshot rather than
// an artificial same-day cutoff. `dateFrom` is only used for the
// comparison, and only actually shown if the Comparisons toggle is on
// (client-side): it's the `asOf` cutoff for a second, earlier snapshot,
// diffed against the current one — "the previous range" in the sense of
// "the state as of when this range started."
router.get('/channels', (req, res) => {
  const db = getDb();
  const { dateFrom, dateTo, type } = req.query;

  // Prefer true per-day data (source_daily) so the range actually
  // changes the numbers. Until a sync has stored any per-day rows, fall back
  // to the rolling-snapshot behavior (range only moves the comparison point)
  // and say so in the response, rather than returning nothing.
  const dailyCoverage = db.prepare('SELECT MIN(date) AS from_date, MAX(date) AS to_date, COUNT(*) AS n FROM source_daily').get();
  const range_mode = (dailyCoverage.n > 0 && !type) ? 'daily' : 'snapshot';
  const snapshot_reason = range_mode === 'daily' ? null : (type ? 'type_filter' : 'no_daily_data');

  const today = new Date().toISOString().slice(0, 10);
  const currentAsOf = (range_mode === 'snapshot' && dateTo && dateTo < today) ? dateTo + 'T23:59:59' : null;

  // The latest per-article snapshot is also the source of the per-pageview
  // ratios the daily estimates scale from.
  const latestSnapshotRows = fetchSourceRows(db, { type, asOf: currentAsOf });
  const sourceRows = range_mode === 'daily'
    ? fetchSourceRowsDaily(db, { dateFrom, dateTo, snapshotRows: latestSnapshotRows })
    : latestSnapshotRows;

  // content_sources only retains the 30 most recent sync runs (see the
  // prune in scheduler.js), not a fixed 30 calendar days — if sync ever
  // ran more than once a day, or had a gap, the real coverage is shorter.
  // Surfaced so the Sources page can say honestly how far back its
  // traffic-source data actually goes, instead of assuming "last 30 days".
  const oldest_snapshot_at = db.prepare('SELECT MIN(snapshot_at) AS oldest FROM content_sources').get()?.oldest || null;

  const buckets = {};
  for (const key of Object.keys(CUSTOM_CHANNELS)) {
    buckets[key] = {
      key,
      label: CUSTOM_CHANNELS[key].label,
      color: CUSTOM_CHANNELS[key].color,
      pageviews: 0, users: 0, loyal_users: 0, inmarket_pv: 0, newsletter_signups: 0,
      article_count: 0,
      sources: [],
    };
  }

  for (const row of sourceRows) {
    const key = customChannelFor(row.source);
    const b = buckets[key];
    b.pageviews          += row.total_pageviews || 0;
    b.users              += row.total_users || 0;
    b.loyal_users        += row.total_loyal_users || 0;
    b.inmarket_pv        += row.total_inmarket || 0;
    b.newsletter_signups += row.total_newsletter_signups || 0;
    b.article_count      += row.article_count || 0;
    b.sources.push({
      source: row.source,
      pageviews: row.total_pageviews || 0,
      article_count: row.article_count || 0,
      users: row.total_users || 0,
      loyal_users: row.total_loyal_users || 0,
      inmarket_pv: row.total_inmarket || 0,
      newsletter_signups: row.total_newsletter_signups || 0,
    });
  }

  const channels = Object.values(buckets)
    .filter(b => b.pageviews > 0)
    .map(b => ({
      ...b,
      loyal_pct:    b.users > 0 ? (b.loyal_users / b.users) * 100 : 0,
      inmarket_pct: b.users > 0 ? (b.inmarket_pv / b.users) * 100 : 0,
      news_per_1k:  b.users > 0 ? (b.newsletter_signups / b.users) * 1000 : 0,
      sources: b.sources.sort((a, b2) => b2.pageviews - a.pageviews),
    }));

  const maxLoyal = Math.max(...channels.map(c => c.loyal_pct), 0.01);
  const maxInmkt = Math.max(...channels.map(c => c.inmarket_pct), 0.01);
  const maxNews  = Math.max(...channels.map(c => c.news_per_1k), 0.01);
  for (const c of channels) {
    c.score = Math.round(
      (c.loyal_pct    / maxLoyal) * 35 +
      (c.inmarket_pct / maxInmkt) * 30 +
      (c.news_per_1k  / maxNews)  * 35
    );
  }

  // ── Merge in GA4 conversion metrics via the explicit mapping ──────────────
  const ga4Snapshot = db.prepare(`
    SELECT MAX(snapshot_at) AS snapshot_at FROM source_performance
  `).get();
  const ga4Rows = db.prepare(`
    SELECT channel, users, sessions, subscribe_clicks, avg_engagement_time, ad_revenue
    FROM source_performance
    WHERE snapshot_at = (SELECT MAX(snapshot_at) FROM source_performance)
  `).all();

  const unmapped = { channels: [], users: 0, sessions: 0, subscribe_clicks: 0, ad_revenue: 0 };
  const byCustomKey = {};
  for (const row of ga4Rows) {
    const customKey = GA4_TO_CUSTOM_CHANNEL[row.channel];
    if (!customKey) {
      unmapped.channels.push(row.channel);
      unmapped.users            += row.users || 0;
      unmapped.sessions         += row.sessions || 0;
      unmapped.subscribe_clicks += row.subscribe_clicks || 0;
      unmapped.ad_revenue       += row.ad_revenue || 0;
      continue;
    }
    // Each custom key maps from at most one GA4 channel today, but sum
    // defensively in case GA4 ever splits a channel we treat as 1:1.
    if (!byCustomKey[customKey]) byCustomKey[customKey] = { users: 0, sessions: 0, subscribe_clicks: 0, ad_revenue: 0 };
    byCustomKey[customKey].users            += row.users || 0;
    byCustomKey[customKey].sessions         += row.sessions || 0;
    byCustomKey[customKey].subscribe_clicks += row.subscribe_clicks || 0;
    byCustomKey[customKey].ad_revenue       += row.ad_revenue || 0;
  }

  for (const c of channels) {
    const raw = byCustomKey[c.key];
    if (raw) {
      c.ga4 = { status: 'approximate', note: 'GA4 and Marfeel classify traffic differently and GA4 always reflects a trailing 30 days — treat as directional.', ...shapeGA4Row(raw) };
    } else {
      c.ga4 = { status: 'unavailable', note: GA4_UNAVAILABLE_NOTES[c.key] || 'GA4 has no channel that reliably maps to this group.' };
    }
  }

  channels.sort((a, b) => b.pageviews - a.pageviews);

  // Comparison: the current snapshot (asOf currentAsOf, computed above) vs.
  // the snapshot as of `dateFrom` — an `asOf` cutoff, not a shifted from/to
  // window like other tabs use (there's no "articles in this window" to
  // shift, since Volume totals aren't scoped by publish date). No
  // comparison for "All time" (no dateFrom selected) — same "nothing
  // meaningful to compare against" convention every other tab uses. Always
  // computed when a range is picked; the client only renders it when the
  // Comparisons toggle is on.
  // In daily mode the comparison is a genuine previous range of equal length
  // (same convention as every other tab, via previousPeriodRange); in
  // snapshot-fallback mode it's the older-snapshot cutoff described above.
  const previous_period = range_mode === 'daily' ? previousPeriodRange(dateFrom, dateTo) : null;
  const compared_to = range_mode === 'daily' ? null : (dateFrom || null);
  let previous_period_coverage = null;
  if (previous_period || compared_to) {
    const prevSourceRows = previous_period
      ? fetchSourceRowsDaily(db, { dateFrom: previous_period.from, dateTo: previous_period.to, snapshotRows: latestSnapshotRows })
      : fetchSourceRows(db, { type, asOf: compared_to });
    const prevTotals = buildChannelTotals(prevSourceRows);

    // source_daily may only have real rows for part of the previous window
    // (e.g. daily tracking started partway through it) — summing a handful
    // of real days against a full current period inflates the % by
    // hundreds/thousands, the same failure mode fixed for Writers/Sections
    // via matched_count (see attachChanges above). Only show change badges
    // when at least half of the previous period's days have real data.
    let coverageOk = true;
    if (previous_period) {
      const expectedDays = Math.round((new Date(previous_period.to) - new Date(previous_period.from)) / (24 * 60 * 60 * 1000)) + 1;
      const covered = db.prepare('SELECT COUNT(DISTINCT date) AS n FROM source_daily WHERE date >= ? AND date <= ?')
        .get(previous_period.from, previous_period.to).n;
      previous_period_coverage = expectedDays > 0 ? covered / expectedDays : 0;
      coverageOk = previous_period_coverage >= 0.5;
    }

    for (const c of channels) {
      const prev = prevTotals[c.key];
      const prevInmarketPct = prev && prev.users > 0 ? (prev.inmarket_pv / prev.users) * 100 : 0;
      c.changes = (prev && coverageOk) ? {
        pageviews: pctChange(c.pageviews, prev.pageviews),
        users: pctChange(c.users, prev.users),
        loyal_users: pctChange(c.loyal_users, prev.loyal_users),
        inmarket_pct: pctChange(c.inmarket_pct, prevInmarketPct),
        article_count: pctChange(c.article_count, prev.article_count),
        newsletter_signups: pctChange(c.newsletter_signups, prev.newsletter_signups),
      } : null;
    }
  } else {
    for (const c of channels) c.changes = null;
  }

  res.json({
    dateFrom: dateFrom || null,
    dateTo: dateTo || null,
    current_as_of: currentAsOf,
    range_mode,
    snapshot_reason,
    daily_coverage: range_mode === 'daily' ? { from: dailyCoverage.from_date, to: dailyCoverage.to_date } : null,
    previous_period,
    previous_period_coverage,
    type: type || null,
    ga4_snapshot_at: ga4Snapshot?.snapshot_at || null,
    channels,
    unmapped_ga4: unmapped,
    compared_to,
    oldest_snapshot_at,
    volume_metrics_note: 'Users, Loyal %, In-Market %, and Newsletter Signups are estimated per channel by splitting each article\'s total figures proportionally by pageview share across its traffic sources — GA4 and Marfeel report these per article, not broken down by individual source.',
  });
});

// ── AI vulnerability heuristics ─────────────────────────────────────────────
// Not all search traffic is equally at risk from AI Overviews / AI Mode.
// Generic, easily-summarized queries (explainers, how-tos, "best of" lists)
// get absorbed into an AI answer box. Queries anchored to a proper noun
// (a person, a specific business, a hyperlocal place) or driven by original
// reporting and voice are much harder for an AI summary to substitute for.
// These heuristics estimate that distinction from title text and user need,
// since we don't have real search-query data (Search Console) to work from.

const NEED_RISK_MULTIPLIER = {
  educate_me: 1.3,       // explainers/how-tos — AI's strongest use case
  update_me: 1.15,       // news recaps — facts are summarizable
  help_me: 1.2,          // task/recommendation content — close to AI's sweet spot
  keep_me_engaged: 0.85,
  divert_me: 0.75,       // entertainment/experience-based
  give_perspective: 0.6, // opinion/analysis — relies on voice
  inspire_me: 0.6,       // narrative/profile-driven — human-centric
  connect_me: 0.55,      // community/relationship content
};

const LOCAL_MARKERS = [
  'dallas', 'fort worth', 'plano', 'irving', 'arlington', 'frisco', 'mckinney',
  'garland', 'denton', 'richardson', 'lewisville', 'carrollton', 'allen',
  'mesquite', 'grand prairie', 'dfw', 'north texas', 'uptown', 'oak lawn',
  'oak cliff', 'deep ellum', 'bishop arts', 'preston hollow', 'lakewood',
  'highland park', 'university park',
];

const TITLE_STOPWORDS = new Set([
  'A', 'An', 'And', 'As', 'At', 'But', 'By', 'For', 'From', 'In', 'Into', 'Is',
  'Of', 'On', 'Or', 'Over', 'So', 'The', 'To', 'With', 'Why', 'What', 'How',
  'When', 'Where', 'Who', 'Best', 'Top', 'New', 'Most', 'Meet', 'Are', 'Was',
  'Were', 'Be', 'Been', 'Being', 'This', 'That', 'These', 'Those', 'It', 'Its',
  'You', 'Your', 'We', 'Our', 'My', 'His', 'Her', 'Their', 'Not', 'No', 'Yes',
  'Amid', 'After', 'Before', 'During', 'About', 'Than', 'Then', 'Now', 'Here',
  'There', 'Just', 'Only', 'More', 'Less', 'All', 'Every', 'Each', 'Some',
  'Any', 'Get', 'Gets', 'Getting', 'Makes', 'Made', 'Make', 'Says', 'Said',
]);

function stripHtml(str) {
  return (str || '').replace(/<[^>]+>/g, '').replace(/&#\d+;/g, ' ').replace(/&[a-z]+;/gi, ' ');
}

// Estimate how "generic" a title is: proper-noun anchored / hyperlocal titles
// get a lower (more durable) factor, generic listicle/how-to titles get higher.
// Also returns the extracted entity tokens, reused to classify real GSC queries.
// "Best of X" / "Top N" titles get flagged as generic listicles (is_listicle
// below) — but that pattern conflates two very different things: a list
// compiled from public info an AI could just as easily compile (genuinely
// summarizable), and a judged awards franchise where staff actually did the
// legwork — tasted the food, visited the business, sat on a judging panel —
// which no AI can independently replicate or verify. "Winners"/"Award(s)" in
// the title is a reasonably generalizable signal for the latter (Best
// Lawyers, Best Doctors, 40 Under 40, D CEO Awards, Best of Big D Winners,
// etc.) without hardcoding a fragile list of specific franchise names.
const AWARDS_SIGNAL = /\b(winners?|award(s)?)\b/i;

function computeGenericFactor(rawTitle) {
  const title = stripHtml(rawTitle).trim();
  if (!title) return { generic_factor: 1, proper_noun_count: 0, is_listicle: false, has_local: false, has_awards_signal: false, entities: [] };

  const words = title.split(/\s+/);
  let entityCount = 0;
  const entities = [];
  let i = 1; // skip first word — always capitalized regardless of being a proper noun
  while (i < words.length) {
    const w = words[i].replace(/[^\w'-]/g, '');
    if (/^[A-Z]/.test(w) && w.length > 1 && !TITLE_STOPWORDS.has(w)) {
      entityCount++;
      const entityWords = [w];
      let j = i + 1;
      while (j < words.length) {
        const w2 = words[j].replace(/[^\w'-]/g, '');
        if (/^[A-Z]/.test(w2) && w2.length > 1 && !TITLE_STOPWORDS.has(w2)) { entityWords.push(w2); j++; }
        else break;
      }
      if (entityWords.length >= 2) entities.push(entityWords.join(' ').toLowerCase());
      else if (entityWords[0].length > 3) entities.push(entityWords[0].toLowerCase());
      i = j;
    } else {
      i++;
    }
  }

  const lower = title.toLowerCase();
  const is_listicle = /^(the\s+)?(top\s+\d+|(\d+\s+)?(best|worst)\b|how to|guide to|everything you need to know|what is|why (you|we|is))/i.test(title);
  const has_local = LOCAL_MARKERS.some(m => lower.includes(m));
  const has_awards_signal = AWARDS_SIGNAL.test(title);

  let generic_factor = 1;
  if (entityCount >= 2) generic_factor *= 0.55;
  else if (entityCount === 1) generic_factor *= 0.8;
  if (is_listicle) generic_factor *= 1.25;
  if (has_awards_signal) generic_factor *= 0.6;
  if (has_local) generic_factor *= 0.9;
  generic_factor = Math.max(0.3, Math.min(1.4, generic_factor));

  return { generic_factor, proper_noun_count: entityCount, is_listicle, has_local, has_awards_signal, entities };
}

// Classify a real GSC search query by intent, not just "branded vs generic" —
// collapsing those into one bucket previously meant a navigational query like
// "dallas news" (someone wanting to browse a news source, not get an answer)
// scored identically to a true branded/entity query, AND identically-risky to
// a pure how-to query once it fell out of that bucket. AI Overviews trigger
// overwhelmingly for informational intent; navigational queries mostly don't
// get one at all because there's no single "answer" to give.
//   branded       — mentions this site or the article's own specific subject.
//                    Nothing else can answer this; lowest risk.
//   navigational   — short, destination-seeking, no question framing (e.g.
//                    "dallas news", "news"). Wants to browse a source, not
//                    read a summary. Low-moderate risk.
//   local          — has a hyperlocal marker but isn't a bare navigational
//                    query. AI can partially summarize; local specificity
//                    still has some value. Moderate risk.
//   informational  — how-to/explainer/general question, no local or brand or
//                    navigational signal. AI Overview's primary target;
//                    full risk weight.
const QUERY_RISK_WEIGHT = { branded: 0.1, navigational: 0.35, local: 0.55, informational: 1.0 };
const NAV_SUFFIXES = ['news', 'events', 'weather', 'traffic', 'jobs', 'obituaries', 'obituary'];
const QUESTION_OR_HOWTO = /^(how|what|why|when|where|who|which|is|are|can|does|do)\b|\b(how to|guide to|best|top|vs\.?|versus)\b/i;

function classifyQuery(query, entities) {
  const q = (query || '').toLowerCase().trim();
  if (!q) return 'informational';
  if (q.includes('dmagazine') || q.includes('d magazine')) return 'branded';
  if (entities.some(e => q.includes(e))) return 'branded';

  const isQuestionOrHowTo = QUESTION_OR_HOWTO.test(q);
  // Deliberately narrow: only a recognized destination-seeking suffix counts
  // as navigational. A blanket "any short query" rule would also catch
  // genuine short informational queries ("jury duty", "home equity") that
  // just happen to be two words — that's not what navigational means.
  const endsNav = !isQuestionOrHowTo && NAV_SUFFIXES.some(s => q === s || q.endsWith(' ' + s));
  if (endsNav) return 'navigational';

  const hasLocal = LOCAL_MARKERS.some(m => q.includes(m));
  if (hasLocal) return 'local';
  return 'informational';
}

// Given an article's GSC query rows, compute a click-weighted AI-Overview
// risk share across the four intent categories above (instead of a flat
// generic/branded split), plus the click distribution across categories so
// the UI can show its work.
function computeQueryRisk(queries, entities) {
  if (!queries || queries.length === 0) return null;
  let weightedSum = 0, totalClicks = 0;
  const by_category = { branded: 0, navigational: 0, local: 0, informational: 0 };
  for (const q of queries) {
    const cat = classifyQuery(q.query, entities);
    totalClicks += q.clicks;
    weightedSum += q.clicks * QUERY_RISK_WEIGHT[cat];
    by_category[cat] += q.clicks;
  }
  if (totalClicks === 0) return null;
  return {
    weighted_risk_pct: (weightedSum / totalClicks) * 100,
    query_count: queries.length,
    total_clicks: totalClicks,
    by_category,
    top_queries: [...queries].sort((a, b) => b.clicks - a.clicks).slice(0, 5)
      .map(q => ({ query: q.query, clicks: q.clicks, type: classifyQuery(q.query, entities) })),
  };
}

// GET /api/analytics/vulnerability
// Three genuinely different questions, kept as three separate numbers rather
// than blended into one "risk" score:
//   1. AI susceptibility — how easily an answer engine can summarize this
//      content, from either real GSC query language (when we have it) or a
//      title/need-type heuristic (when we don't). A property of the CONTENT.
//   2. Search exposure — how much of the article's actual traffic (per
//      Marfeel's source breakdown) depends on organic search at all. A
//      property of its TRAFFIC MIX. An article can be 100% summarizable and
//      still have nothing to lose if none of its readers arrive via search.
//   3. Confidence — how much to trust the susceptibility estimate: real GSC
//      data with a decent click sample earns high confidence; a handful of
//      GSC clicks or a title-only guess (no query data at all) earns low
//      confidence.
// impact_priority = true_value × susceptibility × exposure × confidence is
// the single ranking key — it can only be high when all three multiply up,
// so a highly summarizable article with negligible search exposure (or a
// low-confidence guess) correctly ranks low instead of looking like a
// contradiction ("100% risk, 0% search share").
router.get('/vulnerability', (req, res) => {
  const db = getDb();
  const {
    section, publication, dateFrom, dateTo, userNeed,
    dataSource,          // 'gsc' | 'estimated'
    minClicks,           // minimum GSC click count (implies dataSource=gsc)
    minSearchShare,      // minimum search_exposure_pct
  } = req.query;

  const SEARCH_SOURCES = new Set([
    'Google', 'Bing', 'DuckDuckGo', 'Yahoo!', 'Ecosia',
    'Google News', 'Google Discover', 'Yandex', 'Brave', 'Baidu',
  ]);

  // Per-article source pageviews from latest Marfeel snapshot
  const sourceRows = db.prepare(`
    SELECT cs.wp_id, cs.source, SUM(cs.pageviews) AS pv
    FROM content_sources cs
    JOIN (
      SELECT wp_id, MAX(snapshot_at) AS latest FROM content_sources GROUP BY wp_id
    ) lx ON cs.wp_id = lx.wp_id AND cs.snapshot_at = lx.latest
    GROUP BY cs.wp_id, cs.source
  `).all();

  const srcMap = {};
  for (const row of sourceRows) {
    if (!srcMap[row.wp_id]) srcMap[row.wp_id] = { search_pv: 0, total_pv: 0 };
    srcMap[row.wp_id].total_pv += row.pv;
    if (SEARCH_SOURCES.has(row.source)) srcMap[row.wp_id].search_pv += row.pv;
  }

  // Only content published since the dashboard's start date; a later dateFrom
  // can narrow this but never reach back past it.
  const floor = dateFrom && dateFrom > DATA_START ? dateFrom : DATA_START;
  const where = ['c.user_need IS NOT NULL', 'c.published_at >= ?'];
  const params = [floor];
  if (section)  { where.push('c.section = ?'); params.push(section); }
  if (userNeed) { where.push('c.user_need = ?'); params.push(userNeed); }
  if (dateTo)   { where.push('c.published_at <= ?'); params.push(dateTo + 'T23:59:59'); }

  const articles = db.prepare(`
    SELECT c.wp_id, c.title, c.url, c.user_need, c.section, c.published_at, c.publication_override,
      a.true_value, a.ga4_users, a.ga4_pageviews,
      (COALESCE(h.hist_newsletter_signups, 0) + COALESCE(a.mf_newsletter_signups, 0)) AS mf_newsletter_signups
    FROM content c
    LEFT JOIN (
      SELECT wp_id, MAX(snapshot_at) AS latest FROM analytics_snapshots GROUP BY wp_id
    ) lx ON c.wp_id = lx.wp_id
    LEFT JOIN analytics_snapshots a ON a.wp_id = lx.wp_id AND a.snapshot_at = lx.latest
    LEFT JOIN (
      SELECT wp_id, SUM(signups) AS hist_newsletter_signups
      FROM newsletter_history_all
      WHERE period_start < date('now', '-30 days')
      GROUP BY wp_id
    ) h ON h.wp_id = c.wp_id
    WHERE ${where.join(' AND ')}
  `).all(...params);

  // Real search queries, unioned across all retained snapshots (each covers
  // a rolling 90-day window; scheduler.js keeps the last 5). Using only the
  // single latest snapshot dropped any article whose search activity had
  // aged out of the current 90-day window, forcing it back to the title
  // guess even though we had real data for it. One row per (wp_id, query),
  // preferring the most recent snapshot that has it — not summed, so a
  // query's clicks aren't double-counted across overlapping windows.
  const gscRows = db.prepare(`
    SELECT wp_id, query, clicks, impressions, ctr, position FROM (
      SELECT wp_id, query, clicks, impressions, ctr, position,
        ROW_NUMBER() OVER (PARTITION BY wp_id, query ORDER BY snapshot_at DESC) AS rn
      FROM gsc_queries
    )
    WHERE rn = 1
  `).all();
  const gscByWpId = {};
  for (const row of gscRows) {
    if (!gscByWpId[row.wp_id]) gscByWpId[row.wp_id] = [];
    gscByWpId[row.wp_id].push(row);
  }

  // Per-page daily trend — fallback signal for articles with no per-query
  // data at all (never earned enough clicks on any single query to appear
  // in gsc_queries, but Search Console still recorded page-level impressions).
  const trendRows = db.prepare(`SELECT wp_id, date, clicks, impressions FROM gsc_page_daily`).all();
  const trendByWpId = {};
  for (const row of trendRows) {
    if (!trendByWpId[row.wp_id]) trendByWpId[row.wp_id] = [];
    trendByWpId[row.wp_id].push(row);
  }

  // Imprint (D Magazine / D Home / D CEO) parsed from URL, same pattern as
  // /by-issue — only articles under /publications/{imprint}/... have one,
  // unless a manual publication_override (see db.js) assigns one anyway.
  function extractPublication(url, override) {
    if (override) return override.split('/')[0];
    const m = (url || '').match(/\/publications\/([^/]+)\//);
    return m ? m[1] : null;
  }

  let enriched = articles.map(art => {
    const s = srcMap[art.wp_id] || { search_pv: 0, total_pv: 0 };
    const search_exposure_pct = s.total_pv > 0 ? (s.search_pv / s.total_pv) * 100 : 0;
    const { generic_factor, proper_noun_count, is_listicle, has_local, has_awards_signal, entities } = computeGenericFactor(art.title);
    const need_mult = NEED_RISK_MULTIPLIER[art.user_need] ?? 1;

    // Prefer real GSC query classification when we have it — it directly
    // measures what people searched, not a title-text guess. Next best:
    // a real CTR-decline-while-impressions-hold trend from per-page daily
    // data — still observed behavior, just without query-level intent.
    // Title guess is the last resort, used only when Search Console has
    // nothing usable for this article at all.
    const queryRisk = computeQueryRisk(gscByWpId[art.wp_id], entities);
    const trendRisk = queryRisk ? null : computeTrendRisk(trendByWpId[art.wp_id]);
    const risk_source = queryRisk ? 'gsc' : trendRisk ? 'ctr_trend' : 'estimated';

    // AI susceptibility: how summarizable the CONTENT is, independent of how
    // much traffic currently depends on search. GSC path is grounded in what
    // people actually searched (now weighted across branded/navigational/
    // local/informational intent, not a flat generic/branded split); the
    // trend path is grounded in an observed CTR shift; the title-based
    // fallback is clamped well short of 0/100 since it's inferring from
    // title text alone.
    const susceptibility_pct = queryRisk
      ? Math.min(100, queryRisk.weighted_risk_pct * need_mult)
      : trendRisk
        ? Math.min(100, trendRisk.weighted_risk_pct * need_mult)
        : Math.min(95, Math.max(5, need_mult * generic_factor * 55));

    // Confidence in that susceptibility estimate: real query data with a
    // decent click sample earns high confidence; a pure title guess (no
    // observed query behavior at all) earns a flat, middling confidence —
    // same small-sample caution as the Sources tab's Wilson interval work,
    // just expressed as a simple multiplier here. Deliberately starts BELOW
    // the title-estimate baseline at very low click counts: a single GSC
    // click's query classification isn't more trustworthy than a heuristic
    // informed by thousands of similar articles, so it shouldn't score
    // higher just because it's technically "real data." The trend signal's
    // own confidence (from computeTrendRisk) is capped below the query path
    // for the same reason — it's derived/observed, not directly classified.
    const confidence = queryRisk
      ? Math.min(1, 0.3 + 0.7 * Math.min(1, queryRisk.total_clicks / 10))
      : trendRisk
        ? trendRisk.confidence
        : 0.4;

    // The single ranking key: only high when the content is genuinely
    // summarizable AND actually depends on search traffic AND we trust the
    // estimate — a 100%-susceptible article with 0% search exposure
    // correctly lands near zero instead of looking like a contradiction.
    const impact_priority = (art.true_value || 0)
      * (susceptibility_pct / 100) * (search_exposure_pct / 100) * confidence;

    return {
      ...art, search_exposure_pct, susceptibility_pct, confidence, impact_priority, risk_source,
      search_pv: s.search_pv, total_source_pv: s.total_pv,
      proper_noun_count, is_listicle, has_local, has_awards_signal, need_mult,
      publication: extractPublication(art.url, art.publication_override),
      generic_factor: risk_source === 'estimated' ? generic_factor : null,
      query_categories: queryRisk?.by_category ?? null,
      gsc_click_count: queryRisk?.total_clicks ?? null,
      top_queries: queryRisk?.top_queries || null,
      ctr_drop_pct: trendRisk?.ctr_drop_pct ?? null,
      trend_recent_impressions: trendRisk?.recent_impressions ?? null,
    };
  });

  // Filters that depend on computed (not raw SQL) fields
  if (publication)              enriched = enriched.filter(a => a.publication === publication);
  if (dataSource)                enriched = enriched.filter(a => a.risk_source === dataSource);
  if (minClicks)                 enriched = enriched.filter(a => (a.gsc_click_count ?? 0) >= Number(minClicks));
  if (minSearchShare)            enriched = enriched.filter(a => a.search_exposure_pct >= Number(minSearchShare));

  // Aggregate by user need
  const needMap = {};
  for (const art of enriched) {
    const n = art.user_need;
    if (!needMap[n]) needMap[n] = {
      user_need: n, article_count: 0, high_susceptibility_count: 0, total_true_value: 0,
      total_users: 0, total_newsletter_signups: 0,
      _exposure_sum: 0, _susc_sum: 0, _impact_sum: 0, _arts: [],
    };
    needMap[n].article_count++;
    needMap[n].total_true_value += art.true_value || 0;
    needMap[n].total_users += art.ga4_users || 0;
    needMap[n].total_newsletter_signups += art.mf_newsletter_signups || 0;
    needMap[n]._exposure_sum += art.search_exposure_pct;
    needMap[n]._susc_sum += art.susceptibility_pct;
    needMap[n]._impact_sum += art.impact_priority;
    if (art.susceptibility_pct > 50) needMap[n].high_susceptibility_count++;
    needMap[n]._arts.push(art);
  }

  const byNeed = Object.values(needMap).map(({ _exposure_sum, _susc_sum, _impact_sum, _arts, ...n }) => {
    const avg_search_exposure_pct = n.article_count > 0 ? _exposure_sum / n.article_count : 0;
    const avg_susceptibility_pct = n.article_count > 0 ? _susc_sum / n.article_count : 0;
    const total_impact_priority = _impact_sum;
    const newsletter_per_1k = n.total_users > 0 ? (n.total_newsletter_signups / n.total_users) * 1000 : 0;
    const top_impact = _arts
      .filter(a => a.true_value > 0)
      .sort((a, b) => b.impact_priority - a.impact_priority)
      .slice(0, 3)
      .map(({ _arts, ...a }) => a);
    return { ...n, avg_search_exposure_pct, avg_susceptibility_pct, total_impact_priority, newsletter_per_1k, top_impact };
  }).sort((a, b) => b.avg_susceptibility_pct - a.avg_susceptibility_pct);

  // Strategic strengths — needs ranked by owned-platform conversion (newsletter
  // signups per 1k users), the counter-signal to search dependency.
  const strategicStrengths = [...byNeed]
    .filter(n => n.total_users > 0)
    .sort((a, b) => b.newsletter_per_1k - a.newsletter_per_1k)
    .slice(0, 5);

  // Top 50 articles by impact priority — the content with the most real,
  // multiplicative reason to worry (valuable, summarizable, search-dependent,
  // and estimated with reasonable confidence), not just the highest single
  // factor in isolation. The frontend can resort within this pool by any
  // column; it's a "top N by our primary metric" pool, not the full dataset.
  const top_vulnerable = enriched
    .filter(a => (a.true_value || 0) > 0 && a.total_source_pv > 100)
    .sort((a, b) => b.impact_priority - a.impact_priority)
    .slice(0, 50);

  const gsc_coverage = {
    articles_with_real_data: enriched.filter(a => a.risk_source === 'gsc').length,
    articles_with_trend_data: enriched.filter(a => a.risk_source === 'ctr_trend').length,
    articles_total: enriched.length,
  };

  res.json({ by_need: byNeed, top_vulnerable, strategic_strengths: strategicStrengths, gsc_coverage });
});

export default router;
