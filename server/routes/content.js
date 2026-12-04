import { Router } from 'express';
import { getDb, getSettings } from '../db.js';
import { classifySingle } from '../classify/userNeeds.js';
import { classifyCategoriesSingle } from '../sync/nlp.js';
import { classifyVoiceSingle, VOICE_TAXONOMY } from '../classify/voice.js';
import { getClarityForArticle } from '../sync/clarity.js';
import { getValueBreakdown, shapeForLifetime } from '../utils/trueValue.js';
import { pctChange, previousPeriodRange } from '../utils/period.js';
import { resolveWindow, getWindowMetrics, applyWindow, dbWindowMetrics, applyDbWindow } from '../utils/rangeMetrics.js';
import { engagementStatus, comparisonRanges, groupComments, groupReactions, articleEngagement, responseInputs, noResponses } from '../utils/engagement.js';

// The four real publications (see PUB_DISPLAY/PUB_LABELS duplicated the same
// way across client/src/views/{ContentTable,Publications,PublicationDetail}.jsx)
// and the month names /by-issue's MONTH_ORDER (routes/analytics.js) groups
// by — validated against here so a typo in a manual publication_override
// can't create a phantom issue nobody else's dropdown will ever show.
const VALID_PUBLICATIONS = new Set(['d-magazine', 'd-home', 'd-ceo', 'd-weddings']);
const VALID_MONTHS = new Set(['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december']);

// A Google content-category path looks like "/Food & Drink/Restaurants" —
// the filter dropdown works off the top-level segment (~30 options) since
// the full taxonomy runs to several hundred leaf nodes, too many for a
// single-select dropdown. Matching `category LIKE topLevel + '%'` catches
// both the top-level category itself and any of its more specific children.
function topLevelCategory(path) {
  const m = /^(\/[^/]+)/.exec(path || '');
  return m ? m[1] : path;
}

const router = Router();

// An archival piece can go viral long after the date filter's range, so the
// list can also pull in older articles that are getting real traffic now
// (GA4 users in the latest rolling-30-day snapshot). Keep in sync with
// ARCHIVE_MIN_USERS in client/src/views/ContentTable.jsx.
const ARCHIVE_MIN_USERS = 500;

// Builds the shared filter WHERE clause used by both the main content list
// below and the /summary comparison endpoint. `dateOverride` (an
// {from, to} pair) lets /summary reuse every other active filter while
// substituting a shifted date range for its previous-period query.
const LOW_CONFIDENCE = 0.7;

function buildContentWhere(query, dateOverride, { includeTrending = false } = {}) {
  const { type, section, category, tag, need, writer, issue, search, nlpCategory, voice, needConfidence } = query;
  const dateFrom = dateOverride ? dateOverride.from : query.dateFrom;
  const dateTo = dateOverride ? dateOverride.to : query.dateTo;

  const where = [];
  const params = [];
  if (type) { where.push('c.content_type = ?'); params.push(type); }
  if (section) { where.push('c.section = ?'); params.push(section); }
  if (need) { where.push('c.user_need = ?'); params.push(need); }
  // Labels the classifier wasn't sure about; client/src/constants/needConfidence.js flags the same ones.
  if (needConfidence === 'low') { where.push('c.user_need IS NOT NULL AND c.user_need_confidence < ?'); params.push(LOW_CONFIDENCE); }
  if (writer) { where.push('c.writer = ?'); params.push(writer); }
  const dateWhere = [];
  const dateParams = [];
  if (dateFrom) { dateWhere.push('c.published_at >= ?'); dateParams.push(dateFrom); }
  if (dateTo) { dateWhere.push('c.published_at <= ?'); dateParams.push(dateTo + 'T23:59:59'); }
  if (dateWhere.length && includeTrending) {
    // Published in the range, OR currently drawing real traffic whenever it
    // was published. The other filters (type, section, ...) still apply.
    where.push(`(${dateWhere.join(' AND ')} OR EXISTS (
      SELECT 1 FROM analytics_snapshots s
      WHERE s.wp_id = c.wp_id AND s.ga4_users >= ?
        AND s.snapshot_at = (SELECT MAX(snapshot_at) FROM analytics_snapshots WHERE wp_id = c.wp_id)
    ))`);
    params.push(...dateParams, ARCHIVE_MIN_USERS);
  } else {
    where.push(...dateWhere);
    params.push(...dateParams);
  }
  if (category) { where.push("c.categories LIKE ?"); params.push(`%"slug":"${category}"%`); }
  if (tag) { where.push("c.tags LIKE ?"); params.push(`%"slug":"${tag}"%`); }
  // Matches the URL-derived issue OR a manual publication_override (see
  // PUT /:id/publication below) — both use the same "{pub}/{year}/{month}"
  // string, so a guide post assigned to an issue shows up here exactly like
  // a real /publications/ article would.
  if (issue) { where.push("(c.url LIKE ? OR c.publication_override = ?)"); params.push(`%/publications/${issue}/%`, issue); }
  if (search) { where.push('(c.title LIKE ? OR c.url LIKE ?)'); params.push(`%${search}%`, `%${search}%`); }
  if (nlpCategory) {
    where.push('EXISTS (SELECT 1 FROM content_categories cc WHERE cc.wp_id = c.wp_id AND cc.category LIKE ?)');
    params.push(`${nlpCategory}%`);
  }
  if (voice) {
    where.push('EXISTS (SELECT 1 FROM content_voices cv WHERE cv.wp_id = c.wp_id AND cv.voice = ?)');
    params.push(voice);
  }
  return { where, params };
}

// GET /api/content
router.get('/', async (req, res) => {
  try {
  const db = getDb();
  const {
    sortBy = 'lifetime_value', order = 'desc',
    page = 1, limit = 50,
  } = req.query;

  // Optional device split (mobile / desktop / tablet). When set, the GA4-derived
  // per-article columns come from content_device_metrics (that device's trailing
  // 30 days) instead of the overall snapshot. Whitelisted, so it's safe to
  // inline into the SQL. Lifetime Value / Newsletter / Video figures are not
  // split by device and stay overall.
  const device = ['mobile', 'desktop', 'tablet'].includes(req.query.device) ? req.query.device : null;

  const pageNum = Math.max(1, parseInt(page));
  const limitNum = Math.min(200, Math.max(1, parseInt(limit)));
  const offset = (pageNum - 1) * limitNum;

  // Newsletter / Sub Clicks = historical backfill (older than the live
  // rolling window, so it can't double-count with the live number) + the
  // live rolling-30-day value. See the historical_* joins below.
  const NEWSLETTER_TOTAL_EXPR = "(COALESCE(h.hist_newsletter_signups, 0) + COALESCE(a.mf_newsletter_signups, 0))";
  const SUBCLICKS_TOTAL_EXPR = "(COALESCE(hs.hist_subscribe_clicks, 0) + COALESCE(a.ga4_subscribe_clicks, 0))";

  // Minutes watched per GA4 pageview — Cloudflare's trailing-30-day minutes over
  // GA4's trailing-30-day pageviews, so both sides cover roughly the same window.
  const VIDEO_MIN_PER_PV_EXPR = "(vm.minutes_30d / NULLIF(a.ga4_pageviews, 0))";

  const validSorts = {
    lifetime_value: 'a.lifetime_value',
    true_value: 'a.true_value',
    pageviews: device ? 'd.pageviews' : 'a.ga4_pageviews',
    users: device ? 'd.users' : 'a.ga4_users',
    loyal_users: device ? 'd.loyal_users' : 'a.ga4_loyal_users',
    inmarket: device
      ? 'CAST(d.inmarket_pageviews AS REAL) / NULLIF(d.users, 0)'
      : 'CAST(a.ga4_inmarket_pageviews AS REAL) / NULLIF(a.ga4_users, 0)',
    engagement: device ? 'd.avg_engagement_time' : 'a.ga4_avg_engagement_time',
    published_at: 'c.published_at',
    title: 'c.title',
    type: 'c.content_type',
    section: 'c.section',
    need: 'c.user_need',
    subscribe_clicks: device ? 'd.subscribe_clicks' : SUBCLICKS_TOTAL_EXPR,
    email_signups: 'a.ga4_email_signups',
    newsletter: NEWSLETTER_TOTAL_EXPR,
    writer: 'c.writer',
    video_minutes: 'vm.minutes_total',
    video_min_per_pv: VIDEO_MIN_PER_PV_EXPR,
    comments: 'dq.comments',
    reactions: 'rq.reactions',
  };
  const sortCol = validSorts[sortBy] || 'c.published_at';
  const sortDir = order === 'asc' ? 'ASC' : 'DESC';

  const { where, params } = buildContentWhere(req.query, null, { includeTrending: req.query.includeTrending === '1' });
  const whereClause = where.length ? 'WHERE ' + where.join(' AND ') : '';

  // A date range other than the default trailing 30 days means the metric
  // columns should cover that range (see utils/rangeMetrics.js). The device
  // split only exists for the trailing 30 days, so it keeps the snapshot.
  const win = device ? null : resolveWindow(req.query.dateFrom, req.query.dateTo);
  // The default trailing-30-day range keeps the stored GA4 snapshot (already
  // exact), but Sub Clicks / Newsletter in the snapshot are whole-life totals,
  // so those two still follow the range.
  const dbOnly = !device && !win && !!req.query.dateFrom;
  const WINDOW_SORT = {
    pageviews: r => r.ga4_pageviews,
    users: r => r.ga4_users,
    loyal_users: r => r.ga4_loyal_users,
    inmarket: r => (r.ga4_users > 0 ? r.ga4_inmarket_users / r.ga4_users : -1),
    engagement: r => r.ga4_avg_engagement_time ?? -1,
    subscribe_clicks: r => r.subscribe_clicks_total,
    newsletter: r => r.newsletter_signups_total,
  };
  const sortInJs = (!!win && !!WINDOW_SORT[sortBy])
    || (dbOnly && (sortBy === 'subscribe_clicks' || sortBy === 'newsletter'));

  // Reader comments posted in the selected range (all of them for "All time").
  // Null rather than 0 until Disqus has been synced.
  const engagement = engagementStatus(db);
  const commentParams = [];
  const commentWhere = [];
  if (req.query.dateFrom) { commentWhere.push('d.date >= ?'); commentParams.push(req.query.dateFrom); }
  if (req.query.dateTo) { commentWhere.push('d.date <= ?'); commentParams.push(req.query.dateTo); }

  let rows = db.prepare(`
    SELECT
      ${engagement.has_data ? 'COALESCE(dq.comments, 0)' : 'NULL'} AS comments,
      rq.reactions AS reactions,
      c.wp_id, c.slug, c.url, c.title, c.content_type, c.author, c.writer,
      c.published_at, c.section, c.user_need, c.user_need_secondary,
      c.user_need_confidence, c.user_need_rationale, c.subscription_required,
      c.cover_image_url, c.stream_video_id,
      vm.minutes_total AS video_minutes_total, vm.minutes_30d AS video_minutes_30d,
      ${VIDEO_MIN_PER_PV_EXPR} AS video_min_per_pageview,
      ${device ? 'd.pageviews' : 'a.ga4_pageviews'} AS ga4_pageviews,
      ${device ? 'd.users' : 'a.ga4_users'} AS ga4_users,
      ${device ? 'd.loyal_users' : 'a.ga4_loyal_users'} AS ga4_loyal_users,
      ${device ? 'd.inmarket_pageviews' : 'a.ga4_inmarket_pageviews'} AS ga4_inmarket_pageviews,
      a.ga4_loyal_inmarket_pv,
      ${device ? 'd.avg_engagement_time' : 'a.ga4_avg_engagement_time'} AS ga4_avg_engagement_time,
      ${device ? 'd.sessions' : 'a.ga4_sessions'} AS ga4_sessions,
      ${device ? 'd.subscribe_clicks' : 'a.ga4_subscribe_clicks'} AS ga4_subscribe_clicks,
      a.ga4_email_signups, a.ga4_ad_revenue,
      a.mf_unique_users, a.mf_pageviews, a.mf_loyal_users,
      a.mf_scroll_depth, a.mf_newsletter_signups, a.true_value, a.lifetime_value, a.snapshot_at,
      ${NEWSLETTER_TOTAL_EXPR} AS newsletter_signups_total,
      ${device ? 'd.subscribe_clicks' : SUBCLICKS_TOTAL_EXPR} AS subscribe_clicks_total
    FROM content c
    LEFT JOIN (
      SELECT wp_id, MAX(snapshot_at) as latest FROM analytics_snapshots GROUP BY wp_id
    ) latest_snap ON c.wp_id = latest_snap.wp_id
    LEFT JOIN analytics_snapshots a ON a.wp_id = latest_snap.wp_id AND a.snapshot_at = latest_snap.latest
    LEFT JOIN (
      -- Only weeks older than the live rolling-30-day window, so this can't
      -- double-count against a.mf_newsletter_signups (which already covers
      -- roughly the last 30 days as of the last sync).
      SELECT wp_id, SUM(signups) AS hist_newsletter_signups
      FROM newsletter_history_all
      WHERE period_start < date('now', '-30 days')
      GROUP BY wp_id
    ) h ON h.wp_id = c.wp_id
    LEFT JOIN (
      -- Same non-overlap reasoning as the newsletter join above, applied to
      -- daily rows instead of weekly.
      SELECT wp_id, SUM(subscribe_clicks) AS hist_subscribe_clicks
      FROM subscribe_clicks_history
      WHERE date < date('now', '-30 days')
      GROUP BY wp_id
    ) hs ON hs.wp_id = c.wp_id
    LEFT JOIN (
      -- Cloudflare Stream minutes viewed (see sync/cloudflare.js): lifetime
      -- total across all stored days, plus the trailing 30 days.
      SELECT stream_video_id,
        SUM(minutes_viewed) AS minutes_total,
        SUM(CASE WHEN date >= date('now', '-30 days') THEN minutes_viewed END) AS minutes_30d
      FROM video_minutes_daily
      GROUP BY stream_video_id
    ) vm ON vm.stream_video_id = c.stream_video_id
    LEFT JOIN (
      SELECT t.wp_id, COUNT(*) AS comments
      FROM disqus_comments d JOIN disqus_threads t ON t.thread_id = d.thread_id
      ${commentWhere.length ? 'WHERE ' + commentWhere.join(' AND ') : ''}
      GROUP BY t.wp_id
    ) dq ON dq.wp_id = c.wp_id
    LEFT JOIN (
      -- All-time emoji votes; NULL for articles whose thread hasn't been read.
      SELECT t.wp_id, COALESCE(SUM(r.votes), 0) AS reactions
      FROM disqus_reaction_checks k
      JOIN disqus_threads t ON t.thread_id = k.thread_id
      LEFT JOIN disqus_reactions r ON r.thread_id = k.thread_id
      GROUP BY t.wp_id
    ) rq ON rq.wp_id = c.wp_id
    ${device ? `LEFT JOIN content_device_metrics d ON d.wp_id = c.wp_id AND d.device = '${device}'` : ''}
    ${whereClause}
    ORDER BY ${sortCol === 'dq.comments' ? 'COALESCE(dq.comments, 0)' : sortCol === 'rq.reactions' ? 'rq.reactions IS NULL, rq.reactions' : sortCol} ${sortDir}
    ${sortInJs ? '' : 'LIMIT ? OFFSET ?'}
  `).all(...commentParams, ...params, ...(sortInJs ? [] : [limitNum, offset]));

  if (dbOnly) {
    const to = req.query.dateTo || new Date().toISOString().slice(0, 10);
    const dbm = dbWindowMetrics(db, req.query.dateFrom, to);
    for (const r of rows) applyDbWindow(r, dbm.get(r.wp_id));
    if (sortInJs) {
      const key = WINDOW_SORT[sortBy];
      const dir = sortDir === 'ASC' ? 1 : -1;
      rows.sort((a, b) => dir * (key(a) - key(b)) || a.wp_id - b.wp_id);
      rows = rows.slice(offset, offset + limitNum);
    }
  }

  if (win) {
    let windowMetrics = new Map();
    try {
      if (!win.empty) windowMetrics = await getWindowMetrics(win.from, win.to);
    } catch (err) {
      // GA4 unavailable: fall back to the stored trailing-30-day columns
      // rather than failing the whole list.
      console.error('[Server] /api/content window metrics failed:', err.message);
      win.failed = true;
    }
    if (!win.failed) {
      for (const r of rows) applyWindow(r, windowMetrics.get(r.wp_id));
      if (sortInJs) {
        const key = WINDOW_SORT[sortBy];
        const dir = sortDir === 'ASC' ? 1 : -1;
        rows.sort((a, b) => dir * (key(a) - key(b)) || a.wp_id - b.wp_id);
        rows = rows.slice(offset, offset + limitNum);
      }
    } else if (sortInJs) {
      rows = rows.slice(offset, offset + limitNum);
    }
  }

  const total = db.prepare(`
    SELECT COUNT(*) as count FROM content c ${whereClause}
  `).get(...params).count;

  res.json({
    data: rows,
    pagination: { page: pageNum, limit: limitNum, total, pages: Math.ceil(total / limitNum) },
    metrics_window: win && !win.failed ? { from: win.from, to: win.to } : null,
    db_window: dbOnly ? { from: req.query.dateFrom, to: req.query.dateTo || null } : null,
    engagement: { ...engagement, partial_range: !!engagement.covered_from && (!req.query.dateFrom || req.query.dateFrom < engagement.covered_from) },
  });
  } catch (err) {
    console.error('[Server] /api/content error:', err.message);
    res.status(500).json({ error: 'Failed to load content', message: err.message });
  }
});

// GET /api/content/summary
// Current-period totals for whatever filters the Content tab has active,
// plus — when the date filter resolves to a concrete range — the same
// totals for the immediately-preceding period of equal length. Summary
// totals only, not per-row: the Content tab lists individual articles,
// where a "vs. previous period" comparison doesn't mean anything for a
// single piece (per the user's own confirmed choice for this tab).
//
// Uses lifetime_value, not true_value — this endpoint only ever powers the
// Content tab, which is specifically about individual articles' full
// track record (see utils/trueValue.js's shapeForLifetime() for why that's
// a different number from the rolling true_value every grouped view uses).
router.get('/summary', (req, res) => {
  const db = getDb();
  const { dateFrom, dateTo } = req.query;

  function totalsFor(where, params) {
    const whereClause = where.length ? 'WHERE ' + where.join(' AND ') : '';
    const row = db.prepare(`
      SELECT
        COUNT(*) AS article_count,
        SUM(a.lifetime_value) AS total_lifetime_value,
        -- Excludes lifetime_value = 0 (excluded-from-scoring or not enough
        -- traffic yet) — same convention as Overview's KPI card, Insights,
        -- and the Writers/Sections tabs use for true_value.
        AVG(CASE WHEN a.lifetime_value > 0 THEN a.lifetime_value END) AS avg_lifetime_value
      FROM content c
      LEFT JOIN (
        SELECT wp_id, MAX(snapshot_at) AS latest FROM analytics_snapshots GROUP BY wp_id
      ) lx ON c.wp_id = lx.wp_id
      LEFT JOIN analytics_snapshots a ON a.wp_id = lx.wp_id AND a.snapshot_at = lx.latest
      ${whereClause}
    `).get(...params);
    return {
      article_count: row.article_count || 0,
      total_lifetime_value: row.total_lifetime_value || 0,
      avg_lifetime_value: row.avg_lifetime_value || 0,
    };
  }

  const { where, params } = buildContentWhere(req.query);
  const current = totalsFor(where, params);

  const previous_period = previousPeriodRange(dateFrom, dateTo);
  let previous = null;
  let changes = null;
  if (previous_period) {
    const prev = buildContentWhere(req.query, previous_period);
    previous = totalsFor(prev.where, prev.params);
    changes = {
      article_count: pctChange(current.article_count, previous.article_count),
      total_lifetime_value: pctChange(current.total_lifetime_value, previous.total_lifetime_value),
      avg_lifetime_value: pctChange(current.avg_lifetime_value, previous.avg_lifetime_value),
    };
  }

  // Comments posted in the range on the filtered articles, compared with the
  // previous period's articles over the previous period.
  let comments = null;
  let comments_change = null;
  const engagement = engagementStatus(db);
  if (engagement.has_data) {
    const count = (range) => {
      const q = buildContentWhere(req.query, range);
      return groupComments(db, "'all'", q.where.length ? q.where.join(' AND ') : '1 = 1', q.params, range.from, range.to).get('all')?.comments || 0;
    };
    comments = count({ from: dateFrom, to: dateTo });
    const ranges = comparisonRanges(dateFrom, dateTo, engagement);
    if (ranges) comments_change = pctChange(count(ranges.current), count(ranges.previous));
  }

  // All-time emoji votes on the same articles.
  const reactions = engagement.reactions.has_data
    ? groupReactions(db, "'all'", where.length ? where.join(' AND ') : '1 = 1', params).get('all') || 0
    : null;

  res.json({ ...current, changes, previous, previous_period, comments, comments_change, reactions });
});

// GET /api/content/types
router.get('/types', (req, res) => {
  const db = getDb();
  const types = db.prepare(
    'SELECT content_type, COUNT(*) as count FROM content GROUP BY content_type ORDER BY count DESC'
  ).all();
  res.json(types);
});

// GET /api/content/writers
router.get('/writers', (req, res) => {
  const db = getDb();
  const writers = db.prepare(`
    SELECT writer, COUNT(*) as count
    FROM content
    WHERE writer IS NOT NULL AND writer != ''
    GROUP BY writer
    ORDER BY count DESC
    LIMIT 200
  `).all();
  res.json(writers);
});

// GET /api/content/taxonomies
router.get('/taxonomies', (req, res) => {
  const db = getDb();
  const sections = db.prepare(
    "SELECT section, COUNT(*) as count FROM content WHERE section != '' GROUP BY section ORDER BY count DESC LIMIT 100"
  ).all();

  // Parse categories from JSON
  const catRows = db.prepare('SELECT categories FROM content WHERE categories IS NOT NULL').all();
  const catMap = new Map();
  for (const row of catRows) {
    try {
      const cats = JSON.parse(row.categories);
      for (const c of cats) {
        if (c.slug) catMap.set(c.slug, { slug: c.slug, name: c.name, count: (catMap.get(c.slug)?.count || 0) + 1 });
      }
    } catch { /* ignore */ }
  }

  const tagRows = db.prepare('SELECT tags FROM content WHERE tags IS NOT NULL').all();
  const tagMap = new Map();
  for (const row of tagRows) {
    try {
      const tags = JSON.parse(row.tags);
      for (const t of tags) {
        if (t.slug) tagMap.set(t.slug, { slug: t.slug, name: t.name, count: (tagMap.get(t.slug)?.count || 0) + 1 });
      }
    } catch { /* ignore */ }
  }

  // Google content categories — one DISTINCT wp_id per top-level category,
  // not one row per content_categories row (an article usually has several
  // category rows, and counting those would inflate the per-category count).
  const nlpCatRows = db.prepare('SELECT DISTINCT wp_id, category FROM content_categories').all();
  const nlpCatMap = new Map(); // topLevel -> Set(wp_id)
  for (const row of nlpCatRows) {
    const top = topLevelCategory(row.category);
    if (!nlpCatMap.has(top)) nlpCatMap.set(top, new Set());
    nlpCatMap.get(top).add(row.wp_id);
  }
  const nlpCategories = [...nlpCatMap.entries()]
    .map(([path, ids]) => ({ path, label: path.replace(/^\//, ''), count: ids.size }))
    .sort((a, b) => b.count - a.count);

  // Editorial Voice tags — DISTINCT wp_id per voice, same reasoning as the
  // NLP categories above (an article can carry several voices at once).
  const voiceRows = db.prepare('SELECT voice, COUNT(DISTINCT wp_id) as count FROM content_voices GROUP BY voice').all();
  const voices = voiceRows
    .map(r => ({ voice: r.voice, label: VOICE_TAXONOMY[r.voice]?.label || r.voice, count: r.count }))
    .sort((a, b) => b.count - a.count);

  res.json({
    sections,
    categories: [...catMap.values()].sort((a, b) => b.count - a.count).slice(0, 100),
    tags: [...tagMap.values()].sort((a, b) => b.count - a.count).slice(0, 200),
    nlpCategories,
    voices,
  });
});

// GET /api/content/:id
router.get('/:id', (req, res) => {
  const db = getDb();
  const wpId = parseInt(req.params.id);

  const item = db.prepare(`
    SELECT c.*, a.ga4_pageviews, a.ga4_users, a.ga4_loyal_users,
      a.ga4_inmarket_pageviews, a.ga4_loyal_inmarket_pv,
      a.ga4_avg_engagement_time, a.ga4_sessions, a.ga4_subscribe_clicks,
      a.ga4_email_signups, a.ga4_ad_revenue, a.mf_unique_users,
      a.mf_pageviews, a.mf_loyal_users, a.mf_scroll_depth,
      a.mf_recirculation_rate, a.mf_newsletter_signups, a.true_value,
      a.lifetime_value, a.snapshot_at,
      (COALESCE(h.hist_newsletter_signups, 0) + COALESCE(a.mf_newsletter_signups, 0)) AS newsletter_signups_total,
      (COALESCE(hs.hist_subscribe_clicks, 0) + COALESCE(a.ga4_subscribe_clicks, 0)) AS subscribe_clicks_total,
      vm.minutes_total AS video_minutes_total, vm.minutes_30d AS video_minutes_30d,
      (vm.minutes_30d / NULLIF(a.ga4_pageviews, 0)) AS video_min_per_pageview,
      lm.users AS lifetime_users, lm.pageviews AS lifetime_pageviews, lm.sessions AS lifetime_sessions,
      lm.loyal_users AS lifetime_loyal_users, lm.inmarket_users AS lifetime_inmarket_users,
      lm.avg_engagement_time AS lifetime_avg_engagement_time, lm.ad_revenue AS lifetime_ad_revenue,
      lm.wp_id AS lifetime_wp_id
    FROM content c
    LEFT JOIN (
      SELECT wp_id, MAX(snapshot_at) as latest FROM analytics_snapshots GROUP BY wp_id
    ) latest_snap ON c.wp_id = latest_snap.wp_id
    LEFT JOIN analytics_snapshots a ON a.wp_id = latest_snap.wp_id AND a.snapshot_at = latest_snap.latest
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
    LEFT JOIN (
      -- Cloudflare Stream minutes viewed (see sync/cloudflare.js): lifetime
      -- total across all stored days, plus the trailing 30 days.
      SELECT stream_video_id,
        SUM(minutes_viewed) AS minutes_total,
        SUM(CASE WHEN date >= date('now', '-30 days') THEN minutes_viewed END) AS minutes_30d
      FROM video_minutes_daily
      GROUP BY stream_video_id
    ) vm ON vm.stream_video_id = c.stream_video_id
    WHERE c.wp_id = ?
  `).get(wpId);

  if (!item) return res.status(404).json({ error: 'Not found' });

  const history = db.prepare(`
    SELECT * FROM analytics_snapshots WHERE wp_id = ? ORDER BY snapshot_at ASC
  `).all(wpId);

  // Top sources for this article from the latest snapshot
  const sources = db.prepare(`
    SELECT source, pageviews FROM content_sources
    WHERE wp_id = ?
      AND snapshot_at = (SELECT MAX(snapshot_at) FROM content_sources WHERE wp_id = ?)
    ORDER BY pageviews DESC
  `).all(wpId, wpId);

  const clarity = getClarityForArticle(wpId, 30);

  const settings = getSettings();
  const response = responseInputs(db, { wpId: item.wp_id }).get(item.wp_id) || noResponses();
  const rollingItem = { ...item, disqus_commenters: response.rolling.commenters, disqus_reactions: response.rolling.reactions };
  const breakdown = getValueBreakdown(rollingItem, settings);

  // Lifetime breakdown — the same model and 0-100 scale over the article's
  // whole life: Subscribe Clicks/Newsletter use their full historical+rolling
  // totals and Users/Loyal/In-Market/Engagement/Ad-Revenue come from
  // lifetime_metrics. See utils/trueValue.js's
  // shapeForLifetime() for why this differs from `breakdown` above (which
  // mirrors the rolling true_value every grouped view — Sections, Writers,
  // etc. — uses).
  const lifetimeMetrics = item.lifetime_wp_id == null ? null : {
    users: item.lifetime_users, pageviews: item.lifetime_pageviews, sessions: item.lifetime_sessions,
    loyal_users: item.lifetime_loyal_users, inmarket_users: item.lifetime_inmarket_users,
    avg_engagement_time: item.lifetime_avg_engagement_time, ad_revenue: item.lifetime_ad_revenue,
  };
  const lifetimeBreakdown = getValueBreakdown(
    shapeForLifetime(rollingItem, {
      subscribeClicksTotal: item.subscribe_clicks_total,
      newsletterSignupsTotal: item.newsletter_signups_total,
      responses: response.lifetime,
    }, lifetimeMetrics),
    settings
  );

  const categories = db.prepare(
    'SELECT category, confidence FROM content_categories WHERE wp_id = ? ORDER BY confidence DESC'
  ).all(wpId);

  const voices = db.prepare(
    'SELECT voice, confidence FROM content_voices WHERE wp_id = ? ORDER BY confidence DESC'
  ).all(wpId);

  // Everything stored about past signups (the CSV imports and the daily
  // capture — see newsletter_history_all in db.js), bucketed by week
  // (Monday), rather than the rolling-30-day mf_newsletter_signups value
  // above, so it's kept as its own field instead of merged into `history`.
  const newsletterHistory = db.prepare(`
    SELECT date(event_date, '-6 days', 'weekday 1') AS week_start, SUM(signups) AS total
    FROM newsletter_history_all
    WHERE wp_id = ?
    GROUP BY week_start
    ORDER BY week_start ASC
  `).all(wpId);

  const engagement = articleEngagement(db, wpId);

  res.json({ ...item, history, sources, categories, voices, trueValueBreakdown: breakdown, lifetimeValueBreakdown: lifetimeBreakdown, lifetimeMetrics, newsletterHistory, clarity, engagement });
});

// PUT /api/content/:id/publication — manually assign (or clear) which
// issue an article reports under, independent of its actual URL. For
// content that deliberately lives outside /publications/ (e.g. an
// annually-updated guide) but should still roll up under a publication for
// reporting — see the publication_override column comment in db.js.
// Body: { publication_override: "d-magazine/2026/september" | null }.
router.put('/:id/publication', (req, res) => {
  const db = getDb();
  const wpId = parseInt(req.params.id);
  const raw = req.body?.publication_override;

  let value = null;
  if (raw !== null && raw !== undefined && raw !== '') {
    if (typeof raw !== 'string') return res.status(400).json({ error: 'publication_override must be a string or null' });
    const parts = raw.split('/');
    if (parts.length !== 3 || !VALID_PUBLICATIONS.has(parts[0]) || !/^\d{4}$/.test(parts[1]) || !VALID_MONTHS.has(parts[2])) {
      return res.status(400).json({
        error: `publication_override must be "{publication}/{year}/{month}" — publication one of ${[...VALID_PUBLICATIONS].join(', ')}, month lowercase full name`,
      });
    }
    value = raw;
  }

  const result = db.prepare('UPDATE content SET publication_override = ? WHERE wp_id = ?').run(value, wpId);
  if (result.changes === 0) return res.status(404).json({ error: 'Not found' });
  res.json({ wp_id: wpId, publication_override: value });
});

// POST /api/content/:id/reclassify
router.post('/:id/reclassify', async (req, res) => {
  const wpId = parseInt(req.params.id);
  try {
    const result = await classifySingle(wpId);
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/content/:id/reclassify-categories
router.post('/:id/reclassify-categories', async (req, res) => {
  const wpId = parseInt(req.params.id);
  try {
    const result = await classifyCategoriesSingle(wpId);
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/content/:id/reclassify-voice
router.post('/:id/reclassify-voice', async (req, res) => {
  const wpId = parseInt(req.params.id);
  try {
    const result = await classifyVoiceSingle(wpId);
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

export default router;
