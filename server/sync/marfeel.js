import { getSyncState, setSyncState } from '../db.js';
import { NEWSLETTER_GOAL_COLUMNS, isProductionUrl } from './newsletterDaily.js';

const API_BASE = process.env.MARFEEL_API_BASE || 'https://api.newsroom.bi/api';
const AUTH_ENDPOINT = process.env.MARFEEL_AUTH_ENDPOINT || 'https://api.newsroom.bi/api/user/signin';
const EMAIL = process.env.MARFEEL_EMAIL || '';
const PASSWORD = process.env.MARFEEL_PASSWORD || '';

const RATE_LIMIT_DELAY = 65 * 1000;

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function getToken() {
  const storedToken = getSyncState('marfeel_token');
  const tokenExpiry = getSyncState('marfeel_token_expires');

  if (storedToken && tokenExpiry) {
    const expiryMs = parseInt(tokenExpiry, 10);
    if (Date.now() < expiryMs - 86400000) return storedToken;
  }

  if (!EMAIL || !PASSWORD) throw new Error('Marfeel credentials not configured');

  console.log('[Marfeel] Authenticating...');
  const res = await fetch(AUTH_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
  });
  if (!res.ok) throw new Error(`Marfeel auth failed: ${res.status}`);

  const body = await res.json();
  const token = body.token || body.accessToken || body.access_token;
  if (!token) throw new Error('Marfeel auth: no token in response');

  const expiry = Date.now() + 14 * 24 * 60 * 60 * 1000;
  setSyncState('marfeel_token', token);
  setSyncState('marfeel_token_expires', String(expiry));
  console.log('[Marfeel] Authenticated successfully');
  return token;
}

async function marfeelQuery(token, body) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30000); // 30s timeout

  let res;
  try {
    res = await fetch(`${API_BASE}/dashboard/query`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${token}`,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (err) {
    const cause = err.cause ? ` (cause: ${err.cause?.code || err.cause?.message || err.cause})` : '';
    throw new Error(`Marfeel fetch failed: ${err.message}${cause}`);
  } finally {
    clearTimeout(timeout);
  }

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Marfeel query failed: ${res.status} — ${text.slice(0, 200)}`);
  }

  const text = await res.text();

  // Empty body = metric name not recognised by this account's API.
  // Return null so callers can distinguish "unknown metric" from actual errors.
  if (!text || !text.trim()) return null;

  try {
    return JSON.parse(text);
  } catch (err) {
    console.error('[Marfeel] JSON parse error. First 300 chars:', text.slice(0, 300));
    throw new Error('Marfeel response is not valid JSON');
  }
}

// Marfeel returns one of several response shapes depending on the query and API version.
// When groupBy includes 'url', the response is an array of metric objects:
//   [{metric: "uniqueUsers", total: N, actualData: {values: [{key: urlOrHash, value: N, ...}]}}]
// When no groupBy, it may return aggregate-only objects.
// This function normalises whatever comes back into a Map<url, {metricName: value}>
function parseGroupedResponse(response, label) {
  const urlMap = new Map();

  if (!response) return urlMap;

  const arr = Array.isArray(response) ? response : [response];

  // Debug: print key shape of first element
  if (arr.length > 0) {
    const first = arr[0];
    const valueItems = first?.actualData?.values || first?.data?.values || [];
    if (valueItems.length > 0) {
      console.log(`[Marfeel] ${label} — first value item:`, JSON.stringify(valueItems[0]));
    } else {
      console.log(`[Marfeel] ${label} — no values found in response shape:`, Object.keys(first || {}));
    }
  }

  for (const metricObj of arr) {
    const metricName = metricObj.metric || metricObj.name;
    const values = metricObj.actualData?.values
      || metricObj.data?.values
      || metricObj.values
      || [];

    for (const item of values) {
      // The URL is nested inside item.items[]:
      // {"key":"hash","total":22525,"items":[{"id":"https://...","value":"https://...","type":"url"}]}
      let resolvedUrl = null;
      if (Array.isArray(item.items) && item.items.length > 0) {
        const urlItem = item.items.find(i => i.type === 'url') || item.items[0];
        const candidate = urlItem?.value || urlItem?.id;
        if (candidate && (candidate.startsWith('http') || candidate.startsWith('/'))) {
          resolvedUrl = candidate;
        }
      }

      // Fallback: key itself if it looks like a URL
      if (!resolvedUrl) {
        const rawKey = item.key ?? item.url ?? item.article;
        if (rawKey && typeof rawKey === 'string' &&
            (rawKey.startsWith('http') || rawKey.startsWith('/'))) {
          resolvedUrl = rawKey;
        }
      }

      if (!resolvedUrl) continue; // hash key with no URL — skip

      // Normalize: strip query string & fragment, ensure consistent trailing slash
      try {
        const u = new URL(resolvedUrl);
        resolvedUrl = u.origin + u.pathname; // drops ?query and #fragment
      } catch { /* not a full URL — keep as-is */ }

      if (!urlMap.has(resolvedUrl)) urlMap.set(resolvedUrl, {});
      const row = urlMap.get(resolvedUrl);

      // Metric value: item.total is the per-URL aggregate
      let value = 0;
      if (typeof item.total === 'number') {
        value = item.total;
      } else if (typeof item.value === 'number') {
        value = item.value;
      } else if (Array.isArray(item.values)) {
        value = item.values.reduce((sum, v) =>
          sum + (typeof v === 'number' ? v : (v?.value ?? v?.total ?? 0)), 0);
      }

      row[metricName] = (row[metricName] || 0) + value;
    }
  }

  return urlMap;
}

// Newsletter signup data lives on a different endpoint from the main dashboard queries.
// Marfeel uses /api/traffic/realtime with a "goal::" metric (note the "::" prefix).
// The per-article signup count is in item.users, not inside item.metrics.
// D Magazine has three newsletter signup goals — the original form, an inline
// variant, and a modal — so this is called once per goal and the counts are
// summed per URL.
async function fetchNewsletterSignupsForGoal(token, goalMetric, days = 30) {
  const results = new Map(); // normalised url → signup count
  const limit = 500;
  let from = 0;

  while (true) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 30000);

    let res;
    try {
      res = await fetch(`${API_BASE}/traffic/realtime`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${token}`,
        },
        signal: controller.signal,
        body: JSON.stringify({
          filters: [],
          limit,
          from,
          article: null,
          dates: { last: { number: days, dimension: 'day' } },
          plotBy: 'medium',
          metrics: [goalMetric],
          model: 'posts',
          tagValue: null,
          version: 2,
        }),
      });
    } catch (err) {
      const cause = err.cause ? ` (cause: ${err.cause?.code || err.cause?.message || err.cause})` : '';
      throw new Error(`Marfeel realtime fetch failed: ${err.message}${cause}`);
    } finally {
      clearTimeout(timeout);
    }

    if (!res.ok) {
      const text = await res.text();
      throw new Error(`Marfeel realtime failed: ${res.status} — ${text.slice(0, 200)}`);
    }

    const text = await res.text();
    if (!text || !text.trim()) break;

    const data = JSON.parse(text);
    const items = data.main || data.articles || data.data || [];
    if (items.length === 0) break;

    for (const item of items) {
      const raw = item.url;
      const count = item.users || 0;
      if (!raw || count === 0) continue;

      let url = raw;
      try { const u = new URL(raw); url = u.origin + u.pathname; } catch { /* keep raw */ }

      results.set(url, (results.get(url) || 0) + count);
    }

    if (items.length < limit) break; // last page
    from += limit;
  }

  return results;
}

// Per-page, per-DAY newsletter signups for an arbitrary date range, from the
// dashboard report endpoint (the one marfeelQuery uses). Unlike the realtime
// endpoint above, this one DOES take an absolute date range — checked against
// the realtime number: per-article totals over the last 30 complete days
// matched the app's live rolling counts exactly. That is what makes a gap in
// the saved history recoverable without a manual CSV export.
//
// Returns [{ url, date, newsletter_signup, newsletter_signup_inline,
// newsletter_signup_modal }] — only non-zero days, production hosts only,
// url normalized the same way as the rest of this file. Each metric comes
// back as its own series keyed by a per-url hash; the page of urls is the
// same across the three metrics, so they are joined on url.
export async function fetchNewsletterSignupsRange(startDate, endDate) {
  const token = await getToken();
  const metrics = NEWSLETTER_GOALS.map(g => g.replace('goal::', 'conversions::'));
  const limit = 2000;
  const byUrlDay = new Map(); // `${url}|${date}` → row
  let from = 0;

  while (true) {
    const res = await fetch(`${API_BASE}/dashboard/query`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
      body: JSON.stringify({
        attribution: 'model_score_last_hit',
        dates: { groupedBy: 'daily', range: { start: startDate, end: endDate } },
        filters: [],
        groupBy: ['url'],
        metrics,
        order: { metric: metrics[0], sort: 'DESC' },
        granularity: 'none',
        discardOld: 'false',
        from,
        limit,
      }),
    });
    if (res.status === 204) break; // past the last page
    if (!res.ok) throw new Error(`Marfeel range query failed: ${res.status} — ${(await res.text()).slice(0, 200)}`);

    const series = await res.json();
    let pageUrls = 0;
    for (const m of series) {
      const column = m.metric.replace('conversions::', '');
      const keyToUrl = new Map();
      for (const v of m.actualData?.values || []) keyToUrl.set(v.key, v.items?.[0]?.value);
      pageUrls = Math.max(pageUrls, keyToUrl.size);
      for (const row of m.actualData?.data || []) {
        const date = String(row.label).slice(0, 10);
        for (const [key, url] of keyToUrl) {
          const n = row[key] || 0;
          if (!n || !url || !isProductionUrl(url)) continue;
          let norm = url;
          try { const u = new URL(url); norm = u.origin + u.pathname; } catch { /* keep raw */ }
          const k = `${norm}|${date}`;
          if (!byUrlDay.has(k)) {
            byUrlDay.set(k, { url: norm, date, newsletter_signup: 0, newsletter_signup_inline: 0, newsletter_signup_modal: 0 });
          }
          byUrlDay.get(k)[column] += n;
        }
      }
    }
    if (pageUrls < limit) break;
    from += limit;
  }

  return [...byUrlDay.values()];
}

// newsletter_signup_modal is the newest. Checked against the live API when it
// was added: 27 signups on 12 pages over 30 days, almost all on pages the other
// two goals had recorded nothing for, so it adds to them rather than
// double-counting the same signup. Marfeel can't look back past its rolling
// window, so there's no history before it was added (see the historical CSV
// import, which has columns only for the first two).
const NEWSLETTER_GOALS = ['goal::newsletter_signup', 'goal::newsletter_signup_inline', 'goal::newsletter_signup_modal'];

// Yesterday's COMPLETE newsletter signups, per page and site-wide, from one
// "last 1 day" call per goal. Marfeel's "last N days" means the last N
// complete calendar days ending yesterday — never today (see
// sync/newsletterDaily.js for how that was verified) — so this is a finished
// day, not "today so far". Marfeel's realtime endpoint has no absolute date
// range (an `offset` is silently ignored), so history can't be fetched after
// the fact; this is what saves each day as it completes, before it ages out of
// the rolling 30-day window the per-article numbers use.
//
// Returns { total, byUrl: Map<normalizedUrl, { newsletter_signup, ...inline, ...modal }> }.
// `total` leaves out non-production hosts (a local dev site reports test
// signups). Throws if any goal fails, so a partial day is never recorded as a
// whole one.
async function fetchNewsletterYesterday(token) {
  const byUrl = new Map();
  let total = 0;
  for (let i = 0; i < NEWSLETTER_GOALS.length; i++) {
    const goal = NEWSLETTER_GOALS[i];
    const column = NEWSLETTER_GOAL_COLUMNS[goal];
    const perGoal = await fetchNewsletterSignupsForGoal(token, goal, 1);
    for (const [url, count] of perGoal) {
      if (!byUrl.has(url)) byUrl.set(url, {});
      byUrl.get(url)[column] = (byUrl.get(url)[column] || 0) + count;
      if (isProductionUrl(url)) total += count;
    }
    if (i < NEWSLETTER_GOALS.length - 1) await sleep(RATE_LIMIT_DELAY);
  }
  return { total, byUrl };
}

async function fetchNewsletterSignups(token) {
  const combined = new Map(); // normalised url → total signup count across all goals

  for (const goal of NEWSLETTER_GOALS) {
    const perGoal = await fetchNewsletterSignupsForGoal(token, goal);
    for (const [url, count] of perGoal) {
      combined.set(url, (combined.get(url) || 0) + count);
    }
    await sleep(RATE_LIMIT_DELAY);
  }

  return combined;
}

// Normalises whatever date-ish value Marfeel hands back (epoch seconds/ms,
// ISO string, YYYYMMDD) to 'YYYY-MM-DD'.
function normalizeDay(raw) {
  if (raw == null) return null;
  if (typeof raw === 'number') {
    const d = new Date(raw > 1e12 ? raw : raw * 1000);
    return isNaN(d) ? null : d.toISOString().slice(0, 10);
  }
  const s = String(raw);
  if (/^\d{8}$/.test(s)) return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
  const d = new Date(s);
  return isNaN(d) ? null : d.toISOString().slice(0, 10);
}

// Fetch per-article acquisition sources via source+url combined groupBy.
// Returns Map<normalised_url, Array<{source, pageviews}>>. This query has
// no per-day values per article (confirmed from production logs: items are
// only {key, total, items}) — see fetchSourceDailySeries for daily data.
async function fetchSourceData(token, dateRange) {
  const result = new Map(); // url → [{source, pageviews}]
  const limit = 2000;
  let loggedShape = false;
  let from = 0;

  while (true) {
    let resp;
    try {
      resp = await marfeelQuery(token, {
        dates: dateRange,
        granularity: 'daily',
        filters: [],
        groupBy: ['source', 'url'],
        metrics: ['pageViewsTotal'],
        order: { metric: 'pageViewsTotal', sort: 'DESC' },
        limit,
        from,
      });
    } catch (err) {
      console.warn('[Marfeel] Source data fetch failed:', err.message);
      break;
    }
    if (!resp) break;

    const items = resp[0]?.actualData?.values || resp[0]?.data?.values || [];
    if (items.length === 0) break;

    if (!loggedShape) {
      loggedShape = true;
      const sample = items[0] || {};
      console.log('[Marfeel] Source query shape — actualData keys:', Object.keys(resp[0]?.actualData || {}),
        '| item keys:', Object.keys(sample),
        '| item.values sample:', JSON.stringify(Array.isArray(sample.values) ? sample.values.slice(0, 3) : sample.values));
    }

    for (const item of items) {
      const sourceItem = item.items?.find(i => i.type === 'source');
      const urlItem    = item.items?.find(i => i.type === 'url');
      const source = sourceItem?.value;
      const rawUrl = urlItem?.value || urlItem?.id;
      if (!source || !rawUrl) continue;

      let url = rawUrl;
      try { const u = new URL(rawUrl); url = u.origin + u.pathname; } catch { /* keep raw */ }

      if (!result.has(url)) result.set(url, []);
      result.get(url).push({ source, pageviews: item.total || 0 });
    }

    if (items.length < limit) break;
    from += limit;
    await sleep(3000);
  }

  return result;
}

// Site-wide daily pageviews by source (no url grouping, so it's one small
// response covering ALL traffic, not just the top articles). Confirmed shape
// (from production logs): actualData.values is one entry per source —
// {key: <hash>, total, items: [{type: 'source', value: 'Google'}]} — and
// actualData.data is a list with one object per day, mapping each source's
// hash key to that day's pageviews: [{<hash>: 12208, <hash>: 8322, ...}, ...].
// Days carry no date in the visible keys, so any non-source entry that parses
// as a plausible date is used (in case there is one), else the list is taken
// as the trailing N days ending today (warned about, since an off-by-one would
// shift every day). Returns [{date, source, pageviews}] or null.
function plausibleDay(x) {
  if (x == null || typeof x === 'boolean') return null;
  if (typeof x === 'number' && x < 1e9) return null; // small numbers are counts, not epochs
  const d = normalizeDay(x);
  const y = d ? Number(d.slice(0, 4)) : 0;
  return y >= 2020 && y <= 2100 ? d : null;
}

export function extractSourceDaily(actualData) {
  const values = actualData?.values;
  const data = actualData?.data;
  if (!Array.isArray(values) || !Array.isArray(data) || data.length === 0) return null;

  const keyToSource = new Map();
  for (const v of values) {
    const src = Array.isArray(v?.items) ? v.items.find(i => i.type === 'source')?.value : null;
    if (v?.key && src) keyToSource.set(v.key, String(src));
  }
  if (keyToSource.size === 0) return null;

  const byDaySource = new Map(); // `${date}|${source}` → pageviews
  let positional = false;
  data.forEach((day, i) => {
    if (!day || typeof day !== 'object') return;
    let date = null;
    for (const [k, v] of Object.entries(day)) {
      if (keyToSource.has(k)) continue;
      date = plausibleDay(v) || plausibleDay(k);
      if (date) break;
    }
    if (!date) {
      positional = true;
      const d = new Date();
      d.setUTCDate(d.getUTCDate() - (data.length - 1 - i));
      date = d.toISOString().slice(0, 10);
    }
    for (const [k, v] of Object.entries(day)) {
      const src = keyToSource.get(k);
      if (!src || typeof v !== 'number') continue;
      const key = `${date}|${src}`;
      byDaySource.set(key, (byDaySource.get(key) || 0) + v);
    }
  });

  if (positional) {
    console.warn(`[Marfeel] Daily source series carries no dates — assuming its ${data.length} entries are the trailing days ending today (UTC).`);
  }
  const out = [...byDaySource].map(([k, pageviews]) => {
    const [date, source] = k.split('|');
    return { date, source, pageviews };
  });

  // Sanity check: each source's days should add up to its reported total.
  const top = values.find(v => keyToSource.has(v.key) && v.total > 0);
  if (top) {
    const sum = out.filter(r => r.source === keyToSource.get(top.key)).reduce((n, r) => n + r.pageviews, 0);
    console.log(`[Marfeel] Daily source series check: ${keyToSource.get(top.key)} days sum to ${sum} vs reported total ${top.total}`);
  }
  return out.length ? out : null;
}

async function fetchSourceDailySeries(token, dateRange) {
  const resp = await marfeelQuery(token, {
    dates: dateRange,
    granularity: 'daily',
    filters: [],
    groupBy: ['source'],
    metrics: ['pageViewsTotal'],
    order: { metric: 'pageViewsTotal', sort: 'DESC' },
    limit: 2000,
    from: 0,
  });
  const actualData = resp?.[0]?.actualData;
  console.log('[Marfeel] Source-by-day query shape — actualData keys:', Object.keys(actualData || {}),
    '| values[0]:', JSON.stringify(actualData?.values?.[0])?.slice(0, 300),
    '| data sample:', JSON.stringify(actualData?.data)?.slice(0, 900));
  return extractSourceDaily(actualData);
}

export async function syncMarfeel() {
  if (!PASSWORD) {
    console.log('[Marfeel] No password configured — skipping');
    return new Map();
  }

  let token;
  try {
    token = await getToken();
  } catch (err) {
    console.error('[Marfeel] Auth error:', err.message);
    return new Map();
  }

  const allMetrics = new Map(); // url → metrics
  const dateRange = { last: { number: 30, dimension: 'day' } };

  try {
    // Query 1: Per-URL traffic — use 'daily' (Marfeel doesn't support 'total' granularity)
    console.log('[Marfeel] Fetching traffic metrics...');
    const trafficResp = await marfeelQuery(token, {
      dates: dateRange,
      granularity: 'daily',
      filters: [],
      groupBy: ['url'],
      metrics: ['uniqueUsers', 'pageViewsTotal'],
      order: { metric: 'pageViewsTotal', sort: 'DESC' },
      limit: 500,
      from: 0,
    });

    const trafficMap = parseGroupedResponse(trafficResp, 'traffic');

    for (const [url, row] of trafficMap) {
      allMetrics.set(url, {
        mf_unique_users: row.uniqueUsers || 0,
        mf_pageviews: row.pageViewsTotal || row.pageViews || 0,
        mf_loyal_users: 0,
        mf_scroll_depth: 0,
        mf_recirculation_rate: 0,
        mf_newsletter_signups: 0,
      });
    }

    console.log(`[Marfeel] Traffic URLs parsed: ${allMetrics.size}`);
    if (allMetrics.size > 0) {
      const sampleKeys = [...allMetrics.keys()].slice(0, 3);
      console.log('[Marfeel] Sample URL keys:', sampleKeys);
    }

    if (allMetrics.size === 0) {
      // groupBy: ['url'] returned hashes. Try alternate dimension names some accounts use.
      const altDimensions = ['articleUrl', 'pageUrl', 'article', 'page'];
      let found = false;

      for (const dim of altDimensions) {
        console.log(`[Marfeel] Trying groupBy: ['${dim}']...`);
        try {
          const altResp = await marfeelQuery(token, {
            dates: dateRange,
            granularity: 'daily',
            filters: [],
            groupBy: [dim],
            metrics: ['uniqueUsers', 'pageViewsTotal'],
            order: { metric: 'pageViewsTotal', sort: 'DESC' },
            limit: 5,
            from: 0,
          });
          const altMap = parseGroupedResponse(altResp, `alt:${dim}`);
          if (altMap.size > 0) {
            console.log(`[Marfeel] ✓ groupBy: ['${dim}'] works — found ${altMap.size} URLs`);
            for (const [url, row] of altMap) {
              allMetrics.set(url, {
                mf_unique_users: row.uniqueUsers || 0,
                mf_pageviews: row.pageViewsTotal || row.pageViews || 0,
                mf_loyal_users: 0,
                mf_scroll_depth: 0,
                mf_recirculation_rate: 0,
              });
            }
            found = true;
            break;
          }
        } catch (err) {
          console.log(`[Marfeel] groupBy: ['${dim}'] failed:`, err.message);
        }
        await sleep(RATE_LIMIT_DELAY);
      }

      if (!found) {
        console.log('[Marfeel] All groupBy variants returned hashes. Contact Marfeel support to get the correct dimension name for per-URL data. Marfeel metrics will be 0 for now.');
        return allMetrics;
      }
    }

    // Query 2: Loyal + Lover users
    console.log('[Marfeel] Fetching loyal user metrics...');
    await sleep(RATE_LIMIT_DELAY);

    const loyalResp = await marfeelQuery(token, {
      dates: dateRange,
      granularity: 'daily',
      filters: [{ filter: 'visitorFrequency', op: 'eq', value: [4, 5] }],
      groupBy: ['url'],
      metrics: ['uniqueUsers'],
      order: { metric: 'uniqueUsers', sort: 'DESC' },
      limit: 500,
      from: 0,
    });

    const loyalMap = parseGroupedResponse(loyalResp, 'loyal');
    for (const [url, row] of loyalMap) {
      if (allMetrics.has(url)) {
        allMetrics.get(url).mf_loyal_users = row.uniqueUsers || 0;
      }
    }

    // Query 3: Scroll depth
    console.log('[Marfeel] Fetching scroll depth metrics...');
    await sleep(RATE_LIMIT_DELAY);

    try {
      const scrollResp = await marfeelQuery(token, {
        dates: dateRange,
        granularity: 'daily',
        filters: [],
        groupBy: ['url'],
        metrics: ['scrollDepth'],
        order: { metric: 'scrollDepth', sort: 'DESC' },
        limit: 500,
        from: 0,
      });

      if (scrollResp === null) {
        console.log('[Marfeel] scrollDepth not available in this account');
      } else {
        const scrollMap = parseGroupedResponse(scrollResp, 'scrollDepth');
        for (const [url, row] of scrollMap) {
          if (allMetrics.has(url)) {
            allMetrics.get(url).mf_scroll_depth = row.scrollDepth || 0;
          }
        }
      }
    } catch (err) {
      console.warn('[Marfeel] scrollDepth query failed:', err.message);
    }

    // Query 4: Newsletter signups via /api/traffic/realtime
    // Combines every goal in NEWSLETTER_GOALS (original, inline, modal);
    // count lives in item.users of the response.
    console.log(`[Marfeel] Fetching newsletter signup conversions (${NEWSLETTER_GOALS.length} goals)...`);
    await sleep(RATE_LIMIT_DELAY);

    try {
      const newsletterSignups = await fetchNewsletterSignups(token);
      let mapped = 0;
      for (const [url, count] of newsletterSignups) {
        if (allMetrics.has(url)) {
          allMetrics.get(url).mf_newsletter_signups = count;
          mapped++;
        }
      }
      console.log(`[Marfeel] Newsletter signups mapped for ${mapped} URLs (${newsletterSignups.size} from API)`);
    } catch (err) {
      console.warn('[Marfeel] Newsletter signup fetch failed:', err.message);
    }

  } catch (err) {
    console.error('[Marfeel] Sync error:', err.message);
  }

  // Fetch source data separately so a failure here never kills the main metrics.
  let sourcesByUrl = new Map();
  try {
    console.log('[Marfeel] Fetching acquisition sources per article...');
    sourcesByUrl = await fetchSourceData(token, dateRange);
    console.log(`[Marfeel] Source data: ${sourcesByUrl.size} URLs with acquisition breakdown`);
  } catch (err) {
    console.warn('[Marfeel] Source fetch failed:', err.message);
  }

  // Site-wide daily pageviews by source — what makes the Sources date range
  // real. Separate query (and its own rate-limit pause) so a failure never
  // affects the per-article data above.
  let sourceDaily = null;
  try {
    await sleep(RATE_LIMIT_DELAY);
    console.log('[Marfeel] Fetching daily pageviews by source...');
    sourceDaily = await fetchSourceDailySeries(token, dateRange);
    console.log(`[Marfeel] Daily source series: ${sourceDaily ? sourceDaily.length + ' day/source points' : 'could not be read from the response'}`);
  } catch (err) {
    console.warn('[Marfeel] Daily source fetch failed:', err.message);
  }

  // Yesterday's finished newsletter signups, site-wide and per page — saved
  // daily so they outlive Marfeel's rolling 30-day window; see
  // fetchNewsletterYesterday and sync/newsletterDaily.js.
  let newsletterYesterday = null;
  try {
    await sleep(RATE_LIMIT_DELAY);
    console.log('[Marfeel] Fetching yesterday\'s newsletter signups (per page + site-wide)...');
    newsletterYesterday = await fetchNewsletterYesterday(token);
    console.log(`[Marfeel] Yesterday's newsletter signups: ${newsletterYesterday.total} site-wide across ${newsletterYesterday.byUrl.size} pages`);
  } catch (err) {
    console.warn('[Marfeel] Yesterday newsletter signup fetch failed:', err.message);
  }

  console.log(`[Marfeel] Sync complete: ${allMetrics.size} URLs`);
  return { metrics: allMetrics, sourcesByUrl, sourceDaily, newsletterYesterday };
}

// Unique site visitors who arrived from HubSpot email (Marfeel source
// "Hs_email") over the last 7 complete days — run on a Monday, that's the
// Monday-to-Sunday week just ended. Feeds the Newsletters tab's "Website
// traffic from email" chart, which the hand-built reports filled from weekly
// Marfeel exports. The source's `total` over the range is taken as its unique
// count; returns null if the source isn't in the response.
export async function fetchEmailTrafficLastWeek() {
  if (!PASSWORD) return null;
  const token = await getToken();
  const resp = await marfeelQuery(token, {
    dates: { last: { number: 7, dimension: 'day' } },
    granularity: 'daily',
    filters: [],
    groupBy: ['source'],
    metrics: ['uniqueUsers'],
    order: { metric: 'uniqueUsers', sort: 'DESC' },
    limit: 500,
    from: 0,
  });
  const values = resp?.[0]?.actualData?.values || [];
  const hit = values.find(v => (v?.items || []).some(i => i.type === 'source' && /^hs[_ -]?email$/i.test(String(i.value))));
  return hit && typeof hit.total === 'number' ? hit.total : null;
}
