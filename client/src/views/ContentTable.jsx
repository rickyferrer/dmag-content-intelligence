import React, { useEffect, useState, useCallback, useRef } from 'react';
import { api } from '../api/index.js';
import NeedBadge from '../components/NeedBadge.jsx';
import TrueValueBar from '../components/TrueValueBar.jsx';
import DatePresets, { resolveDates, DEFAULT_PRESET } from '../components/DatePresets.jsx';
import SearchableSelect from '../components/SearchableSelect.jsx';
import { ChangeBadge } from '../components/KPICard.jsx';
import { useComparisons } from '../context/ComparisonContext.jsx';
import { SUBSCRIBE_CLICKS_NOTE, NEWSLETTER_NOTE, COMMENTS_NOTE, REACTIONS_NOTE } from '../constants/dataReliability.js';
import Spinner from '../components/Spinner.jsx';
import { formatDuration } from '../utils/formatDuration.js';

const PUB_DISPLAY = { 'd-magazine': 'D Magazine', 'd-home': 'D Home', 'd-ceo': 'D CEO', 'd-weddings': 'D Weddings' };

// Maps column header label → API sort key
const COLUMNS = [
  { label: 'Title',         key: 'title' },
  { label: 'Type',          key: 'type' },
  { label: 'Section',       key: 'section' },
  { label: 'Published',     key: 'published_at' },
  { label: 'User Need',     key: 'need' },
  { label: 'Lifetime Value', key: 'lifetime_value', info: "Everything this article has earned since Jan 1, 2026 — distinct readers, loyal readers, engagement, plus every Sub Click and Newsletter signup — not just the last ~30 days. Still 0-100 per article; a magazine issue's total (Publications) is the sum of its articles, so it can pass 100. Sections/Writers/User Needs show a different, rolling-30-day Content Value on purpose, so those stay a read on CURRENT performance." },
  { label: 'Users',         key: 'users' },
  { label: 'Loyal Users',   key: 'loyal_users' },
  { label: 'In-Market %',   key: 'inmarket' },
  { label: 'Sub Clicks',    key: 'subscribe_clicks', info: SUBSCRIBE_CLICKS_NOTE },
  { label: 'Newsletter',    key: 'newsletter', info: NEWSLETTER_NOTE },
  { label: 'Eng. Time',     key: 'engagement' },
  { label: 'Comments',      key: 'comments', info: COMMENTS_NOTE },
  { label: 'Reactions',     key: 'reactions', info: REACTIONS_NOTE },
];

// Only meaningful for video posts (Cloudflare Stream), so it's added to the
// table only while the Type filter is set to "video".
const VIDEO_COLUMNS = [
  { label: 'Video Min.', key: 'video_minutes', info: 'Lifetime minutes viewed in Cloudflare Stream, across every day synced.' },
  { label: 'Min / PV', key: 'video_min_per_pv', info: 'Minutes watched per pageview: Cloudflare minutes viewed (last 30 days) ÷ GA4 pageviews (last 30 days).' },
];

const DEVICE_OPTIONS = [
  { value: 'mobile', label: 'Mobile' },
  { value: 'desktop', label: 'Desktop' },
  { value: 'tablet', label: 'Tablet' },
];

const USER_NEEDS = [
  'update_me', 'educate_me', 'give_perspective', 'divert_me',
  'inspire_me', 'help_me', 'connect_me', 'keep_me_engaged',
];

function fmt(n) {
  if (n === null || n === undefined) return '—';
  if (n >= 1000000) return (n / 1000000).toFixed(1) + 'M';
  if (n >= 1000) return (n / 1000).toFixed(1) + 'K';
  return String(Math.round(n));
}

function SortArrow({ col, sortBy, order }) {
  if (sortBy !== col) {
    return <span style={{ opacity: 0.25, marginLeft: 4, fontSize: 10 }}>↕</span>;
  }
  return <span style={{ marginLeft: 4, fontSize: 10, color: 'var(--accent-gold)' }}>
    {order === 'desc' ? '↓' : '↑'}
  </span>;
}

const { from: initFrom, to: initTo } = resolveDates(DEFAULT_PRESET);

// Keep in sync with ARCHIVE_MIN_USERS in server/routes/content.js.
const ARCHIVE_MIN_USERS = 500;

export default function ContentTable({ onSelect }) {
  const { showComparisons } = useComparisons();
  const [rows, setRows] = useState([]);
  const [pagination, setPagination] = useState({ page: 1, total: 0, pages: 1 });
  const [summary, setSummary] = useState(null);
  const [loading, setLoading] = useState(false);
  const [types, setTypes] = useState([]);
  const [taxonomies, setTaxonomies] = useState({ sections: [], categories: [], tags: [], nlpCategories: [], voices: [] });
  const [writers, setWriters] = useState([]);

  const [issues, setIssues] = useState([]);
  const [filters, setFilters] = useState({
    type: '', section: '', category: '', nlpCategory: '', tag: '', need: '', writer: '', issue: '', search: '', voice: '', device: '', needConfidence: '',
    datePreset: DEFAULT_PRESET, dateFrom: initFrom, dateTo: initTo,
    includeTrending: '1',
    sortBy: 'lifetime_value', order: 'desc', page: 1, limit: 50,
  });
  const [searchInput, setSearchInput] = useState('');
  const [metricsWindow, setMetricsWindow] = useState(null); // {from,to} when the columns cover the selected range
  const [engagement, setEngagement] = useState(null); // how far the synced Disqus comments reach

  const filterRef = useRef(filters);
  filterRef.current = filters;

  const requestIdRef = useRef(0);

  const load = useCallback((f) => {
    setLoading(true);
    const requestId = ++requestIdRef.current;
    const params = Object.fromEntries(Object.entries(f).filter(([, v]) => v !== ''));
    api.getContent(params)
      .then(res => {
        // A newer request may have resolved first; ignore stale responses so
        // they don't clobber the latest filter/sort with outdated rows.
        if (requestId !== requestIdRef.current) return;
        setRows(res.data);
        setPagination(res.pagination);
        setMetricsWindow(res.metrics_window || null);
        setEngagement(res.engagement || null);
      })
      .catch(console.error)
      .finally(() => {
        if (requestId === requestIdRef.current) setLoading(false);
      });
    // Summary totals for the same filters — independent of pagination/sort,
    // so a stale response here can't clobber a newer one out of order either.
    api.getContentSummary(params)
      .then(res => { if (requestId === requestIdRef.current) setSummary(res); })
      .catch(console.error);
  }, []);

  useEffect(() => {
    load(filters);
    api.getContentTypes().then(setTypes).catch(console.error);
    api.getTaxonomies().then(setTaxonomies).catch(console.error);
    api.getWriters().then(setWriters).catch(console.error);
    api.getByIssue().then(setIssues).catch(console.error);
  }, []);

  const setFilter = (key, value) => {
    const next = { ...filterRef.current, [key]: value, page: 1 };
    setFilters(next);
    load(next);
  };

  // Debounce the title/URL search input so we're not firing a request on
  // every keystroke.
  useEffect(() => {
    const t = setTimeout(() => {
      if (searchInput !== filterRef.current.search) {
        setFilter('search', searchInput);
      }
    }, 350);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchInput]);

  const clearFilter = (key) => {
    if (key === 'search') setSearchInput('');
    setFilter(key, '');
  };

  const clearAll = () => {
    setSearchInput('');
    const next = {
      ...filterRef.current,
      type: '', section: '', category: '', nlpCategory: '', tag: '', need: '', writer: '', issue: '', search: '', voice: '', needConfidence: '',
      datePreset: DEFAULT_PRESET, dateFrom: initFrom, dateTo: initTo,
      includeTrending: '1',
      page: 1,
    };
    setFilters(next);
    load(next);
  };

  const handleHeaderClick = (colKey) => {
    const cur = filterRef.current;
    // Clicking the active sort column toggles direction; clicking a new column defaults to desc
    const newOrder = cur.sortBy === colKey && cur.order === 'desc' ? 'asc' : 'desc';
    const next = { ...cur, sortBy: colKey, order: newOrder, page: 1 };
    setFilters(next);
    load(next);
  };

  const setPage = (p) => {
    const next = { ...filterRef.current, page: p };
    setFilters(next);
    load(next);
  };

  const thStyle = (colKey) => ({
    padding: '10px 12px',
    textAlign: colKey === 'title' ? 'left' : 'left',
    fontSize: 11,
    fontWeight: 600,
    color: filters.sortBy === colKey ? 'var(--accent-gold)' : 'var(--text-muted)',
    textTransform: 'uppercase',
    letterSpacing: '0.06em',
    whiteSpace: 'nowrap',
    cursor: 'pointer',
    userSelect: 'none',
    transition: 'color 0.1s',
  });

  const showVideoColumn = filters.type === 'video';
  const columns = showVideoColumn ? [...COLUMNS, ...VIDEO_COLUMNS] : COLUMNS;
  const typeOptions = types.map(t => ({ value: t.content_type, label: `${t.content_type} (${t.count})` }));
  const sectionOptions = taxonomies.sections.slice(0, 50).map(s => ({ value: s.section, label: `${s.section} (${s.count})` }));
  const categoryOptions = taxonomies.categories.slice(0, 100).map(c => ({ value: c.slug, label: `${c.name} (${c.count})` }));
  const nlpCategoryOptions = taxonomies.nlpCategories.map(c => ({ value: c.path, label: `${c.label} (${c.count})` }));
  const voiceOptions = taxonomies.voices.map(v => ({ value: v.voice, label: `${v.label} (${v.count})` }));
  const tagOptions = taxonomies.tags.map(t => ({ value: t.slug, label: `${t.name} (${t.count})` }));
  const CONFIDENCE_OPTIONS = [{ value: 'low', label: 'Low confidence' }];
  const needOptions = USER_NEEDS.map(n => ({ value: n, label: n.replace(/_/g, ' ') }));
  const writerOptions = writers.map(w => ({ value: w.writer, label: `${w.writer} (${w.count})` }));
  const issueOptions = issues.map(i => ({
    value: `${i.publication}/${i.year}/${i.month}`,
    label: `${PUB_DISPLAY[i.publication] || i.publication} — ${i.month.charAt(0).toUpperCase() + i.month.slice(1)} ${i.year}`,
  }));

  // Active-filter chips — everything except sort/page/limit, which aren't "filters"
  const activeFilters = [];
  if (filters.search) activeFilters.push({ key: 'search', label: `Search: "${filters.search}"` });
  if (filters.type) activeFilters.push({ key: 'type', label: `Type: ${filters.type}` });
  if (filters.section) activeFilters.push({ key: 'section', label: `Section: ${filters.section}` });
  if (filters.category) {
    const cat = taxonomies.categories.find(c => c.slug === filters.category);
    activeFilters.push({ key: 'category', label: `Category: ${cat?.name || filters.category}` });
  }
  if (filters.nlpCategory) {
    const topic = taxonomies.nlpCategories.find(c => c.path === filters.nlpCategory);
    activeFilters.push({ key: 'nlpCategory', label: `Topic: ${topic?.label || filters.nlpCategory}` });
  }
  if (filters.tag) {
    const tag = taxonomies.tags.find(t => t.slug === filters.tag);
    activeFilters.push({ key: 'tag', label: `Tag: ${tag?.name || filters.tag}` });
  }
  if (filters.need) activeFilters.push({ key: 'need', label: `Need: ${filters.need.replace(/_/g, ' ')}` });
  if (filters.needConfidence) activeFilters.push({ key: 'needConfidence', label: 'Low-confidence labels' });
  if (filters.voice) {
    const v = taxonomies.voices.find(x => x.voice === filters.voice);
    activeFilters.push({ key: 'voice', label: `Voice: ${v?.label || filters.voice}` });
  }
  if (filters.writer) activeFilters.push({ key: 'writer', label: `Writer: ${filters.writer}` });
  if (filters.device) activeFilters.push({ key: 'device', label: `Device: ${filters.device.charAt(0).toUpperCase() + filters.device.slice(1)}` });
  if (filters.issue) {
    const opt = issueOptions.find(o => o.value === filters.issue);
    activeFilters.push({ key: 'issue', label: `Issue: ${opt?.label || filters.issue}` });
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      {/* Filter bar */}
      <div style={{
        display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'flex-start',
        background: 'var(--bg-surface)', border: '1px solid var(--border)',
        borderRadius: 8, padding: 12,
      }}>
        <input
          type="text"
          value={searchInput}
          onChange={e => setSearchInput(e.target.value)}
          placeholder="Search title or URL…"
          style={{
            padding: '6px 10px', fontSize: 13, minWidth: 200,
            border: `1px solid ${filters.search ? 'var(--accent-gold)' : 'var(--border)'}`,
            borderRadius: 4, background: 'var(--bg-surface)', color: 'var(--text-primary)',
          }}
        />

        <SearchableSelect value={filters.type} onChange={v => setFilter('type', v)} options={typeOptions} placeholder="All Types" />
        <SearchableSelect value={filters.section} onChange={v => setFilter('section', v)} options={sectionOptions} placeholder="All Sections" />
        <SearchableSelect value={filters.category} onChange={v => setFilter('category', v)} options={categoryOptions} placeholder="All Categories" />
        {taxonomies.nlpCategories.length > 0 && (
          <span title="Topic — Google Natural Language content category, distinct from the WordPress Category filter">
            <SearchableSelect value={filters.nlpCategory} onChange={v => setFilter('nlpCategory', v)} options={nlpCategoryOptions} placeholder="All Topics" />
          </span>
        )}
        <SearchableSelect value={filters.tag} onChange={v => setFilter('tag', v)} options={tagOptions} placeholder="All Tags" minWidth={160} />
        <SearchableSelect value={filters.need} onChange={v => setFilter('need', v)} options={needOptions} placeholder="All User Needs" />
        <span title="User-need labels the classifier wasn't sure about — open one to review it or re-classify">
          <SearchableSelect value={filters.needConfidence} onChange={v => setFilter('needConfidence', v)} options={CONFIDENCE_OPTIONS} placeholder="Any Confidence" minWidth={160} />
        </span>
        {taxonomies.voices.length > 0 && (
          <span title="Voice — the tone/register of a piece (e.g. Witty, Snarky, Insider); an article can carry several">
            <SearchableSelect value={filters.voice} onChange={v => setFilter('voice', v)} options={voiceOptions} placeholder="All Voices" />
          </span>
        )}
        <SearchableSelect value={filters.writer} onChange={v => setFilter('writer', v)} options={writerOptions} placeholder="All Writers" minWidth={180} />
        <span title="Device — GA4 traffic from this device category only (last 30 days)">
          <SearchableSelect value={filters.device} onChange={v => setFilter('device', v)} options={DEVICE_OPTIONS} placeholder="All Devices" minWidth={150} />
        </span>
        {issues.length > 0 && (
          <SearchableSelect value={filters.issue} onChange={v => setFilter('issue', v)} options={issueOptions} placeholder="All Issues" minWidth={190} />
        )}

        <DatePresets
          compare="period"
          value={filters.datePreset}
          from={filters.dateFrom}
          to={filters.dateTo}
          onChange={(datePreset, dateFrom, dateTo) => {
            const next = { ...filterRef.current, datePreset, dateFrom, dateTo, page: 1 };
            setFilters(next);
            load(next);
          }}
        />

        {filters.dateFrom && (
          <label
            title={`The date filter matches the publish date. With this on, older articles that are drawing ${ARCHIVE_MIN_USERS}+ users right now (GA4, last 30 days) are listed too — e.g. an archive piece that goes viral. Totals above the table still count only articles published in the range.`}
            style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--text-secondary)', cursor: 'pointer', height: 30 }}
          >
            <input
              type="checkbox"
              checked={filters.includeTrending === '1'}
              onChange={e => setFilter('includeTrending', e.target.checked ? '1' : '0')}
            />
            Include older articles getting traffic
          </label>
        )}

        <div style={{ marginLeft: 'auto', color: 'var(--text-muted)', fontSize: 12, display: 'flex', alignItems: 'center', height: 30 }}>
          {loading ? <Spinner label="Loading…" /> : `${pagination.total.toLocaleString()} items`}
        </div>
      </div>

      {/* Active filter chips */}
      {activeFilters.length > 0 && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
          {activeFilters.map(f => (
            <span key={f.key} style={{
              display: 'inline-flex', alignItems: 'center', gap: 6,
              fontSize: 12, color: 'var(--accent-gold)', background: 'var(--accent-gold-bg)',
              border: '1px solid var(--accent-gold)', borderRadius: 20, padding: '3px 6px 3px 10px',
            }}>
              {f.label}
              <button
                onClick={() => clearFilter(f.key)}
                aria-label={`Remove ${f.key} filter`}
                style={{
                  border: 'none', background: 'transparent', color: 'inherit',
                  cursor: 'pointer', fontSize: 13, lineHeight: 1, padding: '2px 4px',
                }}
              >
                ×
              </button>
            </span>
          ))}
          <button
            onClick={clearAll}
            style={{
              fontSize: 12, color: 'var(--text-muted)', background: 'transparent',
              border: 'none', textDecoration: 'underline', cursor: 'pointer', padding: '3px 4px',
            }}
          >
            Clear all
          </button>
        </div>
      )}

      {/* Summary totals — the filtered set as a whole, not per-row (a
          per-article "vs. previous period" badge wouldn't mean anything for
          a single piece of content). */}
      {summary && (
        <div style={{
          display: 'flex', flexWrap: 'wrap', gap: 24, alignItems: 'center',
          background: 'var(--bg-surface)', border: '1px solid var(--border)',
          borderRadius: 8, padding: '12px 16px',
        }}>
          <div style={{ display: 'flex', alignItems: 'baseline', gap: 8 }}>
            <span style={{ fontSize: 11, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.06em' }}>Articles</span>
            <span style={{ fontFamily: 'var(--font-mono)', fontSize: 14, color: 'var(--text-primary)' }}>{summary.article_count.toLocaleString()}</span>
            <ChangeBadge change={summary.changes?.article_count} />
          </div>
          <div style={{ display: 'flex', alignItems: 'baseline', gap: 8 }}>
            <span style={{ fontSize: 11, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.06em' }}>Total Content Value</span>
            <span style={{ fontFamily: 'var(--font-mono)', fontSize: 14, color: 'var(--accent-gold)' }}>{Math.round(summary.total_lifetime_value).toLocaleString()}</span>
            <ChangeBadge change={summary.changes?.total_lifetime_value} />
          </div>
          <div style={{ display: 'flex', alignItems: 'baseline', gap: 8 }}>
            <span style={{ fontSize: 11, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.06em' }}>Avg Content Value</span>
            <span style={{ fontFamily: 'var(--font-mono)', fontSize: 14, color: 'var(--text-primary)' }}>{summary.avg_lifetime_value.toFixed(1)}</span>
            <ChangeBadge change={summary.changes?.avg_lifetime_value} />
          </div>
          {summary.comments != null && (
            <div style={{ display: 'flex', alignItems: 'baseline', gap: 8 }}
              title="Comments posted in the selected date range on the articles published in it (every comment on All time). Overview's total also counts comments on older articles.">
              <span style={{ fontSize: 11, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.06em' }}>Comments</span>
              <span style={{ fontFamily: 'var(--font-mono)', fontSize: 14, color: 'var(--text-primary)' }}>{summary.comments.toLocaleString()}</span>
              <ChangeBadge change={summary.comments_change} />
            </div>
          )}
          {summary.reactions != null && (
            <div style={{ display: 'flex', alignItems: 'baseline', gap: 8 }}
              title="All-time Disqus emoji votes on the articles published in the selected range, as of the last reading.">
              <span style={{ fontSize: 11, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.06em' }}>Reactions</span>
              <span style={{ fontFamily: 'var(--font-mono)', fontSize: 14, color: 'var(--text-primary)' }}>{summary.reactions.toLocaleString()}</span>
            </div>
          )}
          {showComparisons && summary.previous_period && (
            <div style={{ marginLeft: 'auto', fontSize: 11, color: 'var(--text-muted)' }}>
              vs. previous period: <strong style={{ color: 'var(--text-secondary)' }}>{summary.previous_period.from}</strong> to{' '}
              <strong style={{ color: 'var(--text-secondary)' }}>{summary.previous_period.to}</strong>
            </div>
          )}
        </div>
      )}

      <div style={{ marginBottom: 12, fontSize: 12, color: 'var(--text-muted)' }}>
        {metricsWindow
          ? <>Users, Loyal Users, In-Market %, Sub Clicks, Newsletter and Eng. Time cover <strong style={{ color: 'var(--text-secondary)' }}>{metricsWindow.from}</strong> to <strong style={{ color: 'var(--text-secondary)' }}>{metricsWindow.to}</strong>, matching the date range. Lifetime Value stays whole-life.</>
          : <>Users, Loyal Users, In-Market % and Eng. Time cover the last 30 days; Sub Clicks and Newsletter follow the date range. Lifetime Value stays whole-life.</>}
      </div>

      {engagement?.has_data && engagement.partial_range && engagement.covered_from && (
        <div style={{ marginBottom: 12, fontSize: 12, color: 'var(--text-muted)' }}>
          Comments are synced from {engagement.covered_from}; earlier ones aren't counted.
        </div>
      )}

      {engagement?.reactions?.has_data && engagement.reactions.threads_read < engagement.reactions.threads && (
        <div style={{ marginBottom: 12, fontSize: 12, color: 'var(--text-muted)' }}>
          Reactions have been read for {engagement.reactions.threads_read.toLocaleString()} of {engagement.reactions.threads.toLocaleString()} article threads so far, newest first. — means not read yet.
        </div>
      )}

      {filters.device && (
        <div style={{ marginBottom: 12, fontSize: 12, color: 'var(--text-muted)' }}>
          Users, Loyal Users, In-Market %, Sub Clicks and Eng. Time show {filters.device}-only GA4 figures for the last 30 days
          (Sub Clicks is 30-day only here, not lifetime). Lifetime Value, Newsletter and video figures aren't split by device and stay overall.
        </div>
      )}

      {/* Table */}
      <div style={{ background: 'var(--bg-surface)', border: '1px solid var(--border)', borderRadius: 8, overflow: 'hidden' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <thead>
            <tr style={{ borderBottom: '2px solid var(--border)', background: 'var(--bg-elevated)' }}>
              {columns.map(col => (
                <th
                  key={col.key}
                  style={thStyle(col.key)}
                  onClick={() => handleHeaderClick(col.key)}
                  title={col.info ? `${col.info} (click to sort)` : `Sort by ${col.label}`}
                >
                  {col.label}
                  <SortArrow col={col.key} sortBy={filters.sortBy} order={filters.order} />
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr
                key={row.wp_id}
                onClick={() => onSelect?.(row.wp_id)}
                style={{
                  borderBottom: '1px solid var(--border-subtle)',
                  cursor: 'pointer',
                  transition: 'background 0.1s',
                }}
                onMouseEnter={e => e.currentTarget.style.background = 'var(--bg-hover)'}
                onMouseLeave={e => e.currentTarget.style.background = ''}
              >
                <td style={{ padding: '9px 12px', maxWidth: 300 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    {row.cover_image_url ? (
                      <img src={row.cover_image_url} alt=""
                        style={{ width: 32, height: 32, objectFit: 'cover', borderRadius: 4, flexShrink: 0, border: '1px solid var(--border)' }}
                      />
                    ) : (
                      <div style={{ width: 32, height: 32, borderRadius: 4, background: 'var(--bg-elevated)', flexShrink: 0, border: '1px solid var(--border)' }} />
                    )}
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontSize: 13, color: 'var(--text-primary)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                        {row.title}
                      </div>
                      {(row.writer || row.author) && <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>{row.writer || row.author}</div>}
                    </div>
                  </div>
                </td>
                <td style={{ padding: '9px 12px', fontSize: 11, color: 'var(--text-secondary)', whiteSpace: 'nowrap' }}>{row.content_type}</td>
                <td style={{ padding: '9px 12px', fontSize: 11, color: 'var(--text-secondary)', whiteSpace: 'nowrap' }}>{row.section || '—'}</td>
                <td style={{ padding: '9px 12px', fontSize: 11, fontFamily: 'var(--font-mono)', color: 'var(--text-secondary)', whiteSpace: 'nowrap' }}>
                  {row.published_at ? row.published_at.slice(0, 10) : '—'}
                </td>
                <td style={{ padding: '9px 12px' }}>
                  <NeedBadge need={row.user_need} confidence={row.user_need_confidence} />
                </td>
                <td style={{ padding: '9px 12px', minWidth: 120 }}>
                  <TrueValueBar value={row.lifetime_value} max={100} />
                </td>
                <td style={{ padding: '9px 12px', fontSize: 12, fontFamily: 'var(--font-mono)', color: 'var(--text-primary)', textAlign: 'right', whiteSpace: 'nowrap' }}>
                  {fmt(row.ga4_users)}
                </td>
                <td style={{ padding: '9px 12px', fontSize: 12, fontFamily: 'var(--font-mono)', color: 'var(--text-secondary)', textAlign: 'right', whiteSpace: 'nowrap' }}>
                  {fmt(row.ga4_loyal_users)}
                </td>
                <td style={{ padding: '9px 12px', fontSize: 12, fontFamily: 'var(--font-mono)', color: 'var(--text-secondary)', textAlign: 'right', whiteSpace: 'nowrap' }}>
                  {row.ga4_users > 0 && (row.ga4_inmarket_users ?? row.ga4_inmarket_pageviews) != null
                    ? Math.min(100, Math.round((row.ga4_inmarket_users ?? row.ga4_inmarket_pageviews) / row.ga4_users * 100)) + '%'
                    : '—'}
                </td>
                <td style={{ padding: '9px 12px', fontSize: 12, fontFamily: 'var(--font-mono)', color: 'var(--text-secondary)', textAlign: 'right', whiteSpace: 'nowrap' }}>
                  {fmt(row.subscribe_clicks_total)}
                </td>
                <td style={{ padding: '9px 12px', fontSize: 12, fontFamily: 'var(--font-mono)', color: 'var(--text-secondary)', textAlign: 'right', whiteSpace: 'nowrap' }}>
                  {fmt(row.newsletter_signups_total)}
                </td>
                <td style={{ padding: '9px 12px', fontSize: 12, fontFamily: 'var(--font-mono)', color: 'var(--text-secondary)', textAlign: 'right', whiteSpace: 'nowrap' }}>
                  {formatDuration(row.ga4_avg_engagement_time)}
                </td>
                <td style={{ padding: '9px 12px', fontSize: 12, fontFamily: 'var(--font-mono)', color: 'var(--text-secondary)', textAlign: 'right', whiteSpace: 'nowrap' }}>
                  {fmt(row.comments)}
                </td>
                <td style={{ padding: '9px 12px', fontSize: 12, fontFamily: 'var(--font-mono)', color: 'var(--text-secondary)', textAlign: 'right', whiteSpace: 'nowrap' }}>
                  {fmt(row.reactions)}
                </td>
                {showVideoColumn && (
                  <>
                    <td style={{ padding: '9px 12px', fontSize: 12, fontFamily: 'var(--font-mono)', color: 'var(--text-secondary)', textAlign: 'right', whiteSpace: 'nowrap' }}>
                      {fmt(row.video_minutes_total)}
                    </td>
                    <td style={{ padding: '9px 12px', fontSize: 12, fontFamily: 'var(--font-mono)', color: 'var(--text-secondary)', textAlign: 'right', whiteSpace: 'nowrap' }}>
                      {row.video_min_per_pageview != null ? row.video_min_per_pageview.toFixed(2) : '—'}
                    </td>
                  </>
                )}
              </tr>
            ))}
            {rows.length === 0 && !loading && (
              <tr>
                <td colSpan={columns.length} style={{ padding: 40, textAlign: 'center', color: 'var(--text-muted)' }}>
                  {activeFilters.length > 0 ? (
                    <>
                      <div>No content matches these filters.</div>
                      <button
                        onClick={clearAll}
                        style={{
                          marginTop: 12, padding: '6px 14px', borderRadius: 4, fontSize: 12,
                          background: 'var(--bg-elevated)', border: '1px solid var(--border)', color: 'var(--text-secondary)',
                          cursor: 'pointer',
                        }}
                      >
                        Clear all filters
                      </button>
                    </>
                  ) : (
                    'No content found'
                  )}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {/* Pagination */}
      {pagination.pages > 1 && (
        <div style={{ display: 'flex', justifyContent: 'center', gap: 8, alignItems: 'center' }}>
          <button
            onClick={() => setPage(pagination.page - 1)}
            disabled={pagination.page <= 1}
            style={{ background: 'var(--bg-surface)', border: '1px solid var(--border)', borderRadius: 4, color: 'var(--text-secondary)', padding: '6px 12px', opacity: pagination.page <= 1 ? 0.4 : 1 }}
          >
            ← Prev
          </button>
          <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
            Page {pagination.page} of {pagination.pages}
          </span>
          <button
            onClick={() => setPage(pagination.page + 1)}
            disabled={pagination.page >= pagination.pages}
            style={{ background: 'var(--bg-surface)', border: '1px solid var(--border)', borderRadius: 4, color: 'var(--text-secondary)', padding: '6px 12px', opacity: pagination.page >= pagination.pages ? 0.4 : 1 }}
          >
            Next →
          </button>
        </div>
      )}
    </div>
  );
}
