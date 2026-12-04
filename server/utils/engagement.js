// Reader-engagement figures from the synced Disqus tables (see sync/disqus.js).
// Comments are counted by the day they were POSTED (Central time), so any date
// range can be measured exactly, back to where the backfill has reached.
// Emoji reactions carry no vote dates, so they come two ways: current votes
// (all time) on a set of articles, and "new" ones seen between readings since
// tracking began.

import { getSyncState } from '../db.js';
import { disqusConfigured, centralDay, parseDisqusTime } from '../sync/disqus.js';
import { pctChange } from './period.js';
import { DATA_START } from './dataStart.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const addDays = (iso, n) => new Date(Date.parse(iso + 'T00:00:00Z') + n * DAY_MS).toISOString().slice(0, 10);
const diffDays = (a, b) => Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / DAY_MS);
const mondayOf = (iso) => addDays(iso, -((new Date(iso + 'T00:00:00Z').getUTCDay() + 6) % 7));

const NO_RESPONSE = { commenters: 0, reactions: 0 };
export const noResponses = () => ({ rolling: { ...NO_RESPONSE }, lifetime: { ...NO_RESPONSE } });

// Reader response per article, as Content Value counts it (utils/trueValue.js),
// in the model's two windows. Returns Map(wp_id → { rolling, lifetime }), each
// { commenters, reactions }; articles with neither are absent.
//   commenters  distinct people, so one back-and-forth isn't scored per reply
//   reactions   Disqus doesn't date votes. A thread newer than the window
//               counts in full; an older one only for the increases seen
//               between readings, so a re-dated guide's old votes stay out
export function responseInputs(db, { now = new Date(), wpId = null } = {}) {
  const from = addDays(centralDay(now), -29);
  const only = wpId == null ? '' : 'AND t.wp_id = @wpId';
  const params = { from, start: DATA_START, ...(wpId == null ? {} : { wpId }) };
  const out = new Map();
  const entry = (id) => out.get(id) || out.set(id, noResponses()).get(id);

  for (const r of db.prepare(`
    SELECT t.wp_id, COUNT(DISTINCT CASE WHEN d.date >= @from THEN d.author_key END) AS rolling,
           COUNT(DISTINCT d.author_key) AS lifetime
    FROM disqus_comments d JOIN disqus_threads t ON t.thread_id = d.thread_id
    WHERE t.wp_id IS NOT NULL AND d.date >= @start ${only}
    GROUP BY t.wp_id
  `).all(params)) {
    const e = entry(r.wp_id);
    e.rolling.commenters = r.rolling;
    e.lifetime.commenters = r.lifetime;
  }

  for (const t of db.prepare(`
    SELECT t.wp_id, t.created_at, c.published_at,
      (SELECT COALESCE(SUM(votes), 0) FROM disqus_reactions r WHERE r.thread_id = t.thread_id) AS total,
      (SELECT COALESCE(SUM(delta), 0) FROM disqus_reaction_changes x WHERE x.thread_id = t.thread_id AND x.date >= @from) AS recent,
      (SELECT COALESCE(SUM(delta), 0) FROM disqus_reaction_changes x WHERE x.thread_id = t.thread_id) AS tracked
    FROM disqus_reaction_checks k
    JOIN disqus_threads t ON t.thread_id = k.thread_id
    JOIN content c ON c.wp_id = t.wp_id
    WHERE 1 = 1 ${only}
  `).all(params)) {
    const born = t.created_at ? centralDay(new Date(t.created_at)) : '';
    const published = (t.published_at || '').slice(0, 10);
    const rolling = born >= from && published >= from ? t.total : t.recent;
    const lifetime = born >= DATA_START ? t.total : t.tracked;
    if (!rolling && !lifetime) continue;
    const e = entry(t.wp_id);
    // Withdrawn votes can net below zero.
    e.rolling.reactions += Math.max(0, rolling);
    e.lifetime.reactions += Math.max(0, lifetime);
  }
  return out;
}

// What the stored comments cover: complete from `covered_from` up to the last
// sync. Anything outside that is missing, not zero.
export function engagementStatus(db) {
  let state = null;
  try { state = JSON.parse(getSyncState('disqus_backfill')); } catch {}
  const syncedAt = getSyncState('last_disqus_sync');
  const hasData = !!db.prepare('SELECT 1 FROM disqus_comments LIMIT 1').get();
  const complete = !!state?.from;
  const coveredFrom = state?.from
    // Part-way through a backfill, the oldest day reached is only half read.
    || (state?.oldest ? addDays(centralDay(parseDisqusTime(state.oldest)), 1) : null);
  return {
    configured: disqusConfigured(),
    has_data: hasData,
    synced_at: syncedAt,
    synced_day: syncedAt ? centralDay(new Date(syncedAt)) : null,
    covered_from: coveredFrom,
    history_complete: complete,
    reactions: reactionStatus(db),
  };
}

// Reactions are read one article thread at a time, so early on only some of the
// threads have been read.
function reactionStatus(db) {
  const since = getSyncState('disqus_reactions_since') || null;
  const n = db.prepare(`
    SELECT COUNT(*) AS threads, COUNT(k.thread_id) AS threads_read
    FROM disqus_threads t JOIN content c ON c.wp_id = t.wp_id
    LEFT JOIN disqus_reaction_checks k ON k.thread_id = t.thread_id
  `).get();
  return { has_data: !!since, tracked_since: since, ...n };
}

// The range to compare and the equal-length range before it. The sync runs
// once a day, so the current range is cut to the last complete day; otherwise
// every "last 30 days" would be 29 days against a full 30. Null when there's
// nothing fair to compare: no concrete range, or history doesn't reach back.
export function comparisonRanges(from, to, status) {
  if (!from || !to || !status.synced_day || !status.covered_from) return null;
  const lastFull = addDays(status.synced_day, -1);
  const end = to < lastFull ? to : lastFull;
  if (end < from) return null;
  const length = diffDays(from, end);
  const prevTo = addDays(from, -1);
  const prevFrom = addDays(prevTo, -length);
  if (prevFrom < status.covered_from) return null;
  return { current: { from, to: end }, previous: { from: prevFrom, to: prevTo } };
}

function dateClause(from, to, params, column = 'd.date') {
  const parts = [];
  if (from) { parts.push(`${column} >= ?`); params.push(from); }
  if (to) { parts.push(`${column} <= ?`); params.push(to); }
  return parts.length ? ' AND ' + parts.join(' AND ') : '';
}

// Comments posted in a range, grouped over a set of content rows. groupCol and
// contentWhere are only ever hardcoded SQL from the routes (values are params).
export function groupComments(db, groupCol, contentWhere, contentParams, from, to) {
  const params = [...contentParams];
  const rows = db.prepare(`
    SELECT ${groupCol} AS g, COUNT(*) AS comments, COUNT(DISTINCT d.author_key) AS commenters,
           COUNT(DISTINCT c.wp_id) AS articles_commented
    FROM content c
    JOIN disqus_threads t ON t.wp_id = c.wp_id
    JOIN disqus_comments d ON d.thread_id = t.thread_id
    WHERE ${contentWhere}${dateClause(from, to, params)}
    GROUP BY ${groupCol}
  `).all(...params);
  return new Map(rows.map(r => [r.g, r]));
}

// Current reaction votes, grouped over a set of content rows (same SQL rules).
export function groupReactions(db, groupCol, contentWhere, contentParams) {
  const rows = db.prepare(`
    SELECT ${groupCol} AS g, SUM(r.votes) AS reactions
    FROM content c
    JOIN disqus_threads t ON t.wp_id = c.wp_id
    JOIN disqus_reactions r ON r.thread_id = t.thread_id
    WHERE ${contentWhere}
    GROUP BY ${groupCol}
  `).all(...contentParams);
  return new Map(rows.map(r => [r.g, r.reactions]));
}

// Adds comment and reaction columns to Sections/Writers rows. Like the traffic
// columns, they describe the articles published in the range. Comments are
// measured over that range and compared with the previous period's articles
// over the previous period. Reactions are all-time votes with no comparison:
// older articles have simply had longer to collect them.
export function attachGroupComments(db, rows, { groupCol, groupKey, baseWhere, baseParams, from, to }) {
  const status = engagementStatus(db);
  if (!status.has_data) return { rows, status };
  const cohort = (f, t) => {
    const where = [...baseWhere];
    const params = [...baseParams];
    if (f) { where.push('c.published_at >= ?'); params.push(f); }
    if (t) { where.push('c.published_at <= ?'); params.push(t + 'T23:59:59'); }
    return { where: where.join(' AND ') || '1 = 1', params };
  };
  const measure = (f, t) => {
    const { where, params } = cohort(f, t);
    const comments = groupComments(db, groupCol, where, params, f, t);
    const counts = db.prepare(`SELECT ${groupCol} AS g, COUNT(*) AS n FROM content c WHERE ${where} GROUP BY ${groupCol}`).all(...params);
    return (key) => {
      const n = counts.find(r => r.g === key)?.n || 0;
      const hit = comments.get(key);
      return {
        articles: n,
        comments: hit?.comments || 0,
        commenters: hit?.commenters || 0,
        per_article: n ? (hit?.comments || 0) / n : null,
      };
    };
  };

  const shown = measure(from, to);
  const shownCohort = cohort(from, to);
  const reactions = status.reactions.has_data
    ? groupReactions(db, groupCol, shownCohort.where, shownCohort.params)
    : null;
  const ranges = comparisonRanges(from, to, status);
  const current = ranges && measure(ranges.current.from, ranges.current.to);
  const previous = ranges && measure(ranges.previous.from, ranges.previous.to);
  // A range that starts before the backfill reaches would show partial counts.
  const partial = !!from && !!status.covered_from && from < status.covered_from;

  return {
    status: { ...status, partial_range: partial },
    rows: rows.map(r => {
      const s = shown(r[groupKey]);
      const votes = reactions ? reactions.get(r[groupKey]) || 0 : null;
      const out = {
        ...r, comments: s.comments, commenters: s.commenters, comments_per_article: s.per_article,
        reactions: votes, reactions_per_article: votes != null && s.articles ? votes / s.articles : null,
      };
      if (ranges) {
        const c = current(r[groupKey]);
        const p = previous(r[groupKey]);
        out.changes = {
          ...(r.changes || {}),
          comments: pctChange(c.comments, p.comments),
          comments_per_article: c.per_article == null ? null : pctChange(c.per_article, p.per_article),
        };
      }
      return out;
    }),
  };
}

function contentFilter({ section, type, userNeed }) {
  const where = [];
  const params = [];
  if (section) { where.push('c.section = ?'); params.push(section); }
  if (type) { where.push('c.content_type = ?'); params.push(type); }
  if (userNeed) { where.push('c.user_need = ?'); params.push(userNeed); }
  return { where, params };
}

// FROM/WHERE for comments in a range. Unfiltered, this is every comment on the
// site, including pages that match no synced article.
function commentSource(filters, from, to) {
  const f = contentFilter(filters);
  const params = [...f.params];
  const join = f.where.length
    ? 'JOIN disqus_threads t ON t.thread_id = d.thread_id JOIN content c ON c.wp_id = t.wp_id'
    : '';
  const where = ['1 = 1', ...f.where].join(' AND ') + dateClause(from, to, params);
  return { sql: `FROM disqus_comments d ${join} WHERE ${where}`, params };
}

function periodTotals(db, filters, from, to) {
  const src = commentSource(filters, from, to);
  const r = db.prepare(`
    SELECT COUNT(*) AS comments, COUNT(DISTINCT d.author_key) AS commenters,
           COUNT(d.parent_id) AS replies, COALESCE(SUM(d.likes), 0) AS comment_upvotes,
           COALESCE(SUM(d.is_anonymous), 0) AS guest_comments,
           COUNT(DISTINCT d.thread_id) AS active_threads
    ${src.sql}
  `).get(...src.params);

  // Of the articles published in the range, how many drew at least one comment.
  const f = contentFilter(filters);
  const where = ['c.excluded_from_scoring IS NOT 1', ...f.where];
  const params = [...f.params];
  if (from) { where.push('c.published_at >= ?'); params.push(from); }
  if (to) { where.push('c.published_at <= ?'); params.push(to + 'T23:59:59'); }
  const a = db.prepare(`
    SELECT COUNT(*) AS published,
           SUM(EXISTS (SELECT 1 FROM disqus_threads t JOIN disqus_comments d ON d.thread_id = t.thread_id WHERE t.wp_id = c.wp_id)) AS commented
    FROM content c WHERE ${where.join(' AND ')}
  `).get(...params);

  return {
    ...r,
    articles_published: a.published,
    articles_commented: a.commented || 0,
    discussion_rate: a.published ? (a.commented || 0) / a.published * 100 : null,
  };
}

// Weekly or monthly history for the trend chart, independent of the tab's date
// filter so growth is visible even on a short range.
function trendSeries(db, filters, grain, status) {
  const end = status.synced_day;
  if (!end || !status.covered_from) return [];
  let start;
  if (grain === 'week') start = mondayOf(addDays(end, -7 * 25));
  else if (grain === 'month') {
    const d = new Date(end.slice(0, 7) + '-01T00:00:00Z');
    d.setUTCMonth(d.getUTCMonth() - 12);
    start = d.toISOString().slice(0, 10);
  } else start = status.covered_from.slice(0, 7) + '-01';

  const bucketOf = grain === 'week' ? mondayOf : (iso) => iso.slice(0, 7) + '-01';
  const nextBucket = grain === 'week' ? (b) => addDays(b, 7) : (b) => bucketOf(addDays(b, 32));

  const from = start < status.covered_from ? status.covered_from : start;
  const src = commentSource(filters, from, end);
  const sqlBucket = grain === 'week'
    ? "date(d.date, '-6 days', 'weekday 1')"
    : "substr(d.date, 1, 7) || '-01'";
  const found = new Map(db.prepare(`
    SELECT ${sqlBucket} AS bucket, COUNT(*) AS comments, COUNT(DISTINCT d.author_key) AS commenters
    ${src.sql} GROUP BY bucket
  `).all(...src.params).map(r => [r.bucket, r]));

  const since = status.reactions.tracked_since;
  const newByBucket = since ? newReactionsBy(db, filters, sqlBucket.replaceAll('d.date', 'x.date'), from, end) : null;

  const out = [];
  for (let b = bucketOf(from); b <= end; b = nextBucket(b)) {
    const hit = found.get(b);
    const tracked = !!since && nextBucket(b) > since;
    out.push({
      period: b,
      // Null, not zero, for periods before reactions were being read.
      new_reactions: tracked ? newByBucket.get(b) || 0 : null,
      reactions_partial: nextBucket(b) > end || b <= (since || ''),
      comments: hit?.comments || 0,
      commenters: hit?.commenters || 0,
      // The bucket still running, or one cut off by where history starts.
      partial: nextBucket(b) > end || b < status.covered_from,
    });
  }
  return out;
}

// Net new votes per `groupSql` bucket of disqus_reaction_changes (alias x).
function newReactionsBy(db, filters, groupSql, from, to) {
  const f = contentFilter(filters);
  const params = [...f.params];
  const where = ['1 = 1', ...f.where].join(' AND ') + dateClause(from, to, params, 'x.date');
  return new Map(db.prepare(`
    SELECT ${groupSql} AS bucket, SUM(x.delta) AS n
    FROM disqus_reaction_changes x
    JOIN disqus_threads t ON t.thread_id = x.thread_id
    JOIN content c ON c.wp_id = t.wp_id
    WHERE ${where} GROUP BY bucket
  `).all(...params).map(r => [r.bucket, r.n]));
}

function reactionReport(db, filters, from, to, status) {
  const since = status.reactions.tracked_since;
  if (!since) return null;
  const count = (f, t) => newReactionsBy(db, filters, "'all'", f, t).get('all') || 0;
  // The first day of tracking is only part of a day, so comparisons start after it.
  const ranges = comparisonRanges(from, to, { ...status, covered_from: addDays(since, 1) });

  // All-time votes on the articles published in the range.
  const f = contentFilter(filters);
  const params = [...f.params];
  const where = ['1 = 1', ...f.where];
  if (from) { where.push('c.published_at >= ?'); params.push(from); }
  if (to) { where.push('c.published_at <= ?'); params.push(to + 'T23:59:59'); }
  const source = `
    FROM content c
    JOIN disqus_threads t ON t.wp_id = c.wp_id
    JOIN disqus_reactions r ON r.thread_id = t.thread_id
    WHERE ${where.join(' AND ')}`;
  const byEmoji = db.prepare(`SELECT r.label, SUM(r.votes) AS votes ${source} GROUP BY r.label ORDER BY MIN(r.position), r.label`).all(...params);
  const top = db.prepare(`
    SELECT c.wp_id, c.title, c.url, c.section, c.published_at, SUM(r.votes) AS reactions
    ${source} GROUP BY c.wp_id HAVING SUM(r.votes) > 0 ORDER BY reactions DESC, c.published_at DESC LIMIT 10
  `).all(...params);
  const split = db.prepare(`
    SELECT r.label, SUM(r.votes) AS votes FROM disqus_threads t JOIN disqus_reactions r ON r.thread_id = t.thread_id
    WHERE t.wp_id = ? GROUP BY r.label
  `);
  const withVotes = db.prepare(`SELECT COUNT(DISTINCT c.wp_id) AS n ${source} AND r.votes > 0`).get(...params).n;

  return {
    // Null when the whole range is older than tracking.
    new_reactions: to && to < since ? null : count(from, to),
    new_change: ranges ? pctChange(count(ranges.current.from, ranges.current.to), count(ranges.previous.from, ranges.previous.to)) : null,
    total: byEmoji.reduce((sum, e) => sum + e.votes, 0),
    by_emoji: byEmoji,
    articles_with_reactions: withVotes,
    top_articles: top.map(a => ({ ...a, by_emoji: Object.fromEntries(split.all(a.wp_id).map(e => [e.label, e.votes])) })),
  };
}

const CHANGE_KEYS = ['comments', 'commenters', 'replies', 'comment_upvotes', 'discussion_rate'];

export function engagementReport(db, { dateFrom, dateTo, section, type, userNeed, grain = 'month' }) {
  const status = engagementStatus(db);
  if (!status.has_data) return { status };
  const filters = { section, type, userNeed };
  const current = periodTotals(db, filters, dateFrom, dateTo);
  const ranges = comparisonRanges(dateFrom, dateTo, status);
  let changes = null;
  if (ranges) {
    const c = periodTotals(db, filters, ranges.current.from, ranges.current.to);
    const p = periodTotals(db, filters, ranges.previous.from, ranges.previous.to);
    changes = Object.fromEntries(CHANGE_KEYS.map(k => [k, c[k] == null ? null : pctChange(c[k], p[k])]));
  }

  const src = commentSource(filters, dateFrom, dateTo);
  const top = db.prepare(`
    SELECT x.wp_id, x.title, x.url, x.section, x.published_at,
           COUNT(*) AS comments, COUNT(DISTINCT d.author_key) AS commenters
    ${src.sql.replace('FROM disqus_comments d', 'FROM disqus_comments d JOIN disqus_threads xt ON xt.thread_id = d.thread_id JOIN content x ON x.wp_id = xt.wp_id')}
    GROUP BY x.wp_id ORDER BY comments DESC, commenters DESC LIMIT 10
  `).all(...src.params);

  const matched = db.prepare(`
    SELECT COUNT(*) AS total, COUNT(t.wp_id) AS matched
    FROM disqus_comments d LEFT JOIN disqus_threads t ON t.thread_id = d.thread_id
  `).get();

  return {
    status: { ...status, partial_range: !!status.covered_from && (!dateFrom || dateFrom < status.covered_from) },
    current,
    changes,
    previous_period: ranges?.previous || null,
    compared_period: ranges?.current || null,
    series: trendSeries(db, filters, grain, status),
    grain,
    top_articles: top,
    reactions: reactionReport(db, filters, dateFrom, dateTo, status),
    matched_share: matched.total ? matched.matched / matched.total : null,
  };
}

// Everything the article panel shows.
export function articleEngagement(db, wpId) {
  const status = engagementStatus(db);
  const threads = db.prepare(`
    SELECT COUNT(*) AS threads, COALESCE(SUM(comment_count), 0) AS thread_comment_count,
           COALESCE(SUM(likes), 0) AS thread_likes, COALESCE(SUM(dislikes), 0) AS thread_dislikes,
           MAX(checked_at) AS checked_at
    FROM disqus_threads WHERE wp_id = ?
  `).get(wpId);
  if (!status.has_data && !threads.threads) return null;
  const totals = db.prepare(`
    SELECT COUNT(*) AS comments, COUNT(DISTINCT d.author_key) AS commenters, COUNT(d.parent_id) AS replies,
           COALESCE(SUM(d.likes), 0) AS comment_upvotes, COALESCE(SUM(d.dislikes), 0) AS comment_downvotes,
           MIN(d.date) AS first_comment, MAX(d.date) AS last_comment
    FROM disqus_comments d JOIN disqus_threads t ON t.thread_id = d.thread_id WHERE t.wp_id = ?
  `).get(wpId);
  const daily = db.prepare(`
    SELECT d.date, COUNT(*) AS comments
    FROM disqus_comments d JOIN disqus_threads t ON t.thread_id = d.thread_id
    WHERE t.wp_id = ? GROUP BY d.date ORDER BY d.date
  `).all(wpId);
  return {
    ...threads, ...totals, daily, covered_from: status.covered_from, synced_at: status.synced_at,
    reactions: articleReactions(db, wpId, status.reactions.tracked_since),
  };
}

// Null until at least one of the article's threads has had its reactions read.
function articleReactions(db, wpId, since) {
  const read = db.prepare(`
    SELECT MAX(k.checked_at) AS checked_at FROM disqus_reaction_checks k
    JOIN disqus_threads t ON t.thread_id = k.thread_id WHERE t.wp_id = ?
  `).get(wpId);
  if (!read.checked_at) return null;
  const byEmoji = db.prepare(`
    SELECT r.label, SUM(r.votes) AS votes FROM disqus_reactions r
    JOIN disqus_threads t ON t.thread_id = r.thread_id
    WHERE t.wp_id = ? GROUP BY r.label ORDER BY MIN(r.position), r.label
  `).all(wpId);
  const added = db.prepare(`
    SELECT COALESCE(SUM(x.delta), 0) AS n FROM disqus_reaction_changes x
    JOIN disqus_threads t ON t.thread_id = x.thread_id WHERE t.wp_id = ?
  `).get(wpId).n;
  return {
    total: byEmoji.reduce((sum, e) => sum + e.votes, 0),
    by_emoji: byEmoji,
    new_since_tracking: added,
    tracked_since: since,
    checked_at: read.checked_at,
  };
}
