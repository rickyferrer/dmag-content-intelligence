import cron from 'node-cron';
import { syncWordPress } from './wordpress.js';
import { syncCloudflareStream } from './cloudflare.js';
import { syncCompetitors } from '../coverage/competitors.js';
import { runCoverageReport } from '../coverage/report.js';
import { mondayConfigured } from '../coverage/monday.js';
import { syncGA4 } from './ga4.js';
import { syncMarfeel } from './marfeel.js';
import { classifyUnclassified } from '../classify/userNeeds.js';
import { classifyVoicesUnclassified } from '../classify/voice.js';
import { classifyCategoriesUnclassified } from './nlp.js';
import { getDb, getSyncState, setSyncState, clearSyncState, getSettings } from '../db.js';
import { getScoreParams, valueToScore, shapeForLifetime } from '../utils/trueValue.js';
import { responseInputs, noResponses } from '../utils/engagement.js';
import { runBenchmarkCheck } from '../utils/benchmarkCheck.js';
import { shopifyConfigured, syncShopifySales } from './shopify.js';
import { syncGA4Sources, syncGA4DailyTotals, syncGA4ByDevice, syncGA4Lifetime } from './ga4.js';
import { saveLifetimeMetrics } from './lifetimeMetrics.js';
import { recordNewsletterYesterday } from './newsletterDaily.js';
import { captureSubscribeClicks } from './subscribeClicksDaily.js';
import { syncGSC, syncGSCTrend } from './gsc.js';
import { clarityConfigured, syncClarity } from './clarity.js';
import { hubspotConfigured, syncHubspotNewsletters } from './hubspot.js';
import { fetchEmailTrafficLastWeek } from './marfeel.js';
import { disqusConfigured, syncDisqus } from './disqus.js';
import { centralDate } from './newsletterDaily.js';

let syncRunning = false;
let analyticsRunning = false;
let classifyRunning = false;
let categoryClassifyRunning = false;
let voiceClassifyRunning = false;

// Score all content on a 0-100 scale using the shared strategic-efficiency model (see
// utils/trueValue.js): per-reader conversion/quality rates vs. benchmarks,
// weighted by strategic priority, shrunk by a traffic-confidence factor.
//
// Computes TWO scores per article:
//   - true_value: rolling ~30-day performance only, on a 0-100 scale. Feeds
//     every grouped rollup (Sections, Writers, User Needs, Overview,
//     Insights, AI Vulnerability) — kept intentionally "current period" per
//     the VP of Audience Development's call to keep those views rolling.
//   - lifetime_value: the same model and 0-100 scale over the article's whole
//     life. Users/Loyal/In-Market/Engagement/Ad-Revenue come from
//     lifetime_metrics (GA4 for the whole date range), and Subscribe Clicks/
//     Newsletter factor in the full historical-backfill + rolling total (see
//     shapeForLifetime()). Shown per article (Content tab, article detail) and
//     summed per magazine issue (Publications) — the sum can exceed 100.
//
// Excluded items (homepage, section fronts) are set to 0 on both so they
// never appear as top content.
export function scoreContent(db) {
  const p = getScoreParams(getSettings());

  const rows = db.prepare(`
    SELECT
      a.id, a.wp_id,
      c.excluded_from_scoring AS excluded,
      a.ga4_users, a.ga4_pageviews, a.ga4_subscribe_clicks, a.mf_newsletter_signups,
      a.ga4_loyal_users, a.ga4_inmarket_pageviews, a.ga4_avg_engagement_time, a.ga4_ad_revenue,
      (COALESCE(hs.hist_subscribe_clicks, 0) + COALESCE(a.ga4_subscribe_clicks, 0)) AS subscribe_clicks_total,
      (COALESCE(h.hist_newsletter_signups, 0) + COALESCE(a.mf_newsletter_signups, 0)) AS newsletter_signups_total,
      lm.wp_id AS lm_wp_id, lm.users AS lm_users, lm.pageviews AS lm_pageviews, lm.sessions AS lm_sessions,
      lm.loyal_users AS lm_loyal_users, lm.inmarket_users AS lm_inmarket_users,
      lm.avg_engagement_time AS lm_avg_engagement_time, lm.ad_revenue AS lm_ad_revenue
    FROM analytics_snapshots a
    JOIN (
      SELECT wp_id, MAX(snapshot_at) AS latest
      FROM analytics_snapshots GROUP BY wp_id
    ) lx ON a.wp_id = lx.wp_id AND a.snapshot_at = lx.latest
    JOIN content c ON c.wp_id = a.wp_id
    LEFT JOIN lifetime_metrics lm ON lm.wp_id = a.wp_id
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
  `).all();

  if (rows.length === 0) return;

  const responses = responseInputs(db);
  const update = db.prepare('UPDATE analytics_snapshots SET true_value = ?, lifetime_value = ? WHERE id = ?');
  let scored = 0;
  db.transaction(() => {
    for (const row of rows) {
      if (row.excluded) { update.run(0, 0, row.id); continue; }
      const response = responses.get(row.wp_id) || noResponses();
      const snap = { ...row, disqus_commenters: response.rolling.commenters, disqus_reactions: response.rolling.reactions };
      const lifetimeSnap = shapeForLifetime(snap, {
        subscribeClicksTotal: row.subscribe_clicks_total,
        newsletterSignupsTotal: row.newsletter_signups_total,
        responses: response.lifetime,
      }, row.lm_wp_id == null ? null : {
        users: row.lm_users, pageviews: row.lm_pageviews, sessions: row.lm_sessions,
        loyal_users: row.lm_loyal_users, inmarket_users: row.lm_inmarket_users,
        avg_engagement_time: row.lm_avg_engagement_time, ad_revenue: row.lm_ad_revenue,
      });
      update.run(valueToScore(snap, p), valueToScore(lifetimeSnap, p), row.id);
      scored++;
    }
  })();

  console.log(`[Scheduler] Scored ${scored} items (strategic efficiency model)`);
}

export async function runContentSync() {
  if (syncRunning) {
    console.log('[Scheduler] Content sync already running — skipping');
    return;
  }
  syncRunning = true;
  try {
    const result = await syncWordPress();
    setSyncState('last_wp_sync_status', JSON.stringify({ ...result, at: new Date().toISOString() }));
  } catch (err) {
    console.error('[Scheduler] Content sync error:', err.message);
    setSyncState('last_wp_sync_status', JSON.stringify({ error: err.message, at: new Date().toISOString() }));
  } finally {
    syncRunning = false;
  }
}

// Cloudflare Stream minutes viewed per video. Runs after the content sync so
// newly published videos already have their stream_video_id stored. Skipped
// quietly when Cloudflare isn't configured, so it never fails the daily run.
export async function runStreamSync() {
  if (!process.env.CLOUDFLARE_API_TOKEN || !process.env.CLOUDFLARE_ACCOUNT_ID) {
    console.log('[Scheduler] Cloudflare not configured — skipping Stream sync');
    return;
  }
  try {
    const result = await syncCloudflareStream();
    setSyncState('last_cloudflare_sync_status', JSON.stringify({ ...result, at: new Date().toISOString() }));
  } catch (err) {
    console.error('[Scheduler] Cloudflare Stream sync error:', err.message);
    setSyncState('last_cloudflare_sync_status', JSON.stringify({ error: err.message, at: new Date().toISOString() }));
  }
}

// Disqus comments, thread counts and emoji reactions. Runs after the content
// sync so new articles are there to match. Skipped quietly without a Disqus key.
let disqusRunning = false;
export async function runDisqusSync() {
  if (!disqusConfigured()) {
    console.log('[Scheduler] Disqus not configured (DISQUS_API_SECRET or DISQUS_API_KEY) — skipping');
    return;
  }
  if (disqusRunning) {
    console.log('[Scheduler] Disqus sync already running — skipping');
    return;
  }
  disqusRunning = true;
  try {
    const result = await syncDisqus();
    setSyncState('last_disqus_sync_status', JSON.stringify({ ...result, at: new Date().toISOString() }));
    console.log(`[Scheduler] Disqus: ${result.new_or_updated + result.backfilled} comments read, reactions on ${result.reaction_threads} threads, ${result.requests} requests, history ${result.history}`);
    scoreContent(getDb()); // comments and reactions feed Content Value
  } catch (err) {
    console.error('[Scheduler] Disqus sync error:', err.message);
    setSyncState('last_disqus_sync_status', JSON.stringify({ error: err.message, at: new Date().toISOString() }));
  } finally {
    disqusRunning = false;
  }
}

// Single-issue sales from Shopify. Skipped quietly when the store isn't
// configured, so it never fails the daily run.
export async function runShopifySync() {
  if (!shopifyConfigured()) {
    console.log('[Scheduler] Shopify not configured (SHOPIFY_STORE / SHOPIFY_ADMIN_TOKEN) — skipping');
    return;
  }
  try {
    const result = await syncShopifySales(getDb());
    setSyncState('last_shopify_sync', new Date().toISOString());
    setSyncState('last_shopify_sync_status', JSON.stringify({ ...result, at: new Date().toISOString() }));
    console.log(`[Scheduler] Shopify: ${result.units} units across ${result.products} products`);
  } catch (err) {
    console.error('[Scheduler] Shopify sync error:', err.message);
    setSyncState('last_shopify_sync_status', JSON.stringify({ error: err.message, at: new Date().toISOString() }));
  }
}

// Microsoft Clarity reader behavior (scroll depth, rage/dead clicks, ...). Skipped
// quietly without a token. `force` bypasses the "ran in the last 6h" guard for a
// manual trigger; the per-day call budget in sync/clarity.js still applies.
export async function runClaritySync({ force = false } = {}) {
  if (!clarityConfigured()) {
    console.log('[Scheduler] Clarity not configured (CLARITY_API_TOKEN) — skipping');
    return;
  }
  try {
    const result = await syncClarity({ force });
    if (result.skipped) {
      console.log(`[Scheduler] Clarity skipped: ${result.skipped}`);
      return;
    }
    setSyncState('last_clarity_sync_status', JSON.stringify({ ...result, at: new Date().toISOString() }));
    console.log(`[Scheduler] Clarity: ${result.articles} articles from ${result.urls} URLs`);
  } catch (err) {
    console.error('[Scheduler] Clarity sync error:', err.message);
    setSyncState('last_clarity_sync_status', JSON.stringify({ error: err.message, at: new Date().toISOString() }));
  }
}

// Newsletter sends, opens, clicks and section clicks from HubSpot (Newsletters
// tab). Skipped quietly without HUBSPOT_TOKEN. `forceEvents` re-reads every
// send's opens and clicks in the window, not just recent ones.
let newsletterSyncRunning = false;
export async function runNewsletterSync({ forceEvents = false } = {}) {
  if (!hubspotConfigured()) {
    console.log('[Scheduler] HubSpot not configured (HUBSPOT_TOKEN) — skipping newsletter sync');
    return;
  }
  if (newsletterSyncRunning) return;
  newsletterSyncRunning = true;
  try {
    const result = await syncHubspotNewsletters({ forceEvents });
    setSyncState('last_newsletter_sync_status', JSON.stringify({ saved: result.saved, errors: result.errors?.length || 0, at: new Date().toISOString() }));
  } catch (err) {
    console.error('[Scheduler] Newsletter sync error:', err.message);
    setSyncState('last_newsletter_sync_status', JSON.stringify({ error: err.message, at: new Date().toISOString() }));
  } finally {
    newsletterSyncRunning = false;
  }
}

// Weekly unique visitors from HubSpot email, from Marfeel. Runs Mondays, when
// "the last 7 complete days" is exactly the Monday-to-Sunday week just ended.
export async function runEmailTrafficSync() {
  try {
    const users = await fetchEmailTrafficLastWeek();
    if (users == null) { console.log('[Scheduler] Email traffic: Hs_email source not found in Marfeel response'); return; }
    const weekStart = centralDate(7);
    getDb().prepare(`INSERT INTO nl_email_traffic (week_start, users, source) VALUES (?, ?, 'marfeel')
      ON CONFLICT(week_start) DO UPDATE SET users = excluded.users, source = 'marfeel'`).run(weekStart, users);
    console.log(`[Scheduler] Email traffic: week of ${weekStart}, ${users} users`);
  } catch (err) {
    console.error('[Scheduler] Email traffic sync error:', err.message);
  }
}

// Competitor headline ingest for the Coverage Gaps report. Feeds only reach back
// about a day for the busiest sites, so this runs every few hours and the
// weekly report reads the accumulated 7-day window out of the table.
let competitorSyncRunning = false;
export async function runCompetitorSync() {
  if (competitorSyncRunning) return;
  competitorSyncRunning = true;
  try {
    await syncCompetitors();
  } catch (err) {
    console.error('[Scheduler] Competitor sync error:', err.message);
  } finally {
    competitorSyncRunning = false;
  }
}

// Monday-morning Coverage Gaps report for the week ahead. Skipped quietly when
// Monday.com isn't configured, so it never fails the scheduler.
export async function runWeeklyCoverageReport() {
  if (!mondayConfigured() || !process.env.ANTHROPIC_API_KEY) {
    console.log('[Scheduler] Coverage report not configured (MONDAY_API_TOKEN / ANTHROPIC_API_KEY) — skipping');
    return;
  }
  try {
    await runCoverageReport();
  } catch (err) {
    console.error('[Scheduler] Coverage report error:', err.message); // status already recorded by runCoverageReport
  }
}

// How much daily snapshot history to keep. Every per-article metric is a
// rolling trailing-30-day figure as of its snapshot, so comparing a period to
// an earlier one (Writers/Sections badges, Overview) needs a snapshot from
// the end of that earlier period — this bounds how far back a range's
// comparison can reach. Costs roughly one snapshot row per article per day
// (~9K rows/day at current volume); history only accrues going forward, it
// can't be backfilled.
export const SNAPSHOT_RETENTION_DAYS = 365;

// Collapse to at most one snapshot per article per calendar day (the latest
// that day), then drop anything older than `keepDays`. Analytics sync runs
// hourly, so capping by row count alone (the old approach) only retained
// ~30 hours of history — nowhere near enough for a trend chart. This keeps
// roughly the same row volume but spreads it across real calendar days.
export function pruneSnapshots(db, keepDays = SNAPSHOT_RETENTION_DAYS) {
  // Only the last couple of days can hold duplicates (every earlier day was
  // already collapsed by a previous run), so scope the window function to
  // those — scanning the whole table each hourly run would mean sorting
  // millions of rows once a year of history has accumulated. Both the inner
  // ranking AND the outer delete must share the same cutoff, otherwise the
  // NOT IN would delete every older row that isn't in the ranked subset.
  const dedupe = db.prepare(`
    DELETE FROM analytics_snapshots
    WHERE snapshot_at >= date('now', '-2 days')
      AND id NOT IN (
        SELECT id FROM (
          SELECT id, ROW_NUMBER() OVER (
            PARTITION BY wp_id, DATE(snapshot_at) ORDER BY snapshot_at DESC
          ) AS rn
          FROM analytics_snapshots
          WHERE snapshot_at >= date('now', '-2 days')
        )
        WHERE rn = 1
      )
  `).run();

  const old = db.prepare(`
    DELETE FROM analytics_snapshots WHERE snapshot_at < datetime('now', '-' || ? || ' days')
  `).run(keepDays);

  const total = dedupe.changes + old.changes;
  if (total > 0) {
    console.log(`[Scheduler] Pruned ${total} snapshots (deduped to 1/day, kept last ${keepDays} days)`);
  }
}

export async function runAnalyticsSync() {
  if (analyticsRunning) {
    console.log('[Scheduler] Analytics sync already running — skipping');
    return;
  }
  analyticsRunning = true;
  const db = getDb();

  try {
    const snapshotAt = new Date().toISOString();

    // Fetch GA4 and Marfeel in sequence (Marfeel rate limits require sequential execution anyway)
    let ga4Metrics = new Map();
    let marfeelMetrics = new Map();
    let marfeelSources = new Map(); // url → [{source, pageviews}]
    let marfeelSourceDaily = null;  // [{date, source, pageviews}] site-wide, or null

    try {
      ga4Metrics = await syncGA4();
      setSyncState('last_ga4_sync', snapshotAt);
      clearSyncState('last_ga4_sync_error');
    } catch (err) {
      console.error('[Scheduler] GA4 sync error:', err.message);
      setSyncState('last_ga4_sync_error', err.message);
    }

    let newsletterYesterday = null;
    try {
      const mfResult = await syncMarfeel();
      marfeelMetrics = mfResult.metrics || mfResult; // backward-compat if shape changes
      marfeelSources = mfResult.sourcesByUrl || new Map();
      marfeelSourceDaily = mfResult.sourceDaily || null;
      newsletterYesterday = mfResult.newsletterYesterday || null;
      setSyncState('last_marfeel_sync', snapshotAt);
    } catch (err) {
      console.error('[Scheduler] Marfeel sync error:', err.message);
    }

    // Guard: if BOTH sources returned nothing (auth failure, network outage),
    // do NOT write a batch of zero snapshots — that would overwrite the last
    // good data and make the whole dashboard read zero. Skip this run instead.
    if (ga4Metrics.size === 0 && marfeelMetrics.size === 0) {
      console.warn('[Scheduler] GA4 and Marfeel both returned no data — skipping snapshot write to preserve existing data.');
      setSyncState('last_analytics_sync_skipped', snapshotAt);
      return;
    }

    // Snapshot rows are built around the GA4 numbers, so without them every
    // article would be saved as zero and become the "latest" row. Keep the
    // previous snapshot instead; the steps that don't depend on it still run
    // (Marfeel's daily newsletter signups can't be re-fetched later).
    const haveGA4 = ga4Metrics.size > 0;
    if (!haveGA4) console.warn('[Scheduler] GA4 returned no data — keeping the previous analytics snapshot.');

    // Get all content with URLs for matching
    const content = db.prepare('SELECT wp_id, url FROM content').all();

    // ── GA4 lifetime totals — distinct readers over each article's whole life,
    // the inputs to lifetime_value. Must run before scoreContent() below. Its
    // own try/catch: if it fails, the previous lifetime_metrics rows stand
    // (the counts only ever move up) and the rest of the sync carries on.
    try {
      const lifetime = await syncGA4Lifetime();
      const saved = saveLifetimeMetrics(db, lifetime);
      console.log(`[Scheduler] Lifetime metrics: ${saved} articles saved`);
    } catch (err) {
      console.error('[Scheduler] Lifetime GA4 pass failed:', err.message);
    }

    // ── GA4 subscribe-click history — save days before they leave the rolling
    // 30-day window, so Lifetime Value can't shrink as an issue ages. Must run
    // before scoreContent() below, which reads historical_subscribe_clicks.
    // Its own try/catch so a failure never costs the rest of the sync.
    try {
      const saved = await captureSubscribeClicks(db, content);
      console.log(`[Scheduler] Subscribe-click history: re-read ${saved.lookbackDays} days, ${saved.matched} article-days saved (${saved.unmatched} paths matched no article)`);
    } catch (err) {
      console.error('[Scheduler] Saving subscribe-click history failed:', err.message);
    }

    // ── Diagnostic: log sample URL formats to diagnose Marfeel matching ──────
    if (marfeelMetrics.size > 0) {
      const mfKeys = [...marfeelMetrics.keys()].slice(0, 5);
      const contentUrls = content.slice(0, 5).map(r => r.url);
      console.log('[Scheduler] Sample Marfeel URLs:', mfKeys);
      console.log('[Scheduler] Sample content URLs:', contentUrls);

      // Check how many content URLs have a direct match
      let matchCount = 0;
      let trailingSlashCount = 0;
      let wwwCount = 0;
      for (const row of content) {
        if (!row.url) continue;
        if (marfeelMetrics.has(row.url)) { matchCount++; continue; }
        const withSlash = row.url.endsWith('/') ? row.url : row.url + '/';
        const withoutSlash = row.url.endsWith('/') ? row.url.slice(0, -1) : row.url;
        if (marfeelMetrics.has(withSlash) || marfeelMetrics.has(withoutSlash)) { trailingSlashCount++; continue; }
        const noWww = row.url.replace('://www.', '://');
        const withWww = row.url.replace('://', '://www.');
        if (marfeelMetrics.has(noWww) || marfeelMetrics.has(withWww)) { wwwCount++; }
      }
      console.log(`[Scheduler] Marfeel URL match diagnostic: exact=${matchCount}, trailing-slash-fix=${trailingSlashCount}, www-fix=${wwwCount} (of ${content.length} content items)`);
    }
    // ─────────────────────────────────────────────────────────────────────────

    const insertSnapshot = db.prepare(`
      INSERT INTO analytics_snapshots (
        wp_id, snapshot_at,
        ga4_pageviews, ga4_users, ga4_loyal_users, ga4_inmarket_pageviews,
        ga4_loyal_inmarket_pv, ga4_avg_engagement_time, ga4_sessions,
        ga4_subscribe_clicks, ga4_email_signups, ga4_ad_revenue,
        mf_unique_users, mf_pageviews, mf_loyal_users,
        mf_scroll_depth, mf_recirculation_rate, mf_newsletter_signups, true_value
      ) VALUES (
        @wp_id, @snapshot_at,
        @ga4_pageviews, @ga4_users, @ga4_loyal_users, @ga4_inmarket_pageviews,
        @ga4_loyal_inmarket_pv, @ga4_avg_engagement_time, @ga4_sessions,
        @ga4_subscribe_clicks, @ga4_email_signups, @ga4_ad_revenue,
        @mf_unique_users, @mf_pageviews, @mf_loyal_users,
        @mf_scroll_depth, @mf_recirculation_rate, @mf_newsletter_signups, @true_value
      )
    `);

    let inserted = 0;

    if (haveGA4) db.transaction(() => {
      for (const row of content) {
        const ga4 = ga4Metrics.get(row.wp_id) || {};

        // Match Marfeel by URL — try several normalisation variants
        let mf = {};
        if (row.url) {
          const url = row.url;
          const urlNoSlash = url.endsWith('/') ? url.slice(0, -1) : url;
          const urlWithSlash = url.endsWith('/') ? url : url + '/';
          const urlNoWww = url.replace('://www.', '://');
          const urlNoWwwNoSlash = urlNoWww.endsWith('/') ? urlNoWww.slice(0, -1) : urlNoWww;
          const urlNoWwwWithSlash = urlNoWww.endsWith('/') ? urlNoWww : urlNoWww + '/';

          mf = marfeelMetrics.get(url)
            || marfeelMetrics.get(urlNoSlash)
            || marfeelMetrics.get(urlWithSlash)
            || marfeelMetrics.get(urlNoWww)
            || marfeelMetrics.get(urlNoWwwNoSlash)
            || marfeelMetrics.get(urlNoWwwWithSlash)
            || {};

          // Try pathname match as last resort
          if (!Object.keys(mf).length) {
            try {
              const pathname = new URL(url).pathname;
              mf = marfeelMetrics.get(pathname)
                || marfeelMetrics.get(pathname.replace(/\/$/, ''))
                || marfeelMetrics.get(pathname.endsWith('/') ? pathname : pathname + '/')
                || {};
            } catch { /* ignore */ }
          }
        }

        const snapshot = {
          wp_id: row.wp_id,
          snapshot_at: snapshotAt,
          ga4_pageviews: ga4.ga4_pageviews || 0,
          ga4_users: ga4.ga4_users || 0,
          ga4_loyal_users: ga4.ga4_loyal_users || 0,
          ga4_inmarket_pageviews: ga4.ga4_inmarket_pageviews || 0,
          ga4_loyal_inmarket_pv: ga4.ga4_loyal_inmarket_pv || 0,
          ga4_avg_engagement_time: ga4.ga4_avg_engagement_time || 0,
          ga4_sessions: ga4.ga4_sessions || 0,
          ga4_subscribe_clicks: ga4.ga4_subscribe_clicks || 0,
          ga4_email_signups: ga4.ga4_email_signups || 0,
          ga4_ad_revenue: ga4.ga4_ad_revenue || 0,
          mf_unique_users: mf.mf_unique_users || 0,
          mf_pageviews: mf.mf_pageviews || 0,
          mf_loyal_users: mf.mf_loyal_users || 0,
          mf_scroll_depth: mf.mf_scroll_depth || 0,
          mf_recirculation_rate: mf.mf_recirculation_rate || 0,
          mf_newsletter_signups: mf.mf_newsletter_signups || 0,
          true_value: 0,
        };

        insertSnapshot.run(snapshot);
        inserted++;
      }
      // Score in the same transaction: the dashboard reads each article's
      // newest row, so unscored rows must never be visible. Slow steps follow,
      // and a restart during them used to leave every Content Value at 0.
      scoreContent(db);
    })();

    console.log(`[Scheduler] Analytics snapshot complete: ${inserted} rows`);

    // Per-article GA4 split by device (Content tab's device filter). Runs after
    // the snapshot is safely written, in its own try/catch so a failure here
    // never costs the main sync — the table just keeps its previous contents.
    try {
      await syncGA4ByDevice();
    } catch (err) {
      console.error('[Scheduler] GA4 device split error:', err.message);
    }

    // ── Write acquisition source data ─────────────────────────────────────────
    if (marfeelSources.size > 0) {
      const insertSource = db.prepare(`
        INSERT INTO content_sources (wp_id, snapshot_at, source, pageviews)
        VALUES (?, ?, ?, ?)
      `);
      // Build a URL → wp_id lookup from the content we already have
      const urlToWpId = new Map();
      for (const row of content) {
        if (!row.url) continue;
        const norm = (() => { try { const u = new URL(row.url); return u.origin + u.pathname; } catch { return row.url; } })();
        urlToWpId.set(norm, row.wp_id);
        urlToWpId.set(norm.endsWith('/') ? norm.slice(0,-1) : norm+'/', row.wp_id);
      }
      let sourcesInserted = 0;
      db.transaction(() => {
        for (const [url, sources] of marfeelSources) {
          const wpId = urlToWpId.get(url);
          if (!wpId) continue;
          for (const { source, pageviews } of sources) {
            insertSource.run(wpId, snapshotAt, source, pageviews);
            sourcesInserted++;
          }
        }
      })();
      // Prune: keep only the 30 most recent snapshot_at values in content_sources
      db.prepare(`
        DELETE FROM content_sources
        WHERE snapshot_at NOT IN (
          SELECT DISTINCT snapshot_at FROM content_sources
          ORDER BY snapshot_at DESC LIMIT 30
        )
      `).run();
      console.log(`[Scheduler] Source data: ${sourcesInserted} rows written`);
    }

    // ── Site-wide daily pageviews by source (drives the Sources date range) ──
    // Upserted so re-fetched days overwrite instead of duplicating, and
    // history accumulates past the 30-day window each query covers.
    if (marfeelSourceDaily?.length) {
      const upsertDay = db.prepare(`
        INSERT INTO source_daily (date, source, pageviews) VALUES (?, ?, ?)
        ON CONFLICT(date, source) DO UPDATE SET pageviews = excluded.pageviews
      `);
      db.transaction(() => { for (const d of marfeelSourceDaily) upsertDay.run(d.date, d.source, d.pageviews); })();
      db.prepare("DELETE FROM source_daily WHERE date < date('now', '-400 days')").run();
      console.log(`[Scheduler] Daily source series: ${marfeelSourceDaily.length} day/source points upserted`);
    } else {
      console.log('[Scheduler] Daily source series: none (Marfeel response could not be read — see the "Source-by-day query shape" log line)');
    }

    // ── GA4 source performance (channel-level conversion rates) ──────────────
    try {
      const channelRows = await syncGA4Sources();
      if (channelRows.length > 0) {
        const ins = db.prepare(`
          INSERT INTO source_performance
            (snapshot_at, channel, users, sessions, subscribe_clicks, avg_engagement_time, ad_revenue)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `);
        db.transaction(() => {
          for (const r of channelRows) {
            ins.run(snapshotAt, r.channel, r.users, r.sessions,
                    r.subscribe_clicks, r.avg_engagement_time, r.ad_revenue);
          }
        })();
        // Keep only the 30 most recent snapshots
        db.prepare(`
          DELETE FROM source_performance
          WHERE snapshot_at NOT IN (
            SELECT DISTINCT snapshot_at FROM source_performance
            ORDER BY snapshot_at DESC LIMIT 30
          )
        `).run();
        console.log(`[Scheduler] Source performance: ${channelRows.length} channels saved`);
      }
    } catch (err) {
      console.error('[Scheduler] Source performance error:', err.message);
    }

    // ── GA4 site-wide daily totals — independent of article publish dates ────
    // Powers Overview's traffic cards so a date-range filter reflects actual
    // site traffic for that window, not just articles published in it.
    try {
      const dailyRows = await syncGA4DailyTotals();
      if (dailyRows.length > 0) {
        const upsertDaily = db.prepare(`
          INSERT INTO site_daily_metrics
            (date, users, loyal_users, pageviews, sessions, subscribe_clicks, ad_revenue, avg_engagement_time, updated_at)
          VALUES (@date, @users, @loyal_users, @pageviews, @sessions, @subscribe_clicks, @ad_revenue, @avg_engagement_time, datetime('now'))
          ON CONFLICT(date) DO UPDATE SET
            users = excluded.users,
            loyal_users = excluded.loyal_users,
            pageviews = excluded.pageviews,
            sessions = excluded.sessions,
            subscribe_clicks = excluded.subscribe_clicks,
            ad_revenue = excluded.ad_revenue,
            avg_engagement_time = excluded.avg_engagement_time,
            updated_at = datetime('now')
        `);
        db.transaction(() => {
          for (const r of dailyRows) upsertDaily.run(r);
        })();
        console.log(`[Scheduler] Site daily metrics: ${dailyRows.length} days upserted`);
      }
    } catch (err) {
      console.error('[Scheduler] Site daily metrics error:', err.message);
    }

    // ── Marfeel newsletter signups — yesterday, site-wide and per page ───────
    // Marfeel's API has no absolute date range (an `offset` is silently
    // ignored) and its per-article number is a rolling 30-day total, so a
    // day's signups are lost unless saved as the day completes. "Last 1 day"
    // is YESTERDAY'S finished total (never today so far), so that's what gets
    // recorded, under yesterday's date — see sync/newsletterDaily.js. The
    // site-wide row's ON CONFLICT only touches the newsletter column, so it
    // never clobbers the GA4-sourced fields on that date.
    // Its own try/catch so a failure here never costs the rest of the sync.
    if (newsletterYesterday) {
      try {
        const saved = recordNewsletterYesterday(db, newsletterYesterday, content);
        console.log(`[Scheduler] Newsletter signups for ${saved.date}: ${saved.site_total} site-wide, ${saved.articles} articles saved (${saved.unmatched} URLs matched no article)`);
      } catch (err) {
        console.error('[Scheduler] Saving yesterday\'s newsletter signups failed:', err.message);
      }
    }

    // ── Search Console — real per-page, per-query search performance ─────────
    // Powers the AI vulnerability model's query classification (real queries,
    // not just a title-text heuristic). Non-fatal if not yet granted access.
    try {
      const gscByUrl = await syncGSC();
      if (gscByUrl.size > 0) {
        const urlToWpId = new Map();
        for (const row of content) {
          if (!row.url) continue;
          const norm = (() => { try { const u = new URL(row.url); return u.origin + u.pathname; } catch { return row.url; } })();
          urlToWpId.set(norm, row.wp_id);
          urlToWpId.set(norm.endsWith('/') ? norm.slice(0, -1) : norm + '/', row.wp_id);
        }

        const insertGsc = db.prepare(`
          INSERT INTO gsc_queries (wp_id, snapshot_at, query, clicks, impressions, ctr, position)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `);
        let gscInserted = 0, gscMatched = 0;
        db.transaction(() => {
          for (const [url, queries] of gscByUrl) {
            const wpId = urlToWpId.get(url);
            if (!wpId) continue;
            gscMatched++;
            for (const q of queries) {
              insertGsc.run(wpId, snapshotAt, q.query, q.clicks, q.impressions, q.ctr, q.position);
              gscInserted++;
            }
          }
        })();
        // Keep only the 5 most recent snapshots (each covers a 90-day window, so
        // this is plenty of history without letting the table grow unbounded).
        db.prepare(`
          DELETE FROM gsc_queries
          WHERE snapshot_at NOT IN (
            SELECT DISTINCT snapshot_at FROM gsc_queries
            ORDER BY snapshot_at DESC LIMIT 5
          )
        `).run();
        console.log(`[Scheduler] GSC: ${gscInserted} query rows written for ${gscMatched} articles`);
      }
      setSyncState('last_gsc_sync', snapshotAt);
      clearSyncState('last_gsc_sync_error');
    } catch (err) {
      console.error('[Scheduler] GSC sync error:', err.message);
      setSyncState('last_gsc_sync_error', err.message);
    }

    // ── Search Console — per-page daily trend (no query dimension) ───────────
    // Fills the CTR-decline fallback signal for articles that never earn
    // enough per-query clicks to appear in gsc_queries. Independent try/catch
    // so a trend-sync failure doesn't block the per-query sync above.
    try {
      const trendByUrl = await syncGSCTrend();
      if (trendByUrl.size > 0) {
        const urlToWpId = new Map();
        for (const row of content) {
          if (!row.url) continue;
          const norm = (() => { try { const u = new URL(row.url); return u.origin + u.pathname; } catch { return row.url; } })();
          urlToWpId.set(norm, row.wp_id);
          urlToWpId.set(norm.endsWith('/') ? norm.slice(0, -1) : norm + '/', row.wp_id);
        }

        const upsertTrend = db.prepare(`
          INSERT INTO gsc_page_daily (wp_id, date, clicks, impressions, ctr, position)
          VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(wp_id, date) DO UPDATE SET
            clicks = excluded.clicks, impressions = excluded.impressions,
            ctr = excluded.ctr, position = excluded.position
        `);
        let trendUpserted = 0, trendMatched = 0;
        db.transaction(() => {
          for (const [url, days] of trendByUrl) {
            const wpId = urlToWpId.get(url);
            if (!wpId) continue;
            trendMatched++;
            for (const d of days) {
              upsertTrend.run(wpId, d.date, d.clicks, d.impressions, d.ctr, d.position);
              trendUpserted++;
            }
          }
        })();
        // Each sync re-fetches the full 90-day window, so any stored day
        // older than that has aged out of GSC's own lookback — drop it.
        db.prepare(`DELETE FROM gsc_page_daily WHERE date < date('now', '-95 days')`).run();
        console.log(`[Scheduler] GSC trend: ${trendUpserted} day rows written for ${trendMatched} articles`);
      }
      setSyncState('last_gsc_trend_sync', snapshotAt);
      clearSyncState('last_gsc_trend_sync_error');
    } catch (err) {
      console.error('[Scheduler] GSC trend sync error:', err.message);
      setSyncState('last_gsc_trend_sync_error', err.message);
    }

    // ── Re-score (new rows were already scored when they were saved) ──────────
    scoreContent(db);

    // ── Retention: keep last 30 snapshots per content item ────────────────────
    pruneSnapshots(db);

    // Only a run that saved a snapshot counts as a completed sync.
    setSyncState(haveGA4 ? 'last_analytics_sync' : 'last_analytics_sync_skipped', snapshotAt);
    if (haveGA4) clearSyncState('last_analytics_sync_skipped');

  } catch (err) {
    console.error('[Scheduler] Analytics sync error:', err.message);
  } finally {
    analyticsRunning = false;
  }
}

export async function runClassification() {
  if (classifyRunning) {
    console.log('[Scheduler] Classification already running — skipping');
    return;
  }
  classifyRunning = true;
  try {
    await classifyUnclassified();
  } catch (err) {
    console.error('[Scheduler] Classification error:', err.message);
  } finally {
    classifyRunning = false;
  }
}

// Only classifies NEW/edited content (a small batch — see sync/nlp.js).
// Backfilling the existing library is a separate, manually-run script since
// classifyText has real per-request cost at this repo's content volume.
export async function runCategoryClassification() {
  if (categoryClassifyRunning) {
    console.log('[Scheduler] Category classification already running — skipping');
    return;
  }
  categoryClassifyRunning = true;
  try {
    await classifyCategoriesUnclassified();
  } catch (err) {
    console.error('[Scheduler] Category classification error:', err.message);
  } finally {
    categoryClassifyRunning = false;
  }
}

// Only classifies NEW/edited content (a small batch — see classify/voice.js).
// Backfilling the existing library is a separate, manually-run script since
// each classification is a billed Claude call at this repo's content volume.
export async function runVoiceClassification() {
  if (voiceClassifyRunning) {
    console.log('[Scheduler] Voice classification already running — skipping');
    return;
  }
  voiceClassifyRunning = true;
  try {
    await classifyVoicesUnclassified();
  } catch (err) {
    console.error('[Scheduler] Voice classification error:', err.message);
  } finally {
    voiceClassifyRunning = false;
  }
}

const BENCHMARK_CHECK_INTERVAL_MS = 30 * 24 * 60 * 60 * 1000;

// Runs the Content Value benchmark recalibration check (utils/benchmarkCheck.js)
// only if 30+ days have passed since the last one (or it's never run) — a
// true rolling 30-day cadence, piggybacked on the existing daily cron rather
// than its own cron schedule, since node-cron is calendar-based and has no
// native "every N days" expression. `force` bypasses the gate for the manual
// "Run Check Now" trigger (see routes/settings.js).
export function runBenchmarkCheckIfDue(force = false) {
  const db = getDb();
  if (!force) {
    const last = db.prepare("SELECT value FROM sync_state WHERE key = 'last_benchmark_check'").get();
    if (last?.value && Date.now() - new Date(last.value).getTime() < BENCHMARK_CHECK_INTERVAL_MS) {
      return null; // not due yet
    }
  }
  const flagged = runBenchmarkCheck(db, getSettings());
  console.log(`[Scheduler] Benchmark check complete — ${flagged.length} dimension(s) flagged for review`);
  return flagged;
}

// Bump when the Content Value model changes, so the stored scores are redone
// once on the next start instead of waiting for a sync.
const SCORE_MODEL = 'reader-response-1';
function rescoreIfModelChanged() {
  if (getSyncState('score_model') === SCORE_MODEL) return;
  try {
    scoreContent(getDb());
    setSyncState('score_model', SCORE_MODEL);
  } catch (err) {
    console.error('[Scheduler] Rescore for the new model failed:', err.message);
  }
}

export function initScheduler() {
  setImmediate(rescoreIfModelChanged);

  // Full sync once a day at 6:00am Central — content, then analytics
  // (GA4/Marfeel/GSC), then classification, run sequentially in that order
  // so each stage has fresh data from the one before it.
  cron.schedule('0 6 * * *', async () => {
    console.log('[Scheduler] Triggering daily full sync (content → analytics → classification)');
    await runContentSync();
    await runStreamSync();
    await runAnalyticsSync();
    await runClaritySync();
    await runShopifySync();
    await runClassification();
    await runCategoryClassification();
    await runVoiceClassification();
    // Last: it paces itself against Disqus's hourly limit and runs for minutes.
    await runDisqusSync();
    try {
      runBenchmarkCheckIfDue();
    } catch (err) {
      console.error('[Scheduler] Benchmark check error:', err.message);
    }
  }, { timezone: 'America/Chicago' });

  // Competitor headlines every 3 hours; the Coverage Gaps report Monday 7:00am
  // Central, after the 6am sync so the week's agenda and our own published
  // content are fresh.
  cron.schedule('25 */3 * * *', () => { runCompetitorSync(); }, { timezone: 'America/Chicago' });
  // Newsletters before the 6am full sync, so the two never overlap; Marfeel's
  // email-traffic week closes on Sunday, so that one runs Monday mornings.
  cron.schedule('15 5 * * *', () => { runNewsletterSync(); }, { timezone: 'America/Chicago' });
  cron.schedule('50 6 * * 1', () => { runEmailTrafficSync(); }, { timezone: 'America/Chicago' });
  cron.schedule('0 7 * * 1', () => { runWeeklyCoverageReport(); }, { timezone: 'America/Chicago' });

  // First deploy: don't wait for the next 3-hour tick to start collecting.
  setTimeout(() => {
    if (!getDb().prepare('SELECT 1 FROM competitor_articles LIMIT 1').get()) runCompetitorSync();
  }, 30000);

  console.log('[Scheduler] Cron jobs initialized — daily full sync at 6:00am Central, competitor headlines every 3h, coverage report Mondays 7:00am Central');
}

// Watermarks that should update roughly daily — flagged stale if older than this,
// so a silently-frozen sync (e.g. a process crash mid-run that never reaches the
// final setSyncState call) surfaces in the UI instead of going unnoticed for weeks.
const STALE_SYNC_THRESHOLD_HOURS = 36;
const WATCHED_SYNC_KEYS = ['last_wp_sync', 'last_analytics_sync', 'last_gsc_sync'];

// sync_state also caches API credentials (e.g. marfeel_token). This feeds an
// endpoint every signed-in user can read, so never include them.
const SECRET_STATE_KEY = /token|secret|password|credential/i;

export function getSyncStatus() {
  const db = getDb();
  const state = db.prepare('SELECT key, value, updated_at FROM sync_state').all()
    .filter(r => !SECRET_STATE_KEY.test(r.key));
  const result = Object.fromEntries(state.map(r => [r.key, { value: r.value, updated_at: r.updated_at }]));

  for (const key of WATCHED_SYNC_KEYS) {
    const entry = result[key];
    if (!entry) {
      // Never synced even once — genuinely stale, but there's no age to report.
      // (Infinity would serialize to `null` over JSON anyway, so be explicit.)
      result[key] = { value: null, updated_at: null, staleHours: null, stale: true };
      continue;
    }
    // updated_at is written via SQLite's datetime('now'), which is UTC with no
    // timezone suffix — append one so Date.parse doesn't treat it as local time.
    const ageMs = Date.now() - Date.parse(entry.updated_at.replace(' ', 'T') + 'Z');
    const staleHours = Math.floor(ageMs / 3_600_000);
    result[key] = { ...entry, staleHours, stale: staleHours > STALE_SYNC_THRESHOLD_HOURS };
  }

  return result;
}
