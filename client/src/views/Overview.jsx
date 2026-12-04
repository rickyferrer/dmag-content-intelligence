import React, { useEffect, useState } from 'react';
import {
  BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip,
  ResponsiveContainer,
} from 'recharts';
import { api } from '../api/index.js';
import KPICard from '../components/KPICard.jsx';
import MetricTrendPanel from '../components/MetricTrendPanel.jsx';
import ScatterPlot from '../components/ScatterPlot.jsx';
import EngagementPanel from '../components/EngagementPanel.jsx';
import { NEED_META } from '../components/NeedBadge.jsx';
import { readableInk } from '../constants/palette.js';
import DatePresets, { resolveDates, DEFAULT_PRESET } from '../components/DatePresets.jsx';
import { useComparisons } from '../context/ComparisonContext.jsx';
import Spinner from '../components/Spinner.jsx';

function fmt(n) {
  if (n === null || n === undefined) return '—';
  if (n >= 1000000) return (n / 1000000).toFixed(1) + 'M';
  if (n >= 1000) return (n / 1000).toFixed(1) + 'K';
  return String(Math.round(n));
}

const NeedTooltip = ({ active, payload }) => {
  if (!active || !payload?.length) return null;
  const d = payload[0]?.payload;
  const meta = NEED_META[d?.user_need] || { label: d?.user_need };
  return (
    <div style={{ background: 'var(--bg-elevated)', border: '1px solid var(--border)', borderRadius: 6, padding: '8px 12px', fontSize: 12 }}>
      <div style={{ color: readableInk(meta.color), fontWeight: 600 }}>{meta.label}</div>
      <div style={{ color: 'var(--text-secondary)' }}>Total Content Value: <b style={{ color: 'var(--accent-gold)' }}>{Math.round(d.total_true_value)}</b></div>
      <div style={{ color: 'var(--text-secondary)' }}>Articles: <b style={{ color: 'var(--text-primary)' }}>{d.article_count}</b></div>
    </div>
  );
};

const { from: initFrom, to: initTo } = resolveDates(DEFAULT_PRESET);

export default function Overview() {
  const { showComparisons } = useComparisons();
  const [summary, setSummary] = useState(null);
  const [byNeed, setByNeed] = useState([]);
  const [scatter, setScatter] = useState([]);
  const [loading, setLoading] = useState(true);
  const [trendMetric, setTrendMetric] = useState(null); // which card's trend panel is open
  const [types, setTypes] = useState([]);
  const [sections, setSections] = useState([]);
  const [filters, setFilters] = useState({ from: initFrom, to: initTo, section: '', type: '', userNeed: '', preset: DEFAULT_PRESET });

  const load = ({ from, to, section, type, userNeed }) => {
    setLoading(true);
    const params = {};
    if (from) params.dateFrom = from;
    if (to) params.dateTo = to;
    if (section) params.section = section;
    if (type) params.type = type;
    if (userNeed) params.userNeed = userNeed;
    // Content by User Need always shows the full breakdown across all
    // needs — the userNeed filter would otherwise collapse it to a single
    // bar, which defeats the point of a by-need comparison chart.
    const byNeedParams = { ...params };
    delete byNeedParams.userNeed;
    Promise.all([
      api.getSummary(params),
      api.getByNeed(byNeedParams),
      api.getScatter(params),
    ]).then(([s, bn, sc]) => {
      setSummary(s);
      setByNeed(bn);
      setScatter(sc);
    }).catch(console.error).finally(() => setLoading(false));
  };

  useEffect(() => {
    load({ from: initFrom, to: initTo, section: '', type: '', userNeed: '' });
    api.getContentTypes().then(setTypes).catch(console.error);
    api.getTaxonomies().then(t => setSections(t.sections || [])).catch(console.error);
  }, []);

  const setFilter = (key, value) => {
    const next = { ...filters, [key]: value };
    setFilters(next);
    load(next);
  };

  const barData = byNeed.map(d => ({
    ...d,
    name: NEED_META[d.user_need]?.label || d.user_need,
    fill: NEED_META[d.user_need]?.color || '#888',
  }));

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 28 }}>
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

        <select value={filters.section} onChange={e => setFilter('section', e.target.value)}>
          <option value="">All Sections</option>
          {sections.slice(0, 50).map(s => (
            <option key={s.section} value={s.section}>{s.section} ({s.count})</option>
          ))}
        </select>

        <select value={filters.type} onChange={e => setFilter('type', e.target.value)}>
          <option value="">All Types</option>
          {types.map(t => (
            <option key={t.content_type} value={t.content_type}>{t.content_type} ({t.count})</option>
          ))}
        </select>

        <select value={filters.userNeed} onChange={e => setFilter('userNeed', e.target.value)}>
          <option value="">All User Needs</option>
          {Object.entries(NEED_META).map(([key, meta]) => (
            <option key={key} value={key}>{meta.label}</option>
          ))}
        </select>

        {loading && <span style={{ fontSize: 12, color: 'var(--text-muted)' }}><Spinner label="Loading…" /></span>}
      </div>

      {/* Comparison caption — the % badges below are relative to this window,
          which is otherwise invisible. Only appears when the current date
          filter actually resolves to a concrete range ("All time" has no
          meaningful "previous period" to compare against). */}
      {showComparisons && summary?.previous_period && (
        <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: -12 }}>
          <span style={{ color: '#4caf86', fontFamily: 'var(--font-mono)', fontWeight: 600 }}>+/-%</span> badges below compare
          to the previous period: <strong style={{ color: 'var(--text-secondary)' }}>{summary.previous_period.from}</strong> to{' '}
          <strong style={{ color: 'var(--text-secondary)' }}>{summary.previous_period.to}</strong>
        </div>
      )}

      {/* KPI Cards */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(8, minmax(0, 1fr))', gap: 16 }}>
        <KPICard
          label="Total Content Items"
          onClick={() => setTrendMetric('total_content')}
          value={fmt(summary?.total_content)}
          sub="WordPress-synced content, current filters"
        />
        <KPICard
          label="Avg Content Value"
          onClick={() => setTrendMetric('avg_true_value')}
          value={summary?.avg_true_value != null ? Math.round(summary.avg_true_value).toString() : '—'}
          gold
          change={summary?.changes?.avg_true_value}
          sub="This app's own composite score, not from GA4/Marfeel"
        />
        <KPICard
          label="Total Users"
          onClick={() => setTrendMetric('total_users')}
          value={fmt(summary?.total_users)}
          change={summary?.changes?.total_users}
          sub="Live Google Analytics (GA4) query"
        />
        <KPICard
          label="Loyal Users"
          onClick={() => setTrendMetric('loyal_users')}
          value={fmt(summary?.total_loyal_users)}
          change={summary?.changes?.total_loyal_users}
          sub="GA4's '3 or more sessions, last 30 days' audience"
        />
        <KPICard
          label="In-Market %"
          onClick={() => setTrendMetric('inmarket_pct')}
          value={summary?.inmarket_pct != null ? summary.inmarket_pct.toFixed(1) + '%' : '—'}
          change={summary?.changes?.inmarket_pct}
          sub="Share of readers in the DFW area, from GA4 geo data"
        />
        <KPICard
          label="Subscribe Clicks"
          onClick={() => setTrendMetric('subscribe_clicks')}
          value={fmt(summary?.total_subscribe_clicks)}
          change={summary?.changes?.total_subscribe_clicks}
          sub="GA4 'subscribe_click' events, backfill + live"
        />
        <KPICard
          label="Newsletter Signups"
          onClick={() => setTrendMetric('newsletter_signups')}
          value={fmt(summary?.total_newsletter_signups)}
          change={summary?.changes?.total_newsletter_signups}
          sub="Marfeel events — tracking began Jul 20, 2026"
        />
        <KPICard
          label="Ad Revenue (30d)"
          onClick={() => setTrendMetric('ad_revenue')}
          value={summary?.total_ad_revenue != null ? '$' + summary.total_ad_revenue.toFixed(0) : '—'}
          change={summary?.changes?.total_ad_revenue}
          sub="Potential value — ad impressions × $10 CPM, not real revenue"
        />
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 24 }}>
        {/* Content by User Need */}
        <div style={{ background: 'var(--bg-surface)', border: '1px solid var(--border)', borderRadius: 8, padding: 20 }}>
          <h3 style={{ fontFamily: 'var(--font-display)', fontSize: 16, marginBottom: 16, color: 'var(--text-primary)' }}>
            Content by User Need
          </h3>
          <ResponsiveContainer width="100%" height={320}>
            <BarChart data={barData} layout="vertical" margin={{ left: 10, right: 20 }}>
              <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" horizontal={false} />
              <XAxis type="number" tick={{ fill: 'var(--text-secondary)', fontSize: 11 }} stroke="var(--border)" />
              <YAxis dataKey="name" type="category" width={90} interval={0} tick={{ fill: 'var(--text-secondary)', fontSize: 11 }} stroke="var(--border)" />
              <Tooltip content={<NeedTooltip />} />
              <Bar dataKey="total_true_value" radius={[0, 3, 3, 0]} isAnimationActive={false}>
                {barData.map((d, i) => (
                  <React.Fragment key={i}>
                    <rect fill={d.fill} fillOpacity={0.9} />
                  </React.Fragment>
                ))}
              </Bar>
            </BarChart>
          </ResponsiveContainer>
        </div>

        {/* Scatter Plot */}
        <div style={{ background: 'var(--bg-surface)', border: '1px solid var(--border)', borderRadius: 8, padding: 20 }}>
          <h3 style={{ fontFamily: 'var(--font-display)', fontSize: 16, marginBottom: 4, color: 'var(--text-primary)' }}>
            Output vs. Content Value
          </h3>
          <p style={{ fontSize: 11, color: 'var(--text-muted)', marginBottom: 12 }}>
            X = articles published · Y = avg Content Value · bubble size = total pageviews
          </p>
          <ScatterPlot data={scatter} />
        </div>
      </div>

      <EngagementPanel filters={filters} />

      {trendMetric && (
        <MetricTrendPanel
          metric={trendMetric}
          filters={{
            section: filters.section, type: filters.type, userNeed: filters.userNeed,
            // Length of the card's "Published" window, so Avg Content Value's trend
            // measures the same set of articles the card does (none = All time).
            windowDays: filters.from && filters.to
              ? Math.round((new Date(filters.to) - new Date(filters.from)) / 86400000) + 1
              : null,
          }}
          onClose={() => setTrendMetric(null)}
        />
      )}
    </div>
  );
}
