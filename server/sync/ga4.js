import { existsSync, readFileSync } from 'fs';
import { getDb } from '../db.js';
import { DATA_START } from '../utils/dataStart.js';

const PROPERTY_ID = process.env.GA4_PROPERTY_ID || '320675632';
const KEY_FILE = process.env.GA4_KEY_FILE || './credentials/ga4-service-account.json';
const OAUTH_TOKEN_FILE = './credentials/ga4-oauth-token.json';
const GA4_REST_BASE = `https://analyticsdata.googleapis.com/v1beta/properties/${PROPERTY_ID}`;

const DFW_CITIES = [
  'Dallas', 'Fort Worth', 'Plano', 'Irving', 'Arlington',
  'Frisco', 'McKinney', 'Garland', 'Denton', 'Richardson',
  'Lewisville', 'Carrollton', 'Allen', 'Mesquite', 'Grand Prairie',
  // Added Oct 2026: affluent northern/western suburbs the original list missed.
  // Several of these (Addison, Mansfield, Bedford, Highland Park, University
  // Park, DeSoto, Celina, Westlake) also exist outside Texas; they're included
  // because the audience is overwhelmingly local — see isDFW().
  'Southlake', 'Grapevine', 'Flower Mound', 'Coppell', 'Colleyville',
  'Keller', 'Euless', 'Rockwall', 'Rowlett', 'Wylie', 'Sachse',
  'The Colony', 'Little Elm', 'Farmers Branch', 'North Richland Hills',
  'Haltom City', 'Cedar Hill', 'Duncanville', 'Waxahachie', 'Burleson',
  'Prosper', 'Trophy Club',
  'Addison', 'Mansfield', 'Bedford', 'Highland Park', 'University Park',
  'DeSoto', 'Celina', 'Westlake',
];

// Per the executive team: "Ad Revenue" everywhere in this app is now a
// NOTIONAL figure — ad impressions × an assumed flat CPM — not GA4's actual
// tracked ad revenue (totalRevenue/totalAdRevenue). This deliberately trades
// real-world accuracy for a number that isolates traffic's ad-supported
// VALUE from real-world CPM noise (seasonality, buyer demand, viewability),
// which is what a flat-CPM model is for. It runs meaningfully lower than
// real revenue for this property (~$28K vs. ~$44K over a recent 30-day
// window) — that gap is expected, not a bug, and not something to reconcile.
// Override without a redeploy via AD_CPM if the assumed rate ever changes.
const AD_CPM = parseFloat(process.env.AD_CPM || '10');
function adRevenueFromImpressions(impressions) {
  return (impressions || 0) * AD_CPM / 1000;
}

// ── Auth ──────────────────────────────────────────────────────────────────────

let cachedAccessToken = null;
let tokenExpiry = 0;

// Authenticate to GA4. Prefers the service account (never expires); falls back
// to the OAuth refresh-token file if the service account is unavailable.
async function serviceAccountToken() {
  const { GoogleAuth } = await import('google-auth-library');

  // Support credentials passed as a base64-encoded env var (e.g. on Render)
  // instead of a file on disk.
  let authConfig;
  if (process.env.GA4_SERVICE_ACCOUNT_JSON) {
    const credentials = JSON.parse(Buffer.from(process.env.GA4_SERVICE_ACCOUNT_JSON, 'base64').toString('utf8'));
    authConfig = { credentials, scopes: ['https://www.googleapis.com/auth/analytics.readonly'] };
  } else {
    authConfig = { keyFile: KEY_FILE, scopes: ['https://www.googleapis.com/auth/analytics.readonly'] };
  }

  const auth = new GoogleAuth(authConfig);
  const client = await auth.getClient();
  const { token } = await client.getAccessToken();
  return token;
}

async function oauthToken() {
  const { client_id, client_secret, refresh_token } = JSON.parse(readFileSync(OAUTH_TOKEN_FILE, 'utf8'));
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id, client_secret, refresh_token, grant_type: 'refresh_token' }),
  });
  const data = await res.json();
  if (data.error) throw new Error(`GA4 token refresh failed: ${data.error_description || data.error}`);
  return data.access_token;
}

async function getAccessToken() {
  if (cachedAccessToken && Date.now() < tokenExpiry - 60000) return cachedAccessToken;

  // 1. Prefer the service account — no weekly expiry.
  if (process.env.GA4_SERVICE_ACCOUNT_JSON || (KEY_FILE && existsSync(KEY_FILE))) {
    try {
      cachedAccessToken = await serviceAccountToken();
      tokenExpiry = Date.now() + 3500 * 1000;
      return cachedAccessToken;
    } catch (err) {
      console.warn('[GA4] Service account auth failed, falling back to OAuth:', err.message);
    }
  }

  // 2. Fall back to the OAuth refresh token (expires ~weekly in Testing mode).
  if (existsSync(OAUTH_TOKEN_FILE)) {
    cachedAccessToken = await oauthToken();
    tokenExpiry = Date.now() + 3600 * 1000;
    return cachedAccessToken;
  }

  throw new Error('No GA4 credentials found. Add a service account key or run scripts/setup-ga4-oauth.mjs.');
}

// ── REST API helper ───────────────────────────────────────────────────────────

async function ga4Request(endpoint, body) {
  const token = await getAccessToken();
  const res = await fetch(`${GA4_REST_BASE}${endpoint}`, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: { message: res.statusText } }));
    throw new Error(`GA4 API error ${res.status}: ${err.error?.message || JSON.stringify(err)}`);
  }
  return res.json();
}

// Convert GA4 REST response rows into a usable array
function parseRows(response) {
  const dimHeaders = response.dimensionHeaders?.map(h => h.name) || [];
  const metHeaders = response.metricHeaders?.map(h => h.name) || [];
  return (response.rows || []).map(row => {
    const obj = {};
    row.dimensionValues?.forEach((v, i) => { obj[dimHeaders[i]] = v.value; });
    row.metricValues?.forEach((v, i) => { obj[metHeaders[i]] = parseFloat(v.value) || 0; });
    return obj;
  });
}

// Fetch EVERY row of a report, paging with offset until GA4's reported
// rowCount is exhausted. A fixed `limit` with no paging silently drops
// everything past it: this property has ~175K distinct pagePaths in a 30-day
// window, so a 10,000-row read only ever saw the busiest ~6%. Rows are ordered
// by the dimensions (not a metric) so the order stays stable across pages
// even though today's counts keep moving between requests.
//
// Memory: the server has 512 MB. At 100,000 rows a page, with every row held
// until the last one arrived, a 90-day per-article pull needed more than that
// and crashed the process. So pages are small, and `keep` throws away rows that
// aren't needed (nearly all of them — most pagePaths aren't our articles) as
// each page arrives.
const PAGE_SIZE = 25000;
async function ga4Paged(body, keep) {
  const rows = [];
  const orderBys = body.dimensions.map(d => ({ dimension: { dimensionName: d.name } }));
  for (let offset = 0; ; offset += PAGE_SIZE) {
    const res = await ga4Request(':runReport', { ...body, orderBys, limit: PAGE_SIZE, offset });
    for (const row of parseRows(res)) {
      if (!keep || keep(row)) rows.push(row);
    }
    if (offset + PAGE_SIZE >= (res.rowCount || 0)) break;
  }
  return rows;
}

// ga4Paged filter: only rows whose pagePath is one of our articles (any
// trailing-slash spelling), given a pathname → wp_id map.
function onOurPages(pathMap) {
  return (row) => {
    const path = (row.pagePath || '').replace(/\/$/, '') || '/';
    return pathMap.has(path) || pathMap.has(path + '/');
  };
}

// ── Sync ──────────────────────────────────────────────────────────────────────

function isDFW(city) {
  if (!city) return false;
  return DFW_CITIES.some(c => city.toLowerCase().includes(c.toLowerCase()));
}

export async function syncGA4() {
  const db = getDb();
  const content = db.prepare("SELECT wp_id, url FROM content WHERE url IS NOT NULL AND url != ''").all();

  if (content.length === 0) {
    console.log('[GA4] No content to sync');
    return new Map();
  }

  // Build a pathname → wp_id map for matching GA4 pagePaths to our content
  const pathMap = new Map();
  for (const row of content) {
    try {
      const u = new URL(row.url);
      const path = u.pathname.replace(/\/$/, '') || '/';
      pathMap.set(path, row.wp_id);
      pathMap.set(path + '/', row.wp_id);
    } catch {
      pathMap.set(row.url, row.wp_id);
    }
  }

  const allMetrics = new Map(); // wp_id → metrics

  console.log('[GA4] Starting analytics sync');
  const ours = onOurPages(pathMap);

  try {
    // ── Query 1: Main metrics ─────────────────────────────────────────────────
    // Accumulate, don't assign: GA4 can return one article under several
    // pagePath variants (`/x/`, `/x`, `/x//`) that all normalize to the same
    // wp_id. Rows used to arrive pageviews-descending, so the smallest variant
    // came last and overwrote the real one — an article with 6,882 pageviews on
    // `/x/` was stored as the 28 on `/x`. Pageviews, sessions, and ad impressions are
    // additive. Users are summed too, which slightly overcounts a reader who
    // hit two variants (GA4 can't dedupe across pagePath rows); engagement is
    // averaged weighted by sessions. Sub-paths (`/x/date/weekend`) are not in
    // pathMap, so they stay separate pages and don't count toward the article.
    const engTotal = new Map(); // wp_id → sum(avgSessionDuration × sessions)
    const mainRows = await ga4Paged({
      dateRanges: [{ startDate: '30daysAgo', endDate: 'today' }],
      dimensions: [{ name: 'pagePath' }],
      metrics: [
        { name: 'screenPageViews' },
        { name: 'activeUsers' },
        { name: 'averageSessionDuration' },
        { name: 'sessions' },
        { name: 'publisherAdImpressions' },
      ],
    }, ours);

    for (const row of mainRows) {
      const path = (row.pagePath || '').replace(/\/$/, '') || '/';
      const wpId = pathMap.get(path) || pathMap.get(path + '/');
      if (!wpId) continue;
      if (!allMetrics.has(wpId)) {
        allMetrics.set(wpId, {
          ga4_pageviews: 0,
          ga4_users: 0,
          ga4_avg_engagement_time: 0,
          ga4_sessions: 0,
          ga4_ad_revenue: 0,
          ga4_loyal_users: 0,
          ga4_inmarket_pageviews: 0,
          ga4_loyal_inmarket_pv: 0,
          ga4_subscribe_clicks: 0,
          ga4_email_signups: 0,
        });
      }
      const m = allMetrics.get(wpId);
      const sessions = Math.round(row.sessions || 0);
      m.ga4_pageviews += Math.round(row.screenPageViews || 0);
      m.ga4_users += Math.round(row.activeUsers || 0);
      m.ga4_sessions += sessions;
      m.ga4_ad_revenue += adRevenueFromImpressions(row.publisherAdImpressions);
      engTotal.set(wpId, (engTotal.get(wpId) || 0) + (row.averageSessionDuration || 0) * sessions);
    }
    for (const [wpId, m] of allMetrics) {
      m.ga4_avg_engagement_time = m.ga4_sessions > 0 ? engTotal.get(wpId) / m.ga4_sessions : 0;
    }

    // ── Query 2: DFW in-market active users ───────────────────────────────────
    // Filtered to DFW cities server-side (same case-insensitive "contains"
    // match as isDFW) — every pagePath × city pair is millions of rows.
    const geoRows = await ga4Paged({
      dateRanges: [{ startDate: '30daysAgo', endDate: 'today' }],
      dimensions: [{ name: 'pagePath' }, { name: 'city' }],
      metrics: [{ name: 'activeUsers' }],
      dimensionFilter: { orGroup: { expressions: DFW_CITIES.map(c => ({
        filter: { fieldName: 'city', stringFilter: { matchType: 'CONTAINS', value: c } },
      })) } },
    }, ours);

    for (const row of geoRows) {
      if (!isDFW(row.city)) continue;
      const path = (row.pagePath || '').replace(/\/$/, '') || '/';
      const wpId = pathMap.get(path) || pathMap.get(path + '/');
      if (!wpId) continue;
      if (!allMetrics.has(wpId)) allMetrics.set(wpId, { ga4_pageviews: 0, ga4_users: 0, ga4_avg_engagement_time: 0, ga4_sessions: 0, ga4_ad_revenue: 0, ga4_loyal_users: 0, ga4_inmarket_pageviews: 0, ga4_loyal_inmarket_pv: 0, ga4_subscribe_clicks: 0, ga4_email_signups: 0 });
      allMetrics.get(wpId).ga4_inmarket_pageviews += Math.round(row.activeUsers || 0);
    }

    // ── Query 3: Loyal users — GA4 audience "3 or more sessions, last 30 days" ──
    const loyalRows = await ga4Paged({
      dateRanges: [{ startDate: '30daysAgo', endDate: 'today' }],
      dimensions: [{ name: 'pagePath' }, { name: 'audienceName' }],
      metrics: [{ name: 'activeUsers' }],
      dimensionFilter: {
        filter: {
          fieldName: 'audienceName',
          stringFilter: { matchType: 'EXACT', value: '3 or more sessions, last 30 days' },
        },
      },
    }, ours);

    for (const row of loyalRows) {
      const path = (row.pagePath || '').replace(/\/$/, '') || '/';
      const wpId = pathMap.get(path) || pathMap.get(path + '/');
      if (!wpId) continue;
      if (allMetrics.has(wpId)) {
        allMetrics.get(wpId).ga4_loyal_users += Math.round(row.activeUsers || 0);
      }
    }

    // Cap loyal_users AND inmarket_pageviews (DFW users) at total users — GA4's
    // audience/geo dimensions are property-level and can return more "loyal" or
    // "DFW" visitors to a URL than that URL's own total users (especially on
    // recurring articles with a stable URL that build up audience visits across
    // multiple publications). Both are always a subset of total. Only loyal was
    // capped here originally; DFW users being uncapped let a handful of articles
    // report an in-market SHARE over 100% (as high as 150x observed), which both
    // corrupted the In-Market scoring dimension and inflated the displayed
    // In-Market % on the Content tab / Overview / article detail.
    for (const [, m] of allMetrics) {
      m.ga4_loyal_users = Math.min(m.ga4_loyal_users, m.ga4_users);
      m.ga4_inmarket_pageviews = Math.min(m.ga4_inmarket_pageviews, m.ga4_users);
    }

    // Approximate loyal in-market: loyal_users × (inmarket_users / total_users)
    for (const [wpId, m] of allMetrics) {
      const ratio = m.ga4_users > 0
        ? Math.min(1, m.ga4_inmarket_pageviews / m.ga4_users)
        : 0;
      m.ga4_loyal_inmarket_pv = Math.round(m.ga4_loyal_users * ratio);
    }

    // ── Query 4: subscribe_click events ───────────────────────────────────────
    const subRows = await ga4Paged({
      dateRanges: [{ startDate: '30daysAgo', endDate: 'today' }],
      dimensions: [{ name: 'pagePath' }, { name: 'eventName' }],
      metrics: [{ name: 'eventCount' }],
      dimensionFilter: {
        filter: { fieldName: 'eventName', stringFilter: { matchType: 'EXACT', value: 'subscribe_click' } },
      },
    }, ours);

    for (const row of subRows) {
      const path = (row.pagePath || '').replace(/\/$/, '') || '/';
      const wpId = pathMap.get(path) || pathMap.get(path + '/');
      if (!wpId) continue;
      if (allMetrics.has(wpId)) {
        allMetrics.get(wpId).ga4_subscribe_clicks += Math.round(row.eventCount || 0);
      }
    }

    // ── Query 5: email_signup events ──────────────────────────────────────────
    const signupRows = await ga4Paged({
      dateRanges: [{ startDate: '30daysAgo', endDate: 'today' }],
      dimensions: [{ name: 'pagePath' }, { name: 'eventName' }],
      metrics: [{ name: 'eventCount' }],
      dimensionFilter: {
        filter: { fieldName: 'eventName', stringFilter: { matchType: 'EXACT', value: 'email_signup' } },
      },
    }, ours);

    for (const row of signupRows) {
      const path = (row.pagePath || '').replace(/\/$/, '') || '/';
      const wpId = pathMap.get(path) || pathMap.get(path + '/');
      if (!wpId) continue;
      if (allMetrics.has(wpId)) {
        allMetrics.get(wpId).ga4_email_signups += Math.round(row.eventCount || 0);
      }
    }

  } catch (err) {
    console.error('[GA4] API error:', err.message);
    throw err;
  }

  const withLoyal = [...allMetrics.values()].filter(m => m.ga4_loyal_users > 0).length;
  const withSub   = [...allMetrics.values()].filter(m => m.ga4_subscribe_clicks > 0).length;
  console.log(`[GA4] Fetched metrics for ${allMetrics.size} URLs — loyal_users>0: ${withLoyal}, subscribe_clicks>0: ${withSub}`);
  return allMetrics;
}

// GA4's `date` dimension returns values as YYYYMMDD — convert to YYYY-MM-DD.
function formatGA4Date(raw) {
  if (!raw || raw.length !== 8) return raw;
  return `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)}`;
}

// Users and loyal users are DISTINCT-COUNT metrics, not additive event counts
// like pageviews or clicks — summing per-day snapshots across a range
// over-counts every repeat visitor once per day they showed up (a reader who
// visits 15 of 30 days would be counted 15 times, not once). This is
// especially severe for loyal users, since "loyal" is by definition a repeat
// visitor — nearly all of them appear on many days in the window. So unlike
// pageviews/subscribe_clicks/ad_revenue (safe to pre-aggregate daily and
// sum), users/loyal_users must be queried live with a SINGLE consolidated
// date range to get a true period-unique count.
export async function fetchUsersForRange(dateFrom, dateTo) {
  const dateRanges = dateFrom && dateTo
    ? [{ startDate: dateFrom, endDate: dateTo }]
    : [{ startDate: '2020-01-01', endDate: 'today' }]; // "all time" fallback — GA4 didn't exist before this, so it's safe for any real property

  const data = await ga4Request(':runReport', {
    dateRanges,
    metrics: [{ name: 'activeUsers' }],
  });
  const row = parseRows(data)[0];
  return Math.round(row?.activeUsers || 0);
}

// Returns the raw loyal-user count for the range — cap against total users
// at the call site (callers already need the total anyway, so this avoids
// firing a redundant fetchUsersForRange call internally).
export async function fetchLoyalUsersForRange(dateFrom, dateTo) {
  const dateRanges = dateFrom && dateTo
    ? [{ startDate: dateFrom, endDate: dateTo }]
    : [{ startDate: '2020-01-01', endDate: 'today' }]; // "all time" fallback — GA4 didn't exist before this, so it's safe for any real property

  const data = await ga4Request(':runReport', {
    dateRanges,
    dimensions: [{ name: 'audienceName' }],
    metrics: [{ name: 'activeUsers' }],
    dimensionFilter: {
      filter: {
        fieldName: 'audienceName',
        stringFilter: { matchType: 'EXACT', value: '3 or more sessions, last 30 days' },
      },
    },
  });
  const row = parseRows(data)[0];
  return Math.round(row?.activeUsers || 0);
}

// Returns the raw DFW ("in-market") active-user count for the range — same
// cap-at-call-site convention as fetchLoyalUsersForRange. GA4 has no
// built-in "in a list of cities" filter, so this fetches every city for the
// range and sums the DFW-matching ones client-side, same as syncGA4()'s
// per-article Query 2 above (just without the pagePath breakdown).
export async function fetchInMarketUsersForRange(dateFrom, dateTo) {
  const dateRanges = dateFrom && dateTo
    ? [{ startDate: dateFrom, endDate: dateTo }]
    : [{ startDate: '2020-01-01', endDate: 'today' }]; // "all time" fallback — GA4 didn't exist before this, so it's safe for any real property

  const data = await ga4Request(':runReport', {
    dateRanges,
    dimensions: [{ name: 'city' }],
    metrics: [{ name: 'activeUsers' }],
    limit: 10000,
  });

  let total = 0;
  for (const row of parseRows(data)) {
    if (isDFW(row.city)) total += Math.round(row.activeUsers || 0);
  }
  return total;
}

// Weekly UNIQUE readers (total, loyal, DFW) for a date range — one GA4 query
// per metric with GA4's ISO-week dimension, so each week's figure is a true
// distinct count for that week. Summing daily figures instead would count a
// reader once per day they showed up (see the comment above
// fetchUsersForRange), which is why the Overview trend can't just read
// these off site_daily_metrics. Used by the Overview card trend panels
// (routes/analytics.js's /overview-trend).
//
// Returns [{ iso_week: '202640', users, loyal_users, inmarket_users }] sorted
// by week. The first/last week are partial if the range doesn't start on a
// Monday / end on a Sunday — GA4 counts only the days inside the range.
// loyal and in-market are capped at that week's total, same rationale as
// every other place these are computed.
export async function fetchWeeklyUsers(dateFrom, dateTo) {
  const dateRanges = [{ startDate: dateFrom, endDate: dateTo }];
  const week = { name: 'isoYearIsoWeek' };

  const [totalRows, loyalRows, geoRows] = await Promise.all([
    ga4Paged({ dateRanges, dimensions: [week], metrics: [{ name: 'activeUsers' }] }),
    ga4Paged({
      dateRanges, dimensions: [week, { name: 'audienceName' }], metrics: [{ name: 'activeUsers' }],
      dimensionFilter: { filter: { fieldName: 'audienceName', stringFilter: { matchType: 'EXACT', value: '3 or more sessions, last 30 days' } } },
    }),
    ga4Paged({
      dateRanges, dimensions: [week, { name: 'city' }], metrics: [{ name: 'activeUsers' }],
      dimensionFilter: { orGroup: { expressions: DFW_CITIES.map(c => ({
        filter: { fieldName: 'city', stringFilter: { matchType: 'CONTAINS', value: c } },
      })) } },
    }),
  ]);

  const byWeek = new Map();
  const slot = (w) => {
    if (!byWeek.has(w)) byWeek.set(w, { iso_week: w, users: 0, loyal_users: 0, inmarket_users: 0 });
    return byWeek.get(w);
  };
  for (const r of totalRows) slot(r.isoYearIsoWeek).users += Math.round(r.activeUsers || 0);
  for (const r of loyalRows) slot(r.isoYearIsoWeek).loyal_users += Math.round(r.activeUsers || 0);
  for (const r of geoRows) if (isDFW(r.city)) slot(r.isoYearIsoWeek).inmarket_users += Math.round(r.activeUsers || 0);

  return [...byWeek.values()]
    .map(w => ({
      ...w,
      loyal_users: Math.min(w.loyal_users, w.users),
      inmarket_users: Math.min(w.inmarket_users, w.users),
    }))
    .sort((a, b) => a.iso_week.localeCompare(b.iso_week));
}

// ── Lifetime totals ───────────────────────────────────────────────────────────
// Same three per-article queries as syncGA4's Queries 1-3 (main metrics, DFW
// users, loyal-audience users), but over everything since DATA_START instead
// of the trailing 30 days. GA4 dedupes users across a date range, so these are
// distinct readers over the whole window — and because the start is a fixed
// date rather than "N days ago", the window only ever grows, so the counts can
// only go up. DATA_START is also where the subscribe-click and newsletter
// history begin (utils/dataStart.js), so every lifetime input covers the same
// stretch.
export const LIFETIME_FLOOR = DATA_START;

// Returns Map<wp_id, { users, pageviews, sessions, loyal_users, inmarket_users,
// avg_engagement_time, ad_revenue }>. Path-variant handling mirrors Query 1:
// several pagePath spellings can normalize to one article, so values are
// accumulated, not assigned.
export async function syncGA4Lifetime() {
  return fetchGA4ArticleMetrics(LIFETIME_FLOOR, 'today');
}

// The same per-article pass over any window — the Content tab's date range
// runs it for "last 7 days", "this year", etc. (see utils/rangeMetrics.js).
// One pass runs at a time: two people picking different ranges (or a range
// picked during the daily lifetime pass) would otherwise double the memory use.
let articlePassQueue = Promise.resolve();
export function fetchGA4ArticleMetrics(startDate, endDate) {
  const run = articlePassQueue.then(() => runArticlePass(startDate, endDate));
  articlePassQueue = run.catch(() => {}); // a failed pass must not block the next
  return run;
}

async function runArticlePass(startDate, endDate) {
  const db = getDb();
  const content = db.prepare("SELECT wp_id, url FROM content WHERE url IS NOT NULL AND url != ''").all();
  const pathMap = new Map();
  for (const row of content) {
    try {
      const path = new URL(row.url).pathname.replace(/\/$/, '') || '/';
      pathMap.set(path, row.wp_id);
      pathMap.set(path + '/', row.wp_id);
    } catch {
      pathMap.set(row.url, row.wp_id);
    }
  }
  const wpIdFor = (pagePath) => {
    const path = (pagePath || '').replace(/\/$/, '') || '/';
    return pathMap.get(path) || pathMap.get(path + '/');
  };

  const ours = onOurPages(pathMap);
  const dateRanges = [{ startDate, endDate }];
  const result = new Map();
  const entry = (wpId) => {
    if (!result.has(wpId)) {
      result.set(wpId, { users: 0, pageviews: 0, sessions: 0, loyal_users: 0, inmarket_users: 0, avg_engagement_time: 0, ad_revenue: 0 });
    }
    return result.get(wpId);
  };

  const engTotal = new Map(); // wp_id → sum(avgSessionDuration × sessions)
  const mainRows = await ga4Paged({
    dateRanges,
    dimensions: [{ name: 'pagePath' }],
    metrics: [
      { name: 'screenPageViews' },
      { name: 'activeUsers' },
      { name: 'averageSessionDuration' },
      { name: 'sessions' },
      { name: 'publisherAdImpressions' },
    ],
  }, ours);
  for (const row of mainRows) {
    const wpId = wpIdFor(row.pagePath);
    if (!wpId) continue;
    const m = entry(wpId);
    const sessions = Math.round(row.sessions || 0);
    m.pageviews += Math.round(row.screenPageViews || 0);
    m.users += Math.round(row.activeUsers || 0);
    m.sessions += sessions;
    m.ad_revenue += adRevenueFromImpressions(row.publisherAdImpressions);
    engTotal.set(wpId, (engTotal.get(wpId) || 0) + (row.averageSessionDuration || 0) * sessions);
  }
  for (const [wpId, m] of result) {
    m.avg_engagement_time = m.sessions > 0 ? engTotal.get(wpId) / m.sessions : 0;
  }

  const geoRows = await ga4Paged({
    dateRanges,
    dimensions: [{ name: 'pagePath' }, { name: 'city' }],
    metrics: [{ name: 'activeUsers' }],
    dimensionFilter: { orGroup: { expressions: DFW_CITIES.map(c => ({
      filter: { fieldName: 'city', stringFilter: { matchType: 'CONTAINS', value: c } },
    })) } },
  }, ours);
  for (const row of geoRows) {
    if (!isDFW(row.city)) continue;
    const wpId = wpIdFor(row.pagePath);
    if (wpId && result.has(wpId)) result.get(wpId).inmarket_users += Math.round(row.activeUsers || 0);
  }

  const loyalRows = await ga4Paged({
    dateRanges,
    dimensions: [{ name: 'pagePath' }, { name: 'audienceName' }],
    metrics: [{ name: 'activeUsers' }],
    dimensionFilter: {
      filter: {
        fieldName: 'audienceName',
        stringFilter: { matchType: 'EXACT', value: '3 or more sessions, last 30 days' },
      },
    },
  }, ours);
  for (const row of loyalRows) {
    const wpId = wpIdFor(row.pagePath);
    if (wpId && result.has(wpId)) result.get(wpId).loyal_users += Math.round(row.activeUsers || 0);
  }

  // Both are subsets of total users — same reasoning as the cap in syncGA4.
  for (const m of result.values()) {
    m.loyal_users = Math.min(m.loyal_users, m.users);
    m.inmarket_users = Math.min(m.inmarket_users, m.users);
  }
  return result;
}

// One-off historical backfill of per-article subscribe_click events, keyed
// by page + day. Unlike Marfeel's newsletter-signup endpoint (no lookback
// at all, see marfeel.js), GA4's Data API supports arbitrary historical date
// ranges directly — no manual export needed, just ask further back. Daily
// grain, not weekly, since subscribe_clicks is a safe-to-sum event count
// (see the comment above fetchUsersForRange) and GA4 only returns rows that
// actually had events, so this stays sparse rather than one row per
// page-per-day regardless of activity.
export async function fetchHistoricalSubscribeClicks(lookbackDays = 400, endDate = 'today') {
  const rows = [];
  const limit = 100000;
  let offset = 0;

  while (true) {
    const data = await ga4Request(':runReport', {
      dateRanges: [{ startDate: `${lookbackDays}daysAgo`, endDate }],
      dimensions: [{ name: 'pagePath' }, { name: 'date' }],
      metrics: [{ name: 'eventCount' }],
      dimensionFilter: {
        filter: { fieldName: 'eventName', stringFilter: { matchType: 'EXACT', value: 'subscribe_click' } },
      },
      limit,
      offset,
    });
    const batch = parseRows(data);
    rows.push(...batch.map(r => ({
      pagePath: r.pagePath,
      date: formatGA4Date(r.date),
      subscribe_clicks: Math.round(r.eventCount || 0),
    })));
    if (batch.length < limit) break;
    offset += limit;
  }

  return rows;
}

// Site-wide traffic by calendar date, independent of any specific article —
// this is what lets a date-range filter answer "how much traffic did the site
// get in this window" rather than "how did articles published in this window
// perform" (the per-article approach, which returns 0 for e.g. a weekend with
// no new posts even though the site still had real readers that day).
export async function syncGA4DailyTotals(lookbackDays = 400) {
  const results = new Map(); // date → metrics

  // Query 1: users, pageviews, sessions, engagement, revenue by date
  const mainData = await ga4Request(':runReport', {
    dateRanges: [{ startDate: `${lookbackDays}daysAgo`, endDate: 'today' }],
    dimensions: [{ name: 'date' }],
    metrics: [
      { name: 'activeUsers' },
      { name: 'screenPageViews' },
      { name: 'sessions' },
      { name: 'averageSessionDuration' },
      { name: 'publisherAdImpressions' },
    ],
    limit: 1000,
  });

  for (const row of parseRows(mainData)) {
    const date = formatGA4Date(row.date);
    results.set(date, {
      date,
      users: Math.round(row.activeUsers || 0),
      pageviews: Math.round(row.screenPageViews || 0),
      sessions: Math.round(row.sessions || 0),
      avg_engagement_time: row.averageSessionDuration || 0,
      ad_revenue: adRevenueFromImpressions(row.publisherAdImpressions),
      loyal_users: 0,
      subscribe_clicks: 0,
    });
  }

  // Query 2: loyal users by date — same audience definition as the per-article sync
  const loyalData = await ga4Request(':runReport', {
    dateRanges: [{ startDate: `${lookbackDays}daysAgo`, endDate: 'today' }],
    dimensions: [{ name: 'date' }, { name: 'audienceName' }],
    metrics: [{ name: 'activeUsers' }],
    dimensionFilter: {
      filter: {
        fieldName: 'audienceName',
        stringFilter: { matchType: 'EXACT', value: '3 or more sessions, last 30 days' },
      },
    },
    limit: 1000,
  });

  for (const row of parseRows(loyalData)) {
    const date = formatGA4Date(row.date);
    if (results.has(date)) results.get(date).loyal_users = Math.round(row.activeUsers || 0);
  }
  // Cap loyal <= total users per day, same rationale as the per-article sync.
  for (const [, m] of results) m.loyal_users = Math.min(m.loyal_users, m.users);

  // Query 3: subscribe_click events by date
  const subData = await ga4Request(':runReport', {
    dateRanges: [{ startDate: `${lookbackDays}daysAgo`, endDate: 'today' }],
    dimensions: [{ name: 'date' }, { name: 'eventName' }],
    metrics: [{ name: 'eventCount' }],
    dimensionFilter: {
      filter: { fieldName: 'eventName', stringFilter: { matchType: 'EXACT', value: 'subscribe_click' } },
    },
    limit: 1000,
  });

  for (const row of parseRows(subData)) {
    const date = formatGA4Date(row.date);
    if (results.has(date)) results.get(date).subscribe_clicks = Math.round(row.eventCount || 0);
  }

  console.log(`[GA4] Fetched ${results.size} days of site-wide daily totals`);
  return [...results.values()];
}

// Fetch site-wide conversion metrics broken down by GA4 channel group.
// Returns Array<{channel, users, subscribe_clicks, avg_engagement_time, ad_revenue}>
// These are DIRECT measurements — no attribution math.
// Note: GA4's "Organic Search" includes Google Discover; "Direct" includes dark social.
// Marfeel source data is more granular on those distinctions.
export async function syncGA4Sources() {
  const results = new Map(); // channel → metrics

  try {
    // Query 1: users + engagement + revenue by channel
    const channelData = await ga4Request(':runReport', {
      dateRanges: [{ startDate: '30daysAgo', endDate: 'today' }],
      dimensions: [{ name: 'sessionDefaultChannelGrouping' }],
      metrics: [
        { name: 'activeUsers' },
        { name: 'averageSessionDuration' },
        { name: 'publisherAdImpressions' },
        { name: 'sessions' },
      ],
      limit: 50,
    });

    for (const row of parseRows(channelData)) {
      const ch = row.sessionDefaultChannelGrouping || '(not set)';
      results.set(ch, {
        channel: ch,
        users:               Math.round(row.activeUsers || 0),
        sessions:            Math.round(row.sessions || 0),
        avg_engagement_time: row.averageSessionDuration || 0,
        ad_revenue:          adRevenueFromImpressions(row.publisherAdImpressions),
        subscribe_clicks:    0,
      });
    }

    // Query 2: subscribe_click events by channel
    const subData = await ga4Request(':runReport', {
      dateRanges: [{ startDate: '30daysAgo', endDate: 'today' }],
      dimensions: [{ name: 'sessionDefaultChannelGrouping' }, { name: 'eventName' }],
      metrics: [{ name: 'eventCount' }],
      dimensionFilter: {
        filter: { fieldName: 'eventName', stringFilter: { matchType: 'EXACT', value: 'subscribe_click' } },
      },
      limit: 50,
    });

    for (const row of parseRows(subData)) {
      const ch = row.sessionDefaultChannelGrouping || '(not set)';
      if (results.has(ch)) {
        results.get(ch).subscribe_clicks += Math.round(row.eventCount || 0);
      }
    }

    console.log(`[GA4] Source performance: ${results.size} channel groups`);
  } catch (err) {
    console.error('[GA4] Source performance error:', err.message);
  }

  return [...results.values()].sort((a, b) => b.users - a.users);
}

// ── Per-article metrics split by device ──────────────────────────────────────
//
// Mirrors syncGA4()'s per-article queries (same metric definitions, same
// trailing 30 days) with GA4's `deviceCategory` added as a dimension, and
// stores the result in content_device_metrics for the Content tab's device
// filter. Uses the same paginated ga4Paged() and server-side DFW city filter
// as syncGA4() (splitting by device roughly triples the row count).
const DEVICES = ['mobile', 'desktop', 'tablet'];

export async function syncGA4ByDevice() {
  const db = getDb();
  const content = db.prepare("SELECT wp_id, url FROM content WHERE url IS NOT NULL AND url != ''").all();
  if (content.length === 0) return { rows: 0 };

  const pathMap = new Map();
  for (const row of content) {
    try {
      const path = new URL(row.url).pathname.replace(/\/$/, '') || '/';
      pathMap.set(path, row.wp_id);
      pathMap.set(path + '/', row.wp_id);
    } catch { /* unparseable URL — can't match a GA4 pagePath */ }
  }

  const byKey = new Map(); // `${wp_id}|${device}` → metrics
  const slot = (row) => {
    if (!DEVICES.includes(row.deviceCategory)) return null;
    const path = (row.pagePath || '').replace(/\/$/, '') || '/';
    const wpId = pathMap.get(path) || pathMap.get(path + '/');
    if (!wpId) return null;
    const key = `${wpId}|${row.deviceCategory}`;
    if (!byKey.has(key)) {
      byKey.set(key, { wp_id: wpId, device: row.deviceCategory, pageviews: 0, users: 0, loyal_users: 0, inmarket_pageviews: 0, avg_engagement_time: 0, sessions: 0, subscribe_clicks: 0, _engTotal: 0 });
    }
    return byKey.get(key);
  };

  const ours = onOurPages(pathMap);
  const range = [{ startDate: '30daysAgo', endDate: 'today' }];
  const dims = [{ name: 'pagePath' }, { name: 'deviceCategory' }];

  for (const row of await ga4Paged({
    dateRanges: range, dimensions: dims,
    metrics: [{ name: 'screenPageViews' }, { name: 'activeUsers' }, { name: 'averageSessionDuration' }, { name: 'sessions' }],
  }, ours)) {
    // Accumulate, don't assign: GA4 can return one article under several
    // pagePath variants (e.g. with and without a trailing slash) that all
    // normalize to the same key — assigning let a tiny variant overwrite the
    // real one. Users are summed across variants (a small overcount if one
    // person hit two variants); engagement time is averaged weighted by sessions.
    const m = slot(row); if (!m) continue;
    const sessions = Math.round(row.sessions || 0);
    m.pageviews += Math.round(row.screenPageViews || 0);
    m.users += Math.round(row.activeUsers || 0);
    m.sessions += sessions;
    m._engTotal += (row.averageSessionDuration || 0) * sessions;
  }
  for (const m of byKey.values()) {
    m.avg_engagement_time = m.sessions > 0 ? m._engTotal / m.sessions : 0;
    delete m._engTotal;
  }

  // DFW in-market users — same city match as isDFW() (case-insensitive contains).
  for (const row of await ga4Paged({
    dateRanges: range, dimensions: [...dims, { name: 'city' }], metrics: [{ name: 'activeUsers' }],
    dimensionFilter: { orGroup: { expressions: DFW_CITIES.map(c => ({
      filter: { fieldName: 'city', stringFilter: { matchType: 'CONTAINS', value: c } },
    })) } },
  }, ours)) {
    if (!isDFW(row.city)) continue;
    const m = slot(row); if (m) m.inmarket_pageviews += Math.round(row.activeUsers || 0);
  }

  for (const row of await ga4Paged({
    dateRanges: range, dimensions: [...dims, { name: 'audienceName' }], metrics: [{ name: 'activeUsers' }],
    dimensionFilter: { filter: { fieldName: 'audienceName', stringFilter: { matchType: 'EXACT', value: '3 or more sessions, last 30 days' } } },
  }, ours)) {
    const m = slot(row); if (m) m.loyal_users += Math.round(row.activeUsers || 0);
  }

  for (const row of await ga4Paged({
    dateRanges: range, dimensions: [...dims, { name: 'eventName' }], metrics: [{ name: 'eventCount' }],
    dimensionFilter: { filter: { fieldName: 'eventName', stringFilter: { matchType: 'EXACT', value: 'subscribe_click' } } },
  }, ours)) {
    const m = slot(row); if (m) m.subscribe_clicks += Math.round(row.eventCount || 0);
  }

  // Same subset caps as syncGA4() — audience/geo dimensions are property-level
  // and can exceed a URL's own users.
  for (const m of byKey.values()) {
    m.loyal_users = Math.min(m.loyal_users, m.users);
    m.inmarket_pageviews = Math.min(m.inmarket_pageviews, m.users);
  }

  // Every query succeeded (any failure throws before this point), so replace
  // the table wholesale — a partial write would mix old and new data.
  const snapshotAt = new Date().toISOString();
  const insert = db.prepare(`
    INSERT INTO content_device_metrics
      (wp_id, device, pageviews, users, loyal_users, inmarket_pageviews, avg_engagement_time, sessions, subscribe_clicks, snapshot_at)
    VALUES (@wp_id, @device, @pageviews, @users, @loyal_users, @inmarket_pageviews, @avg_engagement_time, @sessions, @subscribe_clicks, @snapshot_at)
  `);
  db.transaction(() => {
    db.prepare('DELETE FROM content_device_metrics').run();
    for (const m of byKey.values()) insert.run({ ...m, snapshot_at: snapshotAt });
  })();

  const perDevice = Object.fromEntries(DEVICES.map(d => [d, [...byKey.values()].filter(m => m.device === d).length]));
  console.log(`[GA4] Device split: ${byKey.size} article-device rows`, perDevice);
  return { rows: byKey.size, perDevice };
}
