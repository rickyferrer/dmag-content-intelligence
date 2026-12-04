import React from 'react';
import { BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer } from 'recharts';

// The article panel's Disqus block: lifetime totals for this article's comment
// thread(s), when the comments arrived, and its emoji reactions.

const DAY_MS = 24 * 60 * 60 * 1000;
const addDays = (iso, n) => new Date(Date.parse(iso + 'T00:00:00Z') + n * DAY_MS).toISOString().slice(0, 10);
const mondayOf = (iso) => addDays(iso, -((new Date(iso + 'T00:00:00Z').getUTCDay() + 6) % 7));

// Daily bars while the discussion spans a month or so, weekly or monthly beyond
// that, with the quiet periods in between filled in.
function series(daily) {
  if (!daily.length) return { grain: 'day', points: [] };
  const first = daily[0].date, last = daily[daily.length - 1].date;
  const span = (Date.parse(last) - Date.parse(first)) / DAY_MS;
  const grain = span <= 45 ? 'day' : span <= 370 ? 'week' : 'month';
  const bucket = grain === 'day' ? d => d : grain === 'week' ? mondayOf : d => d.slice(0, 7) + '-01';
  const next = grain === 'day' ? b => addDays(b, 1) : grain === 'week' ? b => addDays(b, 7) : b => addDays(b, 32).slice(0, 7) + '-01';
  const totals = new Map();
  for (const d of daily) totals.set(bucket(d.date), (totals.get(bucket(d.date)) || 0) + d.comments);
  const points = [];
  for (let b = bucket(first); b <= bucket(last); b = next(b)) points.push({ period: b, comments: totals.get(b) || 0 });
  return { grain, points };
}

function Row({ label, value, title }) {
  return (
    <div title={title} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '8px 12px', borderBottom: '1px solid var(--border-subtle)', cursor: title ? 'help' : 'default' }}>
      <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{label}{title ? '*' : ''}</span>
      <span style={{ fontSize: 13, fontFamily: 'var(--font-mono)', color: 'var(--text-primary)' }}>{value}</span>
    </div>
  );
}

export default function ArticleComments({ data, publishedAt }) {
  const { grain, points } = series(data.daily || []);
  const beforeCoverage = data.covered_from && publishedAt && publishedAt.slice(0, 10) < data.covered_from;
  const missing = Math.max(0, data.thread_comment_count - data.comments);

  return (
    <div>
      <h3 style={{ fontSize: 12, fontWeight: 500, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.06em', marginBottom: 10 }}>Reader Comments &amp; Reactions (Disqus)</h3>
      {!data.threads && !data.comments ? (
        <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>No comment thread has been matched to this article.</div>
      ) : (
        <>
          <div style={{ background: 'var(--bg-elevated)', borderRadius: 6, padding: '4px 0' }}>
            <Row label="Comments" value={data.comments.toLocaleString()} />
            <Row label="Commenters" value={data.commenters.toLocaleString()} />
            <Row label="Replies" value={data.replies.toLocaleString()} />
            <Row label="Comment Votes" value={`${data.comment_upvotes} up · ${data.comment_downvotes} down`} title="Votes readers cast on the individual comments" />
            <Row label="Thread Likes" value={data.thread_likes.toLocaleString()}
              title="Disqus's like count for the whole thread, separate from the emoji reactions. On microposts the site's Like button votes from a single account, so it mostly reads 0 or 1." />
          </div>
          <div style={{ fontSize: 11, color: 'var(--text-muted)', margin: '12px 0 4px' }}>Emoji reactions, all time</div>
          {data.reactions ? (
            <>
              <div style={{ background: 'var(--bg-elevated)', borderRadius: 6, padding: '4px 0' }}>
                {data.reactions.by_emoji.map(e => <Row key={e.label} label={e.label} value={e.votes.toLocaleString()} />)}
                <Row label="Total" value={data.reactions.total.toLocaleString()} />
                <Row label={`New since ${data.reactions.tracked_since}`} value={data.reactions.new_since_tracking.toLocaleString()}
                  title="Disqus doesn't date reactions, so this is the increase seen between readings since tracking began." />
              </div>
              <div style={{ fontSize: 10, color: 'var(--text-muted)', marginTop: 4 }}>Read {new Date(data.reactions.checked_at).toLocaleString()}</div>
            </>
          ) : (
            <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>Not read yet.</div>
          )}
          {points.length > 0 && (
            <div style={{ marginTop: 12 }}>
              <div style={{ fontSize: 11, color: 'var(--text-muted)', marginBottom: 4 }}>
                Comments per {grain}, {data.first_comment} to {data.last_comment}
              </div>
              <ResponsiveContainer width="100%" height={130}>
                <BarChart data={points} margin={{ left: 0, right: 10 }} barCategoryGap={2}>
                  <CartesianGrid stroke="var(--border-subtle)" vertical={false} />
                  <XAxis dataKey="period" tickFormatter={v => v.slice(grain === 'month' ? 0 : 5, grain === 'month' ? 7 : 10)} minTickGap={16} tick={{ fill: 'var(--text-muted)', fontSize: 10 }} stroke="var(--border)" />
                  <YAxis width={30} allowDecimals={false} tick={{ fill: 'var(--text-muted)', fontSize: 10 }} stroke="var(--border)" />
                  <Tooltip cursor={{ fill: 'var(--bg-hover)', opacity: 0.5 }}
                    contentStyle={{ background: 'var(--bg-elevated)', border: '1px solid var(--border)', borderRadius: 6, fontSize: 11 }}
                    labelStyle={{ color: 'var(--text-secondary)' }}
                    labelFormatter={v => (grain === 'week' ? `Week of ${v}` : grain === 'month' ? v.slice(0, 7) : v)} />
                  <Bar dataKey="comments" name="Comments" fill="var(--accent-gold)" radius={[4, 4, 0, 0]} maxBarSize={24} isAnimationActive={false} />
                </BarChart>
              </ResponsiveContainer>
            </div>
          )}
          {(beforeCoverage || missing > 0) && (
            <div style={{ fontSize: 10, color: 'var(--text-muted)', marginTop: 6 }}>
              {beforeCoverage && `Comments are synced from ${data.covered_from}. `}
              {missing > 0 && `Disqus counts ${data.thread_comment_count} on this thread; ${missing} aren't in the synced history.`}
            </div>
          )}
        </>
      )}
    </div>
  );
}
