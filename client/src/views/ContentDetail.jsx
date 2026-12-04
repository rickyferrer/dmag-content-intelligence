import React, { useEffect, useState } from 'react';
import { LineChart, Line, BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer } from 'recharts';
import { api } from '../api/index.js';
import NeedBadge from '../components/NeedBadge.jsx';
import Spinner from '../components/Spinner.jsx';
import ArticleComments from '../components/ArticleComments.jsx';
import SearchableSelect from '../components/SearchableSelect.jsx';
import { formatDuration } from '../utils/formatDuration.js';
import { isLowConfidence } from '../constants/needConfidence.js';

function fmt(n) {
  if (n === null || n === undefined) return '—';
  if (n >= 1000000) return (n / 1000000).toFixed(1) + 'M';
  if (n >= 1000) return (n / 1000).toFixed(1) + 'K';
  return String(Math.round(n));
}

// Same 4 publications as ContentTable/Publications/PublicationDetail.jsx
// (duplicated per-file rather than shared — matches this app's existing
// convention for these small display maps).
const PUB_DISPLAY = { 'd-magazine': 'D Magazine', 'd-home': 'D Home', 'd-ceo': 'D CEO', 'd-weddings': 'D Weddings' };

// Same regex routes/analytics.js's /by-issue uses server-side, for display
// only — to show which issue a URL would resolve to when there's no manual
// override yet. The override itself is never parsed with this; it's stored
// pre-split as "{pub}/{year}/{month}".
function issueFromUrl(url) {
  const m = (url || '').match(/\/publications\/([^/]+)\/(\d{4})\/([^/]+)\//);
  return m ? { publication: m[1], year: m[2], month: m[3] } : null;
}
function issueLabel({ publication, year, month }) {
  const pub = PUB_DISPLAY[publication] || publication;
  const mo = month.charAt(0).toUpperCase() + month.slice(1);
  return `${pub} — ${mo} ${year}`;
}

function StatRow({ label, value, accent, title }) {
  return (
    <div title={title} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '8px 0', borderBottom: '1px solid var(--border-subtle)', cursor: title ? 'help' : 'default' }}>
      <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{label}{title ? '*' : ''}</span>
      <span style={{ fontSize: 13, fontFamily: 'var(--font-mono)', color: accent ? 'var(--accent-gold)' : 'var(--text-primary)' }}>{value}</span>
    </div>
  );
}

export default function ContentDetail({ wpId, onClose }) {
  const [item, setItem] = useState(null);
  const [loading, setLoading] = useState(true);
  const [reclassifying, setReclassifying] = useState(false);
  const [reclassifyingCategories, setReclassifyingCategories] = useState(false);
  const [reclassifyingVoice, setReclassifyingVoice] = useState(false);
  const [issues, setIssues] = useState([]);
  const [editingPub, setEditingPub] = useState(false);
  const [savingPub, setSavingPub] = useState(false);

  useEffect(() => {
    api.getByIssue().then(setIssues).catch(console.error);
  }, []);

  useEffect(() => {
    if (!wpId) return;
    setLoading(true);
    api.getContentItem(wpId)
      .then(setItem)
      .catch(console.error)
      .finally(() => setLoading(false));
  }, [wpId]);

  const handleReclassify = async () => {
    setReclassifying(true);
    try {
      await api.reclassify(wpId);
      const updated = await api.getContentItem(wpId);
      setItem(updated);
    } catch (err) {
      alert('Reclassification error: ' + err.message);
    } finally {
      setReclassifying(false);
    }
  };

  const handleReclassifyCategories = async () => {
    setReclassifyingCategories(true);
    try {
      await api.reclassifyCategories(wpId);
      const updated = await api.getContentItem(wpId);
      setItem(updated);
    } catch (err) {
      alert('Topic classification error: ' + err.message);
    } finally {
      setReclassifyingCategories(false);
    }
  };

  const handleReclassifyVoice = async () => {
    setReclassifyingVoice(true);
    try {
      await api.reclassifyVoice(wpId);
      const updated = await api.getContentItem(wpId);
      setItem(updated);
    } catch (err) {
      alert('Voice classification error: ' + err.message);
    } finally {
      setReclassifyingVoice(false);
    }
  };

  // value is "{pub}/{year}/{month}" from the issue dropdown, or '' to clear.
  const handlePublicationChange = async (value) => {
    setSavingPub(true);
    try {
      const updated = await api.setPublicationOverride(wpId, value || null);
      setItem(prev => ({ ...prev, publication_override: updated.publication_override }));
      setEditingPub(false);
    } catch (err) {
      alert('Could not set publication: ' + err.message);
    } finally {
      setSavingPub(false);
    }
  };

  if (!wpId) return null;

  return (
    <div data-detail-panel style={{
      position: 'fixed', top: 0, right: 0, bottom: 0,
      width: 480, background: 'var(--bg-surface)',
      borderLeft: '1px solid var(--border)',
      overflowY: 'auto', zIndex: 100,
      display: 'flex', flexDirection: 'column',
    }}>
      {/* Cover */}
      {item?.cover_image_url && (
        <img src={item.cover_image_url} alt=""
          style={{ width: '100%', height: 200, objectFit: 'cover', display: 'block', borderBottom: '1px solid var(--border)' }}
        />
      )}

      {/* Header */}
      <div style={{ position: 'sticky', top: 0, zIndex: 5, background: 'var(--bg-surface)', padding: '12px 20px', borderBottom: '1px solid var(--border)', display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12 }}>
        <div style={{ flex: 1 }}>
          {loading ? (
            <Spinner block label="Loading…" />
          ) : (
            <>
              <h2 style={{ fontFamily: 'var(--font-display)', fontSize: 18, lineHeight: 1.3, color: 'var(--text-primary)', marginBottom: 8 }}>
                {item?.title}
              </h2>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                <NeedBadge need={item?.user_need} size="lg" />
                {item?.user_need_secondary && <NeedBadge need={item.user_need_secondary} />}
                <span style={{ fontSize: 11, color: isLowConfidence(item?.user_need_confidence) ? '#c98a1b' : 'var(--text-muted)', fontWeight: isLowConfidence(item?.user_need_confidence) ? 600 : 400 }}>
                  {isLowConfidence(item?.user_need_confidence) && '⚠ '}Confidence: {item?.user_need_confidence != null ? (item.user_need_confidence * 100).toFixed(0) + '%' : '—'}
                </span>
              </div>
            </>
          )}
        </div>
        <button onClick={onClose} aria-label="Close" title="Close" style={{ flexShrink: 0, width: 36, height: 36, display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'var(--bg-elevated)', border: '1px solid var(--border)', borderRadius: 8, color: 'var(--text-primary)', fontSize: 26, lineHeight: 1, cursor: 'pointer' }}>×</button>
      </div>

      {item && (
        <div style={{ padding: 20, display: 'flex', flexDirection: 'column', gap: 20 }}>
          {/* Low-confidence flag — one click to take another pass at the label */}
          {isLowConfidence(item.user_need_confidence) && (
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, background: 'rgba(224,161,60,0.12)', border: '1px solid rgba(224,161,60,0.45)', borderRadius: 6, padding: '10px 12px', fontSize: 12, color: 'var(--text-secondary)', lineHeight: 1.5 }}>
              <span>
                <strong style={{ color: '#c98a1b' }}>Low confidence.</strong> The classifier wasn't sure about this label. Check it against the article, or re-classify to take another pass.
              </span>
              <button
                onClick={handleReclassify}
                disabled={reclassifying}
                style={{ flexShrink: 0, fontSize: 12, padding: '5px 10px', background: 'var(--accent-gold-bg)', border: '1px solid var(--accent-gold-dim)', borderRadius: 4, color: 'var(--accent-gold)', opacity: reclassifying ? 0.6 : 1 }}
              >
                {reclassifying ? 'Classifying...' : 'Re-classify'}
              </button>
            </div>
          )}

          {/* Rationale */}
          {item.user_need_rationale && (
            <div style={{ background: 'var(--bg-elevated)', borderRadius: 6, padding: '12px 14px', fontSize: 13, color: 'var(--text-secondary)', lineHeight: 1.6, borderLeft: '3px solid var(--accent-gold-dim)' }}>
              {item.user_need_rationale}
            </div>
          )}

          {/* Links */}
          <div style={{ display: 'flex', gap: 8 }}>
            {item.url && (
              <a href={item.url} target="_blank" rel="noopener noreferrer" style={{ fontSize: 12, padding: '5px 10px', background: 'var(--bg-elevated)', border: '1px solid var(--border)', borderRadius: 4, color: 'var(--text-secondary)' }}>
                View Article ↗
              </a>
            )}
            <button
              onClick={handleReclassify}
              disabled={reclassifying}
              style={{
                fontSize: 12, padding: '5px 10px', background: 'var(--accent-gold-bg)',
                border: '1px solid var(--accent-gold-dim)', borderRadius: 4,
                color: 'var(--accent-gold)', opacity: reclassifying ? 0.6 : 1,
              }}
            >
              {reclassifying ? 'Classifying...' : 'Re-classify'}
            </button>
            <button
              onClick={handleReclassifyCategories}
              disabled={reclassifyingCategories}
              title="Reclassify into Google's Natural Language content-category taxonomy"
              style={{
                fontSize: 12, padding: '5px 10px', background: 'var(--bg-elevated)',
                border: '1px solid var(--border)', borderRadius: 4,
                color: 'var(--text-secondary)', opacity: reclassifyingCategories ? 0.6 : 1,
              }}
            >
              {reclassifyingCategories ? 'Classifying...' : 'Re-classify Topics'}
            </button>
            <button
              onClick={handleReclassifyVoice}
              disabled={reclassifyingVoice}
              title="Reclassify into the editorial Voice taxonomy (tone/register — Witty, Snarky, Insider, etc.)"
              style={{
                fontSize: 12, padding: '5px 10px', background: 'var(--bg-elevated)',
                border: '1px solid var(--border)', borderRadius: 4,
                color: 'var(--text-secondary)', opacity: reclassifyingVoice ? 0.6 : 1,
              }}
            >
              {reclassifyingVoice ? 'Classifying...' : 'Re-classify Voice'}
            </button>
          </div>

          {/* Publication — which issue this article reports under. Normally
              parsed from the URL; publication_override (see db.js) lets an
              editor assign one manually, e.g. an annually-updated guide post
              that deliberately isn't tied to any one issue's URL but should
              still roll up under a publication for reporting. */}
          {(() => {
            const overrideIssue = item.publication_override
              ? (([pub, year, month]) => ({ publication: pub, year, month }))(item.publication_override.split('/'))
              : null;
            const urlIssue = issueFromUrl(item.url);
            const issueOptions = issues.map(i => ({
              value: `${i.publication}/${i.year}/${i.month}`,
              label: issueLabel(i),
            }));
            return (
              <div>
                <h3 style={{ fontSize: 12, fontWeight: 500, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.06em', marginBottom: 6 }}>Publication</h3>
                {editingPub ? (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <SearchableSelect
                      value={item.publication_override || ''}
                      onChange={handlePublicationChange}
                      options={issueOptions}
                      placeholder="No publication"
                      minWidth={220}
                    />
                    <button onClick={() => setEditingPub(false)} disabled={savingPub} style={{ fontSize: 12, padding: '5px 10px', background: 'var(--bg-elevated)', border: '1px solid var(--border)', borderRadius: 4, color: 'var(--text-secondary)' }}>
                      Cancel
                    </button>
                  </div>
                ) : (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <span style={{ fontSize: 13, color: 'var(--text-primary)' }}>
                      {overrideIssue ? issueLabel(overrideIssue) : urlIssue ? issueLabel(urlIssue) : 'Not assigned'}
                    </span>
                    {overrideIssue ? (
                      <span style={{ fontSize: 10, color: 'var(--accent-gold)', background: 'var(--accent-gold-bg)', padding: '2px 6px', borderRadius: 8 }}>manually assigned</span>
                    ) : urlIssue && (
                      <span style={{ fontSize: 10, color: 'var(--text-muted)' }}>from URL</span>
                    )}
                    <button onClick={() => setEditingPub(true)} style={{ fontSize: 12, padding: '3px 9px', background: 'var(--bg-elevated)', border: '1px solid var(--border)', borderRadius: 4, color: 'var(--text-secondary)' }}>
                      {overrideIssue ? 'Change' : 'Assign'}
                    </button>
                    {overrideIssue && (
                      <button onClick={() => handlePublicationChange('')} disabled={savingPub} style={{ fontSize: 12, padding: '3px 9px', background: 'none', border: '1px solid var(--border)', borderRadius: 4, color: 'var(--text-muted)' }}>
                        {savingPub ? 'Clearing…' : 'Clear override'}
                      </button>
                    )}
                  </div>
                )}
              </div>
            );
          })()}

          {/* Content Value Breakdown — lifetime version: the whole life of this
              article, not the trailing ~30 days — GA4 readers/loyal/in-market/
              engagement over everything since Jan 1, 2026, plus the full
              Sub Clicks/Newsletter history. Still 0-100 per article; a
              magazine issue's total (Publications) is the sum of its
              articles, so that can pass 100. Sections/Writers/User
              Needs use a different, rolling-only version of this same score
              on purpose — see item.true_value below for that number. */}
          {item.lifetimeValueBreakdown && (() => {
            const bd = item.lifetimeValueBreakdown;
            const DIMS = [
              { key: 'subscription', label: 'Subscriptions' },
              { key: 'loyal',        label: 'Loyal Readers' },
              { key: 'inmarket',     label: 'In-Market (DFW) Readers' },
              { key: 'newsletter',   label: 'Newsletter' },
              { key: 'engagement',   label: 'Engagement' },
              { key: 'ad',           label: 'Ad Revenue', info: 'Potential value — ad impressions × $10 CPM, not real tracked revenue' },
            ];
            return (
              <div>
                <h3 style={{ fontSize: 12, fontWeight: 500, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.06em', marginBottom: 4 }}>Content Value Breakdown</h3>
                <p style={{ fontSize: 10, color: 'var(--text-muted)', marginBottom: 10 }}>
                  Lifetime — everything this article has earned since Jan 1, 2026, not just the last ~30 days.
                </p>
                <div style={{ display: 'flex', alignItems: 'baseline', gap: 12, marginBottom: 12 }}>
                  <div style={{ fontSize: 33, fontFamily: 'var(--font-mono)', fontWeight: 600, color: 'var(--accent-gold)', lineHeight: 1 }}>
                    {bd.score}
                  </div>
                  <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>/ 100</div>
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  {DIMS.map(({ key, label, info }) => {
                    const sub = Math.round(bd.dimensions[key] || 0);
                    const w = bd.weights[key] || 0;
                    return (
                      <div key={key} title={info}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11, marginBottom: 3, cursor: info ? 'help' : 'default' }}>
                          <span style={{ color: 'var(--text-secondary)' }}>{label}{info ? '*' : ''} <span style={{ color: 'var(--text-muted)' }}>· {w}% weight</span></span>
                          <span style={{ fontFamily: 'var(--font-mono)', color: 'var(--text-primary)' }}>{sub}</span>
                        </div>
                        <div style={{ height: 4, background: 'var(--bg-elevated)', borderRadius: 2 }}>
                          <div style={{ height: '100%', width: `${sub}%`, background: 'var(--accent-gold)', opacity: 0.8, borderRadius: 2 }} />
                        </div>
                        {key === 'engagement' && bd.engagementParts && (
                          <div style={{ fontSize: 10, color: 'var(--text-muted)', marginTop: 3 }}>
                            Reading time {Math.round(bd.engagementParts.reading)} + {Math.round(bd.engagementParts.lift)} from{' '}
                            {bd.engagementParts.commenters} commenter{bd.engagementParts.commenters === 1 ? '' : 's'} and{' '}
                            {bd.engagementParts.reactions} reaction{bd.engagementParts.reactions === 1 ? '' : 's'}
                            {bd.engagementParts.reading + bd.engagementParts.lift > 100 ? ', capped at 100' : ''}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
                <div style={{ fontSize: 10, color: 'var(--text-muted)', marginTop: 8, fontStyle: 'italic' }}>
                  Weighted blend = {bd.composite}/100, × {(bd.confidence * 100).toFixed(0)}% traffic confidence = {bd.score}.
                </div>
                {item.true_value != null && (
                  <div style={{ fontSize: 10, color: 'var(--text-muted)', marginTop: 6 }}>
                    Rolling (last ~30 days) Content Value — the number Sections/Writers/User Needs total up — is{' '}
                    <strong style={{ color: 'var(--text-secondary)' }}>{item.true_value}</strong>.
                  </div>
                )}
                {item.lifetimeMetrics && (
                  <div style={{ background: 'var(--bg-elevated)', borderRadius: 6, padding: '4px 0', marginTop: 10 }}>
                    <StatRow label="Lifetime Pageviews" value={fmt(item.lifetimeMetrics.pageviews)} />
                    <StatRow label="Lifetime Readers" value={fmt(item.lifetimeMetrics.users)} />
                    <StatRow label="Lifetime Loyal Readers" value={fmt(item.lifetimeMetrics.loyal_users)} />
                    <StatRow label="Lifetime In-Market (DFW)" value={fmt(item.lifetimeMetrics.inmarket_users)} />
                    <StatRow label="Avg Engagement" value={item.lifetimeMetrics.avg_engagement_time ? formatDuration(item.lifetimeMetrics.avg_engagement_time) : '—'} />
                  </div>
                )}
              </div>
            );
          })()}

          {/* Analytics */}
          <div>
            <h3 style={{ fontSize: 12, fontWeight: 500, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.06em', marginBottom: 10 }}>Analytics (30-day)</h3>
            <div style={{ background: 'var(--bg-elevated)', borderRadius: 6, padding: '4px 0' }}>
              <StatRow label="Pageviews" value={fmt(item.ga4_pageviews)} />
              <StatRow label="Active Users" value={fmt(item.ga4_users)} />
              <StatRow label="Loyal Users" value={fmt(item.ga4_loyal_users)} />
              <StatRow label="In-Market Pageviews" value={fmt(item.ga4_inmarket_pageviews)} />
              <StatRow label="Loyal In-Market PVs" value={fmt(item.ga4_loyal_inmarket_pv)} />
              <StatRow label="Avg Engagement Time" value={formatDuration(item.ga4_avg_engagement_time)} />
              <StatRow label="Sessions" value={fmt(item.ga4_sessions)} />
              <StatRow label="Subscribe Clicks" value={fmt(item.ga4_subscribe_clicks)} />
              <StatRow label="Newsletter Signups" value={fmt(item.mf_newsletter_signups)} />
              <StatRow label="Ad Revenue" value={item.ga4_ad_revenue != null ? '$' + item.ga4_ad_revenue.toFixed(2) : '—'} title="Potential value — ad impressions × $10 CPM, not real tracked revenue" />
              <StatRow label="Marfeel Unique Users" value={fmt(item.mf_unique_users)} />
              <StatRow label="Marfeel Loyal Users" value={fmt(item.mf_loyal_users)} />
              {item.stream_video_id && (
                <>
                  <StatRow label="Video Minutes (lifetime)" value={fmt(item.video_minutes_total)} title="Minutes viewed in Cloudflare Stream, across every day synced" />
                  <StatRow label="Video Minutes (30-day)" value={fmt(item.video_minutes_30d)} />
                  <StatRow label="Minutes per Pageview" value={item.video_min_per_pageview != null ? item.video_min_per_pageview.toFixed(2) : '—'} title="Cloudflare minutes viewed (30-day) ÷ GA4 pageviews (30-day)" />
                </>
              )}
              <StatRow label="Scroll Depth" value={item.mf_scroll_depth != null ? item.mf_scroll_depth.toFixed(0) + '%' : '—'} />
            </div>
          </div>

          {item.engagement && <ArticleComments data={item.engagement} publishedAt={item.published_at} />}

          {/* Reader behavior — Microsoft Clarity (sampled; builds up from the day the sync was turned on) */}
          {item.clarity && (() => {
            const c = item.clarity;
            const pct = (r, digits = 1) => (r * 100).toFixed(digits) + '%';
            const since = new Date(c.since + 'T00:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
            return (
              <div>
                <h3 style={{ fontSize: 12, fontWeight: 500, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.06em', marginBottom: 10 }}>Reader Behavior (Clarity)</h3>
                <div style={{ background: 'var(--bg-elevated)', borderRadius: 6, padding: '4px 0' }}>
                  <StatRow label="Sessions Sampled" value={fmt(c.sessions)} title="Clarity sessions recorded for this page. Clarity samples, so treat rates as a flag for review, not an exact count." />
                  <StatRow label="Scroll Depth" value={c.scroll_depth ? c.scroll_depth.toFixed(0) + '%' : '—'} title="Average depth readers scrolled, per Clarity" />
                  <StatRow label="Active Time" value={c.active_time ? formatDuration(c.active_time) : '—'} title="Average time actively reading (scrolling/clicking), per session" />
                  <StatRow label="Rage Clicks" value={pct(c.rage_click_rate)} accent={c.rage_click_rate >= 0.02} title="Sessions with rapid repeated clicks in one spot — usually something that looks clickable but isn't, or a broken element" />
                  <StatRow label="Dead Clicks" value={pct(c.dead_click_rate)} accent={c.dead_click_rate >= 0.05} title="Sessions where a click produced no response" />
                  <StatRow label="Quick-backs" value={pct(c.quickback_rate)} title="Sessions where the reader landed, then went straight back" />
                  <StatRow label="Excessive Scroll" value={pct(c.excessive_scroll_rate)} title="Sessions that scrolled far more than the page needs — often hunting for something" />
                  <StatRow label="Script Errors" value={pct(c.script_error_rate)} accent={c.script_error_rate >= 0.05} title="Sessions where a JavaScript error fired on this page" />
                </div>
                <div style={{ fontSize: 10, color: 'var(--text-muted)', marginTop: 6 }}>
                  {c.days_with_data} day{c.days_with_data === 1 ? '' : 's'} of data since {since}. Clarity has no history, so this builds from the day syncing started.
                </div>
              </div>
            );
          })()}

          {/* Traffic Sources */}
          {item.sources?.length > 0 && (
            <div>
              <h3 style={{ fontSize: 12, fontWeight: 500, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.06em', marginBottom: 10 }}>Traffic Sources</h3>
              <div style={{ background: 'var(--bg-elevated)', borderRadius: 6, padding: '4px 0' }}>
                {(() => {
                  const total = item.sources.reduce((s, r) => s + (r.pageviews || 0), 0);
                  return item.sources.map(row => (
                    <div key={row.source} style={{ padding: '8px 14px', borderBottom: '1px solid var(--border-subtle)', display: 'flex', alignItems: 'center', gap: 10 }}>
                      <span style={{ fontSize: 12, color: 'var(--text-secondary)', minWidth: 130 }}>{row.source}</span>
                      <div style={{ flex: 1, height: 4, background: 'var(--border)', borderRadius: 2 }}>
                        <div style={{ height: '100%', borderRadius: 2, background: 'var(--accent-gold)', opacity: 0.7, width: `${total > 0 ? (row.pageviews / total) * 100 : 0}%` }} />
                      </div>
                      <span style={{ fontSize: 12, fontFamily: 'var(--font-mono)', color: 'var(--text-primary)', minWidth: 48, textAlign: 'right' }}>{fmt(row.pageviews)}</span>
                      <span style={{ fontSize: 11, color: 'var(--text-muted)', minWidth: 38, textAlign: 'right' }}>{total > 0 ? ((row.pageviews / total) * 100).toFixed(0) + '%' : '—'}</span>
                    </div>
                  ));
                })()}
              </div>
            </div>
          )}

          {/* Content Topics — Google Natural Language content categories */}
          {item.categories?.length > 0 && (
            <div>
              <h3 style={{ fontSize: 12, fontWeight: 500, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.06em', marginBottom: 10 }}>
                Content Topics
              </h3>
              <div style={{ background: 'var(--bg-elevated)', borderRadius: 6, padding: '4px 0' }}>
                {item.categories.map(c => (
                  <div key={c.category} style={{ padding: '8px 14px', borderBottom: '1px solid var(--border-subtle)', display: 'flex', alignItems: 'center', gap: 10 }}>
                    <span style={{ fontSize: 12, color: 'var(--text-secondary)', flex: 1 }}>{c.category.replace(/^\//, '').replace(/\//g, ' › ')}</span>
                    <div style={{ width: 60, height: 4, background: 'var(--border)', borderRadius: 2 }}>
                      <div style={{ height: '100%', borderRadius: 2, background: 'var(--accent-gold)', opacity: 0.7, width: `${(c.confidence || 0) * 100}%` }} />
                    </div>
                    <span style={{ fontSize: 11, color: 'var(--text-muted)', minWidth: 32, textAlign: 'right' }}>{((c.confidence || 0) * 100).toFixed(0)}%</span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Content Voice — editorial tone/register taxonomy, an article can carry several */}
          {item.voices?.length > 0 && (
            <div>
              <h3 style={{ fontSize: 12, fontWeight: 500, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.06em', marginBottom: 10 }}>
                Content Voice
              </h3>
              <div style={{ background: 'var(--bg-elevated)', borderRadius: 6, padding: '4px 0' }}>
                {item.voices.map(v => (
                  <div key={v.voice} style={{ padding: '8px 14px', borderBottom: '1px solid var(--border-subtle)', display: 'flex', alignItems: 'center', gap: 10 }}>
                    <span style={{ fontSize: 12, color: 'var(--text-secondary)', flex: 1, textTransform: 'capitalize' }}>{v.voice}</span>
                    <div style={{ width: 60, height: 4, background: 'var(--border)', borderRadius: 2 }}>
                      <div style={{ height: '100%', borderRadius: 2, background: 'var(--accent-gold)', opacity: 0.7, width: `${(v.confidence || 0) * 100}%` }} />
                    </div>
                    <span style={{ fontSize: 11, color: 'var(--text-muted)', minWidth: 32, textAlign: 'right' }}>{((v.confidence || 0) * 100).toFixed(0)}%</span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* History chart */}
          {item.history?.length > 1 && (
            <div>
              <h3 style={{ fontSize: 12, fontWeight: 500, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.06em', marginBottom: 10 }}>Content Value History</h3>
              <ResponsiveContainer width="100%" height={160}>
                <LineChart data={item.history} margin={{ left: 0, right: 10 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" />
                  <XAxis dataKey="snapshot_at" tickFormatter={v => v?.slice(5, 10)} tick={{ fill: 'var(--text-muted)', fontSize: 10 }} stroke="var(--border)" />
                  <YAxis tick={{ fill: 'var(--text-muted)', fontSize: 10 }} stroke="var(--border)" />
                  <Tooltip
                    contentStyle={{ background: 'var(--bg-elevated)', border: '1px solid var(--border)', borderRadius: 6, fontSize: 11 }}
                    labelStyle={{ color: 'var(--text-secondary)' }}
                  />
                  <Line type="monotone" dataKey="true_value" stroke="var(--accent-gold)" strokeWidth={2} dot={false} name="Content Value" />
                </LineChart>
              </ResponsiveContainer>
            </div>
          )}

          {/* Newsletter signups — one-time historical import, weekly grain.
              Kept separate from Content Value History (a different, blended
              metric) and from the rolling-30-day "Newsletter Signups" stat
              above, since those are three different things that happen to
              share a name. */}
          {item.newsletterHistory?.length > 0 && (() => {
            const totalSignups = item.newsletterHistory.reduce((s, r) => s + r.total, 0);
            const firstWeek = item.newsletterHistory[0].week_start;
            const lastWeek = item.newsletterHistory[item.newsletterHistory.length - 1].week_start;
            return (
              <div>
                <h3 style={{ fontSize: 12, fontWeight: 500, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.06em', marginBottom: 4 }}>
                  Newsletter Signups History
                </h3>
                <p style={{ fontSize: 10, color: 'var(--text-muted)', marginBottom: 10 }}>
                  {totalSignups} signups across {item.newsletterHistory.length} weeks ({firstWeek.slice(5)}–{lastWeek.slice(5)}),
                  from a one-time Marfeel export — not the rolling 30-day count above.
                </p>
                <ResponsiveContainer width="100%" height={140}>
                  <BarChart data={item.newsletterHistory} margin={{ left: 0, right: 10 }}>
                    <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" />
                    <XAxis dataKey="week_start" tickFormatter={v => v?.slice(5, 10)} tick={{ fill: 'var(--text-muted)', fontSize: 10 }} stroke="var(--border)" />
                    <YAxis tick={{ fill: 'var(--text-muted)', fontSize: 10 }} stroke="var(--border)" allowDecimals={false} />
                    <Tooltip
                      contentStyle={{ background: 'var(--bg-elevated)', border: '1px solid var(--border)', borderRadius: 6, fontSize: 11 }}
                      labelStyle={{ color: 'var(--text-secondary)' }}
                    />
                    <Bar dataKey="total" fill="var(--accent-gold)" opacity={0.8} name="Signups" radius={[3, 3, 0, 0]} />
                  </BarChart>
                </ResponsiveContainer>
              </div>
            );
          })()}

          {/* Metadata */}
          <div>
            <h3 style={{ fontSize: 12, fontWeight: 500, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.06em', marginBottom: 10 }}>Metadata</h3>
            <div style={{ background: 'var(--bg-elevated)', borderRadius: 6, padding: '4px 0' }}>
              <StatRow label="Type" value={item.content_type} />
              <StatRow label="Section" value={item.section || '—'} />
              <StatRow label="Writer" value={item.writer || item.author || '—'} />
              <StatRow label="Published" value={item.published_at?.slice(0, 10) || '—'} />
              <StatRow label="Subscription Required" value={item.subscription_required ? 'Yes' : 'No'} />
              <StatRow label="WP ID" value={String(item.wp_id)} />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
