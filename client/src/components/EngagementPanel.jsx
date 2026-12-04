import React, { useEffect, useState } from 'react';
import { BarChart, Bar, Cell, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer } from 'recharts';
import { api } from '../api/index.js';
import KPICard from './KPICard.jsx';
import Spinner from './Spinner.jsx';
import { useComparisons } from '../context/ComparisonContext.jsx';

// Overview's reader-engagement block: Disqus comments counted by the day they
// were posted, and emoji reactions. See server/utils/engagement.js for the
// definitions.

const GRAINS = [
  { value: 'week', label: '26 weeks' },
  { value: 'month', label: '13 months' },
  { value: 'all', label: 'All history' },
];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function periodLabel(iso, grain, long = false) {
  const [y, m, d] = iso.split('-').map(Number);
  if (grain === 'week') return `${long ? 'Week of ' : ''}${MONTHS[m - 1]} ${d}${long ? `, ${y}` : ''}`;
  return `${MONTHS[m - 1]} ${long ? y : `’${String(y).slice(2)}`}`;
}

const fmt = (n) => (n == null ? '—' : n >= 10000 ? (n / 1000).toFixed(1) + 'K' : Math.round(n).toLocaleString());

function TrendTooltip({ active, payload, grain, unit, partialKey }) {
  if (!active || !payload?.length || payload[0].value == null) return null;
  const p = payload[0].payload;
  return (
    <div style={{ background: 'var(--bg-elevated)', border: '1px solid var(--border)', borderRadius: 6, padding: '8px 12px', fontSize: 12 }}>
      <div style={{ color: 'var(--text-muted)' }}>{periodLabel(p.period, grain, true)}{p[partialKey] ? ' (partial)' : ''}</div>
      <div style={{ color: 'var(--text-primary)', fontFamily: 'var(--font-mono)', fontSize: 14 }}>
        {payload[0].value.toLocaleString()} {unit}
      </div>
    </div>
  );
}

function TrendChart({ title, series, dataKey, unit, grain, partialKey = 'partial' }) {
  return (
    <div style={{ minWidth: 0 }}>
      <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginBottom: 6 }}>{title}</div>
      <ResponsiveContainer width="100%" height={180}>
        <BarChart data={series} margin={{ left: 0, right: 4, top: 4 }} barCategoryGap={2}>
          <CartesianGrid stroke="var(--border-subtle)" vertical={false} />
          <XAxis dataKey="period" tickFormatter={v => periodLabel(v, grain)} minTickGap={16} tick={{ fill: 'var(--text-muted)', fontSize: 10 }} stroke="var(--border)" />
          <YAxis width={44} allowDecimals={false} tickFormatter={fmt} tick={{ fill: 'var(--text-muted)', fontSize: 10 }} stroke="var(--border)" />
          <Tooltip cursor={{ fill: 'var(--bg-hover)', opacity: 0.5 }} content={<TrendTooltip grain={grain} unit={unit} partialKey={partialKey} />} />
          <Bar dataKey={dataKey} fill="var(--accent-gold)" radius={[4, 4, 0, 0]} maxBarSize={28} isAnimationActive={false}>
            {series.map(p => <Cell key={p.period} fillOpacity={p[partialKey] ? 0.4 : 1} />)}
          </Bar>
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}

// Votes per emoji as labelled bars.
function EmojiSplit({ items }) {
  const max = Math.max(1, ...items.map(e => e.votes));
  return (
    <div style={{ background: 'var(--bg-surface)', border: '1px solid var(--border)', borderRadius: 8, padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: 5, justifyContent: 'center' }}>
      {items.length === 0 && <div style={note}>No reactions read on articles published in this range.</div>}
      {items.map(e => (
        <div key={e.label} style={{ display: 'grid', gridTemplateColumns: '72px 1fr 48px', gap: 8, alignItems: 'center', fontSize: 11 }}>
          <span style={{ color: 'var(--text-secondary)' }}>{e.label}</span>
          <span style={{ height: 6 }}><span style={{ display: 'block', height: 6, width: `${(e.votes / max) * 100}%`, background: 'var(--accent-gold)', borderRadius: '0 3px 3px 0' }} /></span>
          <span style={{ textAlign: 'right', fontFamily: 'var(--font-mono)', color: 'var(--text-primary)' }}>{e.votes.toLocaleString()}</span>
        </div>
      ))}
    </div>
  );
}

function Reactions({ data, status, showComparisons }) {
  const r = data.reactions;
  const progress = status.reactions;
  return (
    <div>
      <div style={{ fontSize: 13, fontWeight: 500, color: 'var(--text-primary)', marginBottom: 8 }}>Emoji reactions</div>
      {!r ? (
        <div style={note}>Reactions haven’t been read yet. They arrive with the next Disqus sync.</div>
      ) : (
        <>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr)) minmax(0, 2fr)', gap: 16 }}>
            <KPICard label="New Reactions" value={fmt(r.new_reactions)} change={r.new_change}
              sub={`Added in the selected range, tracked since ${progress.tracked_since}`} />
            <KPICard label="Reactions" value={fmt(r.total)} sub="All-time votes on articles published in range" />
            <KPICard label="Articles Reacted To" value={fmt(r.articles_with_reactions)} sub="Published in range with at least one reaction" />
            <EmojiSplit items={r.by_emoji} />
          </div>
          <div style={{ ...note, marginTop: 6 }}>
            Disqus doesn’t date reactions: “new” counts the increase between daily readings, and older articles are re-read less often.
            {progress.threads_read < progress.threads && <> Read so far: {progress.threads_read.toLocaleString()} of {progress.threads.toLocaleString()} article threads, newest first.</>}
            {showComparisons && r.new_change == null && <> A comparison appears once tracking covers the previous period too.</>}
          </div>
          {r.top_articles.length > 0 && (
            <div style={{ marginTop: 14 }}>
              <div style={{ fontSize: 13, fontWeight: 500, color: 'var(--text-primary)', marginBottom: 6 }}>Most reacted, among articles published in this range</div>
              <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                <thead>
                  <tr><th style={head}>Article</th><th style={head}>Section</th><th style={head}>Published</th>
                    {r.by_emoji.map(e => <th key={e.label} style={{ ...head, textAlign: 'right' }}>{e.label}</th>)}
                    <th style={{ ...head, textAlign: 'right' }}>Total</th></tr>
                </thead>
                <tbody>
                  {r.top_articles.map(a => (
                    <tr key={a.wp_id}>
                      <td style={cell}><a href={a.url} target="_blank" rel="noopener noreferrer">{a.title}</a></td>
                      <td style={{ ...cell, color: 'var(--text-secondary)', whiteSpace: 'nowrap' }}>{a.section || '—'}</td>
                      <td style={{ ...cell, color: 'var(--text-secondary)', whiteSpace: 'nowrap' }}>{a.published_at?.slice(0, 10)}</td>
                      {r.by_emoji.map(e => <td key={e.label} style={num}>{(a.by_emoji[e.label] || 0).toLocaleString()}</td>)}
                      <td style={num}>{a.reactions.toLocaleString()}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </div>
  );
}

const card = { background: 'var(--bg-surface)', border: '1px solid var(--border)', borderRadius: 8, padding: 20 };
const note = { fontSize: 11, color: 'var(--text-muted)' };
const cell = { padding: '7px 10px', fontSize: 12, borderBottom: '1px solid var(--border-subtle)' };
const num = { ...cell, textAlign: 'right', fontFamily: 'var(--font-mono)', whiteSpace: 'nowrap' };
const head = { ...cell, textAlign: 'left', fontSize: 11, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.06em' };

export default function EngagementPanel({ filters }) {
  const { from, to, section, type, userNeed } = filters;
  const { showComparisons } = useComparisons();
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [grain, setGrain] = useState('month');
  const [asTable, setAsTable] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const params = { grain };
    if (from) params.dateFrom = from;
    if (to) params.dateTo = to;
    if (section) params.section = section;
    if (type) params.type = type;
    if (userNeed) params.userNeed = userNeed;
    api.getEngagement(params)
      .then(res => { if (!cancelled) { setData(res); setError(null); } })
      .catch(err => { if (!cancelled) setError(err.message); });
    return () => { cancelled = true; };
  }, [from, to, section, type, userNeed, grain]);

  const status = data?.status;
  const c = data?.current;
  const ch = data?.changes || {};

  return (
    <div style={card}>
      <h3 style={{ fontFamily: 'var(--font-display)', fontSize: 16, marginBottom: 4, color: 'var(--text-primary)' }}>
        Reader Comments &amp; Reactions
      </h3>
      <p style={{ ...note, marginBottom: 14 }}>
        From Disqus. Comments are those posted in the selected date range, on articles of any age. Section, type and user-need
        filters apply. Not part of Content Value.
      </p>

      {error && <div style={{ fontSize: 12, color: '#d9534f' }}>Could not load comments: {error}</div>}
      {!data && !error && <Spinner block label="Loading…" />}

      {data && !status.has_data && (
        <div style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
          {status.configured
            ? 'No comments synced yet. Run the Disqus sync from Settings.'
            : 'Disqus isn’t connected yet. Add DISQUS_API_SECRET to the server’s environment, then run the Disqus sync from Settings.'}
        </div>
      )}

      {data && status.has_data && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(5, minmax(0, 1fr))', gap: 16 }}>
            <KPICard label="Comments" value={fmt(c.comments)} change={ch.comments} sub="Approved comments and replies" />
            <KPICard label="Commenters" value={fmt(c.commenters)} change={ch.commenters} sub="Distinct people who commented" />
            <KPICard label="Replies" value={fmt(c.replies)} change={ch.replies}
              sub={c.comments ? `${Math.round(c.replies / c.comments * 100)}% of comments answer another` : 'Comments answering another'} />
            <KPICard label="Comment Upvotes" value={fmt(c.comment_upvotes)} change={ch.comment_upvotes} sub="Upvotes on these comments" />
            <KPICard label="Articles Discussed" value={c.discussion_rate != null ? c.discussion_rate.toFixed(1) + '%' : '—'} change={ch.discussion_rate}
              sub={`${fmt(c.articles_commented)} of ${fmt(c.articles_published)} published in range drew a comment`} />
          </div>

          <div style={{ ...note, marginTop: -8 }}>
            {status.partial_range && status.covered_from && <>Comment history starts {status.covered_from}{status.history_complete ? '' : ' so far (the backfill is still running)'}; anything earlier isn’t counted. </>}
            {showComparisons && data.previous_period && (
              <>Badges compare {data.compared_period.from} to {data.compared_period.to} (complete days) with {data.previous_period.from} to {data.previous_period.to}. </>
            )}
            Last synced {status.synced_at ? new Date(status.synced_at).toLocaleString() : 'never'}.
          </div>

          <Reactions data={data} status={status} showComparisons={showComparisons} />

          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 10 }}>
              <span style={{ fontSize: 13, fontWeight: 500, color: 'var(--text-primary)' }}>Engagement over time</span>
              <select aria-label="Trend period" value={grain} onChange={e => setGrain(e.target.value)}>
                {GRAINS.map(g => <option key={g.value} value={g.value}>{g.label}</option>)}
              </select>
              <button onClick={() => setAsTable(v => !v)}
                style={{ marginLeft: 'auto', fontSize: 12, background: 'transparent', border: 'none', textDecoration: 'underline', color: 'var(--text-muted)', cursor: 'pointer' }}>
                {asTable ? 'Show charts' : 'Show table'}
              </button>
            </div>
            {asTable ? (
              <div style={{ maxHeight: 260, overflowY: 'auto' }}>
                <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                  <thead><tr><th style={head}>Period</th><th style={{ ...head, textAlign: 'right' }}>Comments</th><th style={{ ...head, textAlign: 'right' }}>Commenters</th><th style={{ ...head, textAlign: 'right' }}>New Reactions</th></tr></thead>
                  <tbody>
                    {[...data.series].reverse().map(p => (
                      <tr key={p.period}>
                        <td style={cell}>{periodLabel(p.period, data.grain, true)}{p.partial ? ' (partial)' : ''}</td>
                        <td style={num}>{p.comments.toLocaleString()}</td>
                        <td style={num}>{p.commenters.toLocaleString()}</td>
                        <td style={num}>{p.new_reactions == null ? '—' : p.new_reactions.toLocaleString()}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <div style={{ display: 'grid', gridTemplateColumns: data.reactions ? 'repeat(3, minmax(0, 1fr))' : '1fr 1fr', gap: 24 }}>
                <TrendChart title="Comments" series={data.series} dataKey="comments" unit="comments" grain={data.grain} />
                <TrendChart title="Distinct commenters" series={data.series} dataKey="commenters" unit="commenters" grain={data.grain} />
                {data.reactions && (
                  <TrendChart title={`New reactions (from ${status.reactions.tracked_since})`} series={data.series} dataKey="new_reactions" unit="new reactions" grain={data.grain} partialKey="reactions_partial" />
                )}
              </div>
            )}
            <div style={{ ...note, marginTop: 4 }}>Faded bars are partial periods. This chart has its own time span and ignores the date filter.</div>
          </div>

          <div>
            <div style={{ fontSize: 13, fontWeight: 500, color: 'var(--text-primary)', marginBottom: 6 }}>Most discussed in this range</div>
            {data.top_articles.length === 0 ? (
              <div style={note}>No comments on synced articles in this range.</div>
            ) : (
              <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                <thead>
                  <tr><th style={head}>Article</th><th style={head}>Section</th><th style={head}>Published</th>
                    <th style={{ ...head, textAlign: 'right' }}>Comments</th><th style={{ ...head, textAlign: 'right' }}>Commenters</th></tr>
                </thead>
                <tbody>
                  {data.top_articles.map(a => (
                    <tr key={a.wp_id}>
                      <td style={cell}><a href={a.url} target="_blank" rel="noopener noreferrer">{a.title}</a></td>
                      <td style={{ ...cell, color: 'var(--text-secondary)', whiteSpace: 'nowrap' }}>{a.section || '—'}</td>
                      <td style={{ ...cell, color: 'var(--text-secondary)', whiteSpace: 'nowrap' }}>{a.published_at?.slice(0, 10)}</td>
                      <td style={num}>{a.comments.toLocaleString()}</td>
                      <td style={num}>{a.commenters.toLocaleString()}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
