import React, { useEffect, useState } from 'react';
import { api } from '../api/index.js';
import TrueValueBar from '../components/TrueValueBar.jsx';
import RangeNote from '../components/RangeNote.jsx';
import DatePresets, { resolveDates, DEFAULT_PRESET } from '../components/DatePresets.jsx';
import { ChangeBadge } from '../components/KPICard.jsx';
import { useComparisons } from '../context/ComparisonContext.jsx';
import { SUBSCRIBE_CLICKS_NOTE, NEWSLETTER_NOTE, COMMENTS_COHORT_NOTE, REACTIONS_COHORT_NOTE } from '../constants/dataReliability.js';
import Spinner from '../components/Spinner.jsx';
import { formatDuration } from '../utils/formatDuration.js';

function fmt(n) {
  if (n === null || n === undefined) return '—';
  if (n >= 1000000) return (n / 1000000).toFixed(1) + 'M';
  if (n >= 1000) return (n / 1000).toFixed(1) + 'K';
  return String(Math.round(n));
}

// Hidden from the table for now (not deleted) — we don't have a full year
// of history yet, so every YoY comparison would be against a near-empty or
// missing prior-year bucket and wouldn't mean anything. Re-add the 'YOY'
// header and the <YoY> cell below once there's enough backfilled data.
function YoY({ current, prior }) {
  if (!prior || prior === 0) return <span style={{ color: 'var(--text-muted)', fontSize: 11 }}>—</span>;
  const pct = ((current - prior) / prior) * 100;
  const isPos = pct >= 0;
  const color = isPos ? '#4caf86' : '#e05c5c';
  const sign = isPos ? '+' : '';
  return (
    <span style={{
      fontSize: 11, fontFamily: 'var(--font-mono)', fontWeight: 600,
      color, background: color + '18', padding: '2px 6px', borderRadius: 4,
    }}>
      {sign}{pct.toFixed(0)}%
    </span>
  );
}

const { from: initFrom, to: initTo } = resolveDates(DEFAULT_PRESET);

const COLS = [
  { key: 'section',                  label: 'Section' },
  { key: 'article_count',            label: 'Articles' },
  { key: 'total_true_value',         label: 'Total Content Value' },
  { key: 'avg_true_value',           label: 'Avg Content Value' },
  { key: 'total_users',              label: 'Users' },
  { key: 'total_loyal_users',        label: 'Loyal Users' },
  { key: 'total_pageviews',          label: 'Pageviews' },
  { key: 'total_subscribe_clicks',   label: 'Sub Clicks', info: SUBSCRIBE_CLICKS_NOTE },
  { key: 'total_newsletter_signups', label: 'Newsletter', info: NEWSLETTER_NOTE },
  { key: 'avg_engagement_time',      label: 'Avg Eng. Time' },
  { key: 'comments',                 label: 'Comments', info: COMMENTS_COHORT_NOTE },
  { key: 'comments_per_article',     label: 'Comments / Article', info: COMMENTS_COHORT_NOTE },
  { key: 'reactions',                label: 'Reactions', info: REACTIONS_COHORT_NOTE },
  { key: 'reactions_per_article',    label: 'Reactions / Article', info: REACTIONS_COHORT_NOTE },
  { key: 'top_article',              label: 'Top Article', sortable: false },
];

export default function Sections() {
  const { showComparisons } = useComparisons();
  const [data, setData] = useState([]);
  const [previousPeriod, setPreviousPeriod] = useState(null);
  const [previousMetricsAvailable, setPreviousMetricsAvailable] = useState(null);
  const [loading, setLoading] = useState(true);
  const [types, setTypes] = useState([]);
  const [filters, setFilters] = useState({ from: initFrom, to: initTo, type: '', preset: DEFAULT_PRESET });
  const [sort, setSort] = useState({ col: 'total_true_value', dir: 'desc' });

  const load = ({ from, to, type }) => {
    setLoading(true);
    const params = {};
    if (from) params.dateFrom = from;
    if (to) params.dateTo = to;
    if (type) params.type = type;
    api.getBySection(params)
      .then(res => { setData(res.data); setPreviousPeriod(res.previous_period); setPreviousMetricsAvailable(res.previous_metrics_available); })
      .catch(console.error)
      .finally(() => setLoading(false));
  };

  useEffect(() => {
    load({ from: initFrom, to: initTo, type: '' });
    api.getContentTypes().then(setTypes).catch(console.error);
  }, []);

  const setFilter = (key, value) => {
    const next = { ...filters, [key]: value };
    setFilters(next);
    load(next);
  };

  const maxTv = Math.max(...data.map(d => d.total_true_value || 0), 1);

  const toggleSort = (col) => {
    setSort(s => s.col === col ? { col, dir: s.dir === 'asc' ? 'desc' : 'asc' } : { col, dir: 'desc' });
  };

  const sorted = [...data].sort((a, b) => {
    let av = a[sort.col], bv = b[sort.col];
    if (sort.col === 'section') {
      return sort.dir === 'asc' ? av.localeCompare(bv) : bv.localeCompare(av);
    }
    av = av || 0; bv = bv || 0;
    return sort.dir === 'asc' ? av - bv : bv - av;
  });

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
      {/* Filter bar */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
        <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>Published:</span>
        <DatePresets
          compare="period"
          value={filters.preset}
          from={filters.from}
          to={filters.to}
          onChange={(preset, from, to) => {
            const next = { ...filters, preset, from, to };
            setFilters(next);
            load(next);
          }}
        />
        <select value={filters.type} onChange={e => setFilter('type', e.target.value)}>
          <option value="">All Types</option>
          {types.map(t => (
            <option key={t.content_type} value={t.content_type}>{t.content_type} ({t.count})</option>
          ))}
        </select>
        {!loading && (
          <span style={{ marginLeft: 'auto', fontSize: 12, color: 'var(--text-muted)' }}>
            {data.length} sections
          </span>
        )}
      </div>

      <RangeNote preset={filters.preset} from={filters.from} to={filters.to} />

      {showComparisons && previousPeriod && (
        <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: -12 }}>
          <span style={{ color: '#4caf86', fontFamily: 'var(--font-mono)', fontWeight: 600 }}>+/-%</span> badges below compare
          to the previous period: <strong style={{ color: 'var(--text-secondary)' }}>{previousPeriod.from}</strong> to{' '}
          <strong style={{ color: 'var(--text-secondary)' }}>{previousPeriod.to}</strong>
          {previousMetricsAvailable === false && (
            <> — only article counts and comments are compared: metrics are rolling 30-day figures, and snapshots from that far back aren't kept (or the range starts before Jan 1, 2026), so there's nothing valid to compare them against.</>
          )}
        </div>
      )}

      {loading ? (
        <Spinner block label="Loading…" />
      ) : (
        <div style={{ background: 'var(--bg-surface)', border: '1px solid var(--border)', borderRadius: 8, overflow: 'hidden' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse' }}>
            <thead>
              <tr style={{ borderBottom: '2px solid var(--border)', background: 'var(--bg-elevated)' }}>
                {COLS.map(col => {
                  const active = sort.col === col.key;
                  const sortable = col.sortable !== false;
                  return (
                    <th
                      key={col.key}
                      onClick={sortable ? () => toggleSort(col.key) : undefined}
                      title={col.info}
                      style={{
                        padding: '10px 12px', textAlign: 'left', fontSize: 11, fontWeight: 600,
                        color: active ? 'var(--accent-gold)' : 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.06em',
                        whiteSpace: 'nowrap', cursor: sortable ? 'pointer' : 'default', userSelect: 'none',
                      }}
                    >
                      {col.label}{col.info ? '*' : ''}{active ? (sort.dir === 'asc' ? ' ↑' : ' ↓') : ''}
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody>
              {sorted.map(row => (
                <tr key={row.section}
                  style={{ borderBottom: '1px solid var(--border-subtle)' }}
                  onMouseEnter={e => e.currentTarget.style.background = 'var(--bg-hover)'}
                  onMouseLeave={e => e.currentTarget.style.background = ''}
                >
                  <td style={{ padding: '10px 12px', fontWeight: 500, color: 'var(--text-primary)', whiteSpace: 'nowrap' }}>
                    {row.section}
                  </td>
                  <td style={{ padding: '10px 12px', fontFamily: 'var(--font-mono)', fontSize: 13, color: 'var(--text-secondary)', textAlign: 'right' }}>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 6 }}>
                      {row.article_count}
                      <ChangeBadge change={row.changes?.article_count} />
                    </div>
                  </td>
                  <td style={{ padding: '10px 12px', minWidth: 140 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <div style={{ flex: 1, height: 6, background: 'var(--bg-elevated)', borderRadius: 3 }}>
                        <div style={{
                          height: '100%', borderRadius: 3,
                          width: `${((row.total_true_value || 0) / maxTv) * 100}%`,
                          background: 'var(--accent-gold)', opacity: 0.8,
                        }} />
                      </div>
                      <span style={{ fontFamily: 'var(--font-mono)', fontSize: 12, color: 'var(--accent-gold)', minWidth: 42, textAlign: 'right' }}>
                        {row.total_true_value != null ? Math.round(row.total_true_value) : '—'}
                      </span>
                      <ChangeBadge change={row.changes?.total_true_value} />
                    </div>
                  </td>
                  <td style={{ padding: '10px 12px', fontFamily: 'var(--font-mono)', fontSize: 12, color: 'var(--text-secondary)', textAlign: 'right' }}>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 6 }}>
                      {row.avg_true_value != null ? row.avg_true_value.toFixed(1) : '—'}
                      <ChangeBadge change={row.changes?.avg_true_value} />
                    </div>
                  </td>
                  {/* YOY cell hidden along with the header above — see comment on YoY() */}
                  <td style={{ padding: '10px 12px', fontFamily: 'var(--font-mono)', fontSize: 12, color: 'var(--text-secondary)', textAlign: 'right' }}>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 6 }}>
                      {fmt(row.total_users)}
                      <ChangeBadge change={row.changes?.total_users} />
                    </div>
                  </td>
                  <td style={{ padding: '10px 12px', fontFamily: 'var(--font-mono)', fontSize: 12, color: 'var(--text-secondary)', textAlign: 'right' }}>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 6 }}>
                      {fmt(row.total_loyal_users)}
                      <ChangeBadge change={row.changes?.total_loyal_users} />
                    </div>
                  </td>
                  <td style={{ padding: '10px 12px', fontFamily: 'var(--font-mono)', fontSize: 12, color: 'var(--text-secondary)', textAlign: 'right' }}>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 6 }}>
                      {fmt(row.total_pageviews)}
                      <ChangeBadge change={row.changes?.total_pageviews} />
                    </div>
                  </td>
                  <td style={{ padding: '10px 12px', fontFamily: 'var(--font-mono)', fontSize: 12, color: 'var(--text-secondary)', textAlign: 'right' }}>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 6 }}>
                      {fmt(row.total_subscribe_clicks)}
                      <ChangeBadge change={row.changes?.total_subscribe_clicks} />
                    </div>
                  </td>
                  <td style={{ padding: '10px 12px', fontFamily: 'var(--font-mono)', fontSize: 12, color: 'var(--text-secondary)', textAlign: 'right' }}>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 6 }}>
                      {fmt(row.total_newsletter_signups)}
                      <ChangeBadge change={row.changes?.total_newsletter_signups} />
                    </div>
                  </td>
                  <td style={{ padding: '10px 12px', fontFamily: 'var(--font-mono)', fontSize: 12, color: 'var(--text-secondary)', textAlign: 'right', whiteSpace: 'nowrap' }}>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 6 }}>
                      {formatDuration(row.avg_engagement_time)}
                      <ChangeBadge change={row.changes?.avg_engagement_time} />
                    </div>
                  </td>
                  <td style={{ padding: '10px 12px', fontFamily: 'var(--font-mono)', fontSize: 12, color: 'var(--text-secondary)', textAlign: 'right' }}>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 6 }}>
                      {fmt(row.comments)}
                      <ChangeBadge change={row.changes?.comments} />
                    </div>
                  </td>
                  <td style={{ padding: '10px 12px', fontFamily: 'var(--font-mono)', fontSize: 12, color: 'var(--text-secondary)', textAlign: 'right' }}>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 6 }}>
                      {row.comments_per_article != null ? row.comments_per_article.toFixed(2) : '—'}
                      <ChangeBadge change={row.changes?.comments_per_article} />
                    </div>
                  </td>
                  <td style={{ padding: '10px 12px', fontFamily: 'var(--font-mono)', fontSize: 12, color: 'var(--text-secondary)', textAlign: 'right' }}>
                    {fmt(row.reactions)}
                  </td>
                  <td style={{ padding: '10px 12px', fontFamily: 'var(--font-mono)', fontSize: 12, color: 'var(--text-secondary)', textAlign: 'right' }}>
                    {row.reactions_per_article != null ? row.reactions_per_article.toFixed(2) : '—'}
                  </td>
                  <td style={{ padding: '10px 12px', maxWidth: 260 }}>
                    {row.top_article ? (
                      <div>
                        <a href={row.top_article.url} target="_blank" rel="noopener noreferrer"
                          style={{ fontSize: 12, color: 'var(--accent-gold)', display: 'block', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {row.top_article.title}
                        </a>
                        <span style={{ fontSize: 11, color: 'var(--text-muted)', fontFamily: 'var(--font-mono)' }}>
                          TV {row.top_article.true_value?.toFixed(1)}
                        </span>
                      </div>
                    ) : '—'}
                  </td>
                </tr>
              ))}
              {data.length === 0 && (
                <tr>
                  <td colSpan={15} style={{ padding: 40, textAlign: 'center', color: 'var(--text-muted)' }}>
                    No section data found
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
