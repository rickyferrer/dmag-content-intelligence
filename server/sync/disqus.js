// Disqus comments (the comment section under every article).
//
// What comes from where (API docs: https://disqus.com/api/docs/):
//   - posts/list     every approved comment with its post time, so comment
//                    history is real and can be backfilled
//   - threads/list   one thread per article page: comment count and the
//                    thread's likes/dislikes. Those two carry no timestamps,
//                    so their history is only what we snapshot from now on
// The emoji reaction bar (Upvote, Funny, ...) is NOT in either: thread likes are
// a different counter. It isn't synced here.
//
// How a thread maps to an article: the site's embed sets the thread identifier
// to the page URL without its query string. Older threads (WordPress plugin
// era) identify as "<wp_id> <guid>" and often carry the URL as well.
//
// Disqus allows a basic API application 1,000 requests an hour. Each run is
// capped (DISQUS_MAX_REQUESTS), writes every page as it arrives, and saves its
// place, so a long backfill spreads over several runs and survives a restart.

import crypto from 'crypto';
import { getDb, getSyncState, setSyncState } from '../db.js';

const API_BASE = 'https://disqus.com/api/3.0';
const PAGE_SIZE = 100;
const IDENT_BATCH = 25;          // article URLs per threads/list call (keeps the query string short)
const RECENT_DAYS = 35;          // re-read this far back each run, for new votes and removed comments
const FRESH_CONTENT_DAYS = 60;   // thread counts for articles this new are refreshed every run
const OLDER_BATCHES_PER_RUN = 100;
const REQUEST_DELAY_MS = 300;
const RATE_HEADROOM = 100;       // stop while the hour's quota still has this much left
const DEFAULT_HISTORY_START = '2024-01-01';

export const disqusForum = () => process.env.DISQUS_FORUM || 'dmagonline';
export const disqusHistoryStart = () => process.env.DISQUS_HISTORY_START || DEFAULT_HISTORY_START;
export function disqusConfigured() {
  return !!(process.env.DISQUS_API_SECRET || process.env.DISQUS_API_KEY);
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const dayMs = 24 * 60 * 60 * 1000;

// Disqus timestamps are UTC with no zone suffix ("2026-11-26T18:50:13").
export const parseDisqusTime = (s) => new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : s + 'Z');
// Calendar day in Central time, the timezone the rest of the dashboard reads.
export const centralDay = (date) => date.toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });

class QuotaReached extends Error {}

export function createClient({ maxRequests, fetchImpl = fetch, delayMs = REQUEST_DELAY_MS } = {}) {
  const client = { requests: 0, maxRequests, remaining: null };

  // params: array of [name, value] pairs, so a name can repeat.
  client.get = async (endpoint, params) => {
    if (client.requests >= client.maxRequests) throw new QuotaReached('request cap for this run reached');
    if (client.remaining != null && client.remaining <= RATE_HEADROOM) throw new QuotaReached('hourly Disqus quota nearly used up');
    if (client.requests > 0 && delayMs) await sleep(delayMs);
    client.requests++;

    const qs = new URLSearchParams(params);
    if (process.env.DISQUS_API_SECRET) qs.set('api_secret', process.env.DISQUS_API_SECRET);
    else qs.set('api_key', process.env.DISQUS_API_KEY);

    let res;
    try {
      res = await fetchImpl(`${API_BASE}/${endpoint}.json?${qs}`, { signal: AbortSignal.timeout(30_000) });
    } catch (err) {
      // Never surface the request URL: it carries the key.
      throw new Error(`Disqus ${endpoint}: request failed (${err.name})`);
    }
    const left = res.headers?.get?.('x-ratelimit-remaining');
    if (left != null) client.remaining = Number(left);
    const body = await res.json().catch(() => null);
    // 13 / 14 are Disqus's rate-limit codes.
    if (res.status === 429 || body?.code === 13 || body?.code === 14) throw new QuotaReached('Disqus rate limit reached');
    if (!res.ok || !body || body.code !== 0) {
      const detail = typeof body?.response === 'string' ? body.response : `HTTP ${res.status}`;
      const err = new Error(`Disqus ${endpoint}: ${detail}`);
      err.code = body?.code;
      throw err;
    }
    return body;
  };
  return client;
}

// Host (minus www.) + path (minus trailing slash). Null for the bare homepage
// and for "?p=123" guids, which have no path to match on.
export function urlKey(raw) {
  try {
    const u = new URL(raw);
    const path = u.pathname.replace(/\/+$/, '').toLowerCase();
    return path ? u.hostname.replace(/^www\./, '').toLowerCase() + path : null;
  } catch { return null; }
}

export function buildMatcher(db) {
  const byUrl = new Map();
  const ids = new Set();
  for (const row of db.prepare('SELECT wp_id, url FROM content').iterate()) {
    ids.add(row.wp_id);
    const key = row.url && urlKey(row.url);
    if (key) byUrl.set(key, row.wp_id);
  }
  return (thread) => {
    const identifiers = thread.identifiers || [];
    for (const raw of [...identifiers, thread.link].filter(Boolean)) {
      const url = raw.match(/https?:\/\/\S+$/)?.[0];
      const hit = url && byUrl.get(urlKey(url));
      if (hit) return hit;
    }
    // Legacy "<wp_id> https://www.dmagazine.com/?p=<n>" identifiers.
    for (const raw of identifiers) {
      const m = raw.match(/^(\d+) https?:\/\/([^/]+\.)?dmagazine\.com\//);
      if (m && ids.has(Number(m[1]))) return Number(m[1]);
    }
    return null;
  };
}

export function createStore(db) {
  const match = buildMatcher(db);
  const upsertThread = db.prepare(`
    INSERT INTO disqus_threads (thread_id, wp_id, link, identifiers, created_at, comment_count, likes, dislikes, checked_at)
    VALUES (@thread_id, @wp_id, @link, @identifiers, @created_at, @comment_count, @likes, @dislikes, @checked_at)
    ON CONFLICT(thread_id) DO UPDATE SET
      wp_id = COALESCE(excluded.wp_id, disqus_threads.wp_id),
      link = excluded.link, identifiers = excluded.identifiers,
      comment_count = excluded.comment_count, likes = excluded.likes,
      dislikes = excluded.dislikes, checked_at = excluded.checked_at
  `);
  // Likes/dislikes have no timestamps, so a row is kept for each day they change.
  const lastDaily = db.prepare('SELECT comment_count, likes, dislikes FROM disqus_thread_daily WHERE thread_id = ? ORDER BY date DESC LIMIT 1');
  const upsertDaily = db.prepare(`
    INSERT INTO disqus_thread_daily (thread_id, date, comment_count, likes, dislikes) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(thread_id, date) DO UPDATE SET comment_count = excluded.comment_count, likes = excluded.likes, dislikes = excluded.dislikes
  `);
  const upsertComment = db.prepare(`
    INSERT INTO disqus_comments (comment_id, thread_id, parent_id, author_key, is_anonymous, created_at, date, likes, dislikes, seen_at)
    VALUES (@comment_id, @thread_id, @parent_id, @author_key, @is_anonymous, @created_at, @date, @likes, @dislikes, @seen_at)
    ON CONFLICT(comment_id) DO UPDATE SET likes = excluded.likes, dislikes = excluded.dislikes, seen_at = excluded.seen_at
  `);

  function saveThread(t, now) {
    const row = {
      thread_id: String(t.id),
      wp_id: match(t),
      link: t.link || '',
      identifiers: JSON.stringify(t.identifiers || []),
      created_at: t.createdAt ? parseDisqusTime(t.createdAt).toISOString() : null,
      comment_count: t.posts || 0,
      likes: t.likes || 0,
      dislikes: t.dislikes || 0,
      checked_at: now.toISOString(),
    };
    upsertThread.run(row);
    const prev = lastDaily.get(row.thread_id);
    const quiet = !prev && !row.comment_count && !row.likes && !row.dislikes;
    if (!quiet && (!prev || prev.comment_count !== row.comment_count || prev.likes !== row.likes || prev.dislikes !== row.dislikes)) {
      upsertDaily.run(row.thread_id, centralDay(now), row.comment_count, row.likes, row.dislikes);
    }
    return row.wp_id;
  }

  // Only a one-way hash of who wrote a comment is kept (to count distinct
  // commenters); no names, emails, IP addresses or comment text are stored.
  function authorKey(author = {}) {
    const who = author.id ? `id:${author.id}` : `guest:${author.name || ''}`;
    return crypto.createHash('sha256').update(who).digest('hex').slice(0, 24);
  }

  function savePost(p, now) {
    if (p.isDeleted || p.isSpam || p.isApproved === false) return false;
    const threadId = String(p.thread?.id ?? p.thread);
    const created = parseDisqusTime(p.createdAt);
    upsertComment.run({
      comment_id: String(p.id),
      thread_id: threadId,
      parent_id: p.parent ? String(p.parent) : null,
      author_key: authorKey(p.author),
      is_anonymous: p.author?.isAnonymous ? 1 : 0,
      created_at: created.toISOString(),
      date: centralDay(created),
      likes: p.likes || 0,
      dislikes: p.dislikes || 0,
      seen_at: now.toISOString(),
    });
    return true;
  }

  // One page from posts/list with related=thread, so each comment brings the
  // thread it belongs to.
  function savePostPage(posts, now, floor = null) {
    let saved = 0;
    db.transaction(() => {
      const done = new Set();
      for (const p of posts) {
        if (floor && parseDisqusTime(p.createdAt) < floor) continue;
        if (p.thread?.id && !done.has(p.thread.id)) { saveThread(p.thread, now); done.add(p.thread.id); }
        if (savePost(p, now)) saved++;
      }
    })();
    return saved;
  }

  // Threads for pages that weren't in the content table when first seen.
  function rematch() {
    const rows = db.prepare('SELECT thread_id, link, identifiers FROM disqus_threads WHERE wp_id IS NULL').all();
    const set = db.prepare('UPDATE disqus_threads SET wp_id = ? WHERE thread_id = ?');
    let n = 0;
    db.transaction(() => {
      for (const r of rows) {
        let identifiers = [];
        try { identifiers = JSON.parse(r.identifiers || '[]'); } catch {}
        const wpId = match({ identifiers, link: r.link });
        if (wpId) { set.run(wpId, r.thread_id); n++; }
      }
    })();
    return n;
  }

  return { saveThread, savePostPage, rematch };
}

const postParams = (cursor) => [
  ['forum', disqusForum()], ['limit', PAGE_SIZE], ['order', 'desc'],
  ['include', 'approved'], ['related', 'thread'],
  ...(cursor ? [['cursor', cursor]] : []),
];

const readJson = (key) => { try { return JSON.parse(getSyncState(key)) || null; } catch { return null; } };

// Re-reads every comment newer than `floor`: picks up new ones and changed
// vote counts, and drops any that were deleted or marked spam since.
async function syncRecentComments(db, client, store, floor, now) {
  let cursor = null, saved = 0;
  for (;;) {
    const body = await client.get('posts/list', postParams(cursor));
    const posts = body.response || [];
    saved += store.savePostPage(posts, now, floor);
    const oldest = posts.at(-1);
    if (!oldest || parseDisqusTime(oldest.createdAt) < floor || !body.cursor?.hasNext) break;
    cursor = body.cursor.next;
  }
  // Reached only after a complete pass, so anything not seen is really gone.
  const removed = saved > 0
    ? db.prepare('DELETE FROM disqus_comments WHERE created_at > ? AND seen_at < ?').run(floor.toISOString(), now.toISOString()).changes
    : 0;
  return { saved, removed };
}

// Walks backwards from today to DISQUS_HISTORY_START, saving its cursor after
// every page so the next run carries on where this one stopped.
async function backfillComments(client, store, state, now, result) {
  const start = new Date(disqusHistoryStart() + 'T00:00:00-06:00');
  while (!(state.from && state.from <= disqusHistoryStart())) {
    const body = await client.get('posts/list', postParams(state.cursor));
    const posts = body.response || [];
    result.backfilled += store.savePostPage(posts, now, start);
    const oldest = posts.at(-1) ? parseDisqusTime(posts.at(-1).createdAt) : null;
    if (oldest) state.oldest = oldest.toISOString();
    const reachedStart = !!oldest && oldest < start;
    // Keep the cursor of the page that crossed the start date, so moving the
    // start earlier later on resumes from here.
    if (!reachedStart && body.cursor?.next) state.cursor = body.cursor.next;
    if (reachedStart || !body.cursor?.hasNext) state.from = disqusHistoryStart();
    setSyncState('disqus_backfill', JSON.stringify(state));
  }
}

// Thread counts looked up by article URL, which also finds pages that have
// likes but no comments. New articles every run; older ones in rotation.
async function syncThreadCounts(db, client, store, now, result) {
  const freshSince = new Date(now.getTime() - FRESH_CONTENT_DAYS * dayMs).toISOString().slice(0, 10);
  const select = (where, order, limit) => db.prepare(`
    SELECT c.wp_id, c.url FROM content c
    LEFT JOIN disqus_content_checks k ON k.wp_id = c.wp_id
    WHERE c.url LIKE 'http%' AND ${where}
    ORDER BY ${order} LIMIT ?
  `).all(freshSince, limit);
  const today = centralDay(now);
  const fresh = select('c.published_at >= ?', 'c.published_at DESC', 100_000);
  const older = select('c.published_at < ?', 'k.checked_at IS NOT NULL, k.checked_at, c.published_at DESC', OLDER_BATCHES_PER_RUN * IDENT_BATCH);
  const checked = db.prepare('INSERT INTO disqus_content_checks (wp_id, checked_at) VALUES (?, ?) ON CONFLICT(wp_id) DO UPDATE SET checked_at = excluded.checked_at');

  async function lookup(batch) {
    let body;
    try {
      body = await client.get('threads/list', [
        ['forum', disqusForum()], ['limit', PAGE_SIZE],
        ...batch.map(r => ['thread:ident', r.url]),
      ]);
    } catch (err) {
      // "Invalid argument" for the batch: split it to find the URL at fault.
      if (err.code !== 2) throw err;
      if (batch.length === 1) { checked.run(batch[0].wp_id, today); result.articles_checked++; return; }
      const mid = Math.ceil(batch.length / 2);
      await lookup(batch.slice(0, mid));
      await lookup(batch.slice(mid));
      return;
    }
    db.transaction(() => {
      for (const t of body.response || []) store.saveThread(t, now);
      for (const r of batch) checked.run(r.wp_id, today);
    })();
    result.articles_checked += batch.length;
  }

  for (const list of [fresh, older]) {
    for (let i = 0; i < list.length; i += IDENT_BATCH) await lookup(list.slice(i, i + IDENT_BATCH));
  }
}

export async function syncDisqus({ db = getDb(), client, now = new Date() } = {}) {
  client = client || createClient({ maxRequests: Number(process.env.DISQUS_MAX_REQUESTS) || 600 });
  const store = createStore(db);
  const state = readJson('disqus_backfill') || {};
  const result = { new_or_updated: 0, removed: 0, backfilled: 0, articles_checked: 0, requests: 0 };
  let stopped = null;

  try {
    // 1. Recent comments. Skipped on the very first run, where the backfill
    // starts at the newest comment anyway. Reaches further back if the sync
    // has been off for a while, so no gap is left.
    const last = getSyncState('last_disqus_sync');
    if (state.cursor || state.from) {
      const floors = [now.getTime() - RECENT_DAYS * dayMs];
      if (last) floors.push(new Date(last).getTime() - 3 * dayMs);
      const recent = await syncRecentComments(db, client, store, new Date(Math.min(...floors)), now);
      result.new_or_updated = recent.saved;
      result.removed = recent.removed;
      setSyncState('last_disqus_sync', now.toISOString());
    }

    // 2. History.
    const firstRun = !state.cursor && !state.from;
    await backfillComments(client, store, state, now, result);
    if (firstRun) setSyncState('last_disqus_sync', now.toISOString());

    // 3. Per-article thread counts.
    await syncThreadCounts(db, client, store, now, result);
  } catch (err) {
    if (!(err instanceof QuotaReached)) throw err;
    stopped = err.message;
    // A first run cut short has still read everything from now back to
    // state.oldest, so it counts as synced.
    if (!getSyncState('last_disqus_sync') && state.oldest) setSyncState('last_disqus_sync', now.toISOString());
  }

  store.rematch();
  result.requests = client.requests;
  result.history = state.from
    ? `complete from ${state.from}`
    : state.oldest ? `back to ${state.oldest.slice(0, 10)}, run again to continue` : 'not started';
  if (stopped) result.stopped_early = stopped;
  return result;
}
