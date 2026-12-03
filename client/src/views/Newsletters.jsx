import React, { useEffect, useMemo, useState } from 'react';
import { api } from '../api/index.js';
import Spinner from '../components/Spinner.jsx';
import { Card, Seg, Kpis, grid2, SendLine, CatBars, SortTable, Empty } from './newsletters/ui.jsx';
import NewsletterDetail, { EVENT_SHORT } from './newsletters/NewsletterDetail.jsx';
import FrontBurnerDetail from './newsletters/FrontBurnerDetail.jsx';
import { fmtInt, fmtPct, fmtDateY, totals, frontburnerUnsubRate, last3MonthsStart } from '../utils/newsletters.js';

// The Newsletters tab: an overview of every newsletter, a bots-included view
// for ad sales, and a page per newsletter. Sends come from the nightly HubSpot
// sync, plus the history imported once from the hand-built report.
export default function Newsletters() {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [tab, setTab] = useState('overall');
  const [sales, setSales] = useState(false);

  useEffect(() => {
    api.getNewsletters().then(setData).catch(e => setError(e.message || 'Could not load newsletters.'));
  }, []);

  const byNl = useMemo(() => {
    const m = new Map();
    if (!data) return m;
    for (const n of data.newsletters) m.set(n.id, { sends: [], sections: new Map(), links: [] });
    for (const s of data.sends) m.get(s.newsletter)?.sends.push(s);
    for (const s of data.sections) {
      const e = m.get(s.newsletter);
      if (!e) continue;
      if (!e.sections.has(s.send_date)) e.sections.set(s.send_date, []);
      e.sections.get(s.send_date).push(s);
    }
    for (const l of data.links) m.get(l.newsletter)?.links.push(l);
    return m;
  }, [data]);

  if (error) return <Empty text={error} />;
  if (!data) return <Spinner block label="Loading newsletters" />;

  const nlById = Object.fromEntries(data.newsletters.map(n => [n.id, n]));
  const picked = nlById[tab];

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
      <SubNav groups={data.groups} nlById={nlById} tab={tab} onChange={setTab} />
      <StatusLine data={data} />

      {!data.sends.length ? (
        <Card title="No newsletter data yet">
          <p style={{ fontSize: 13, color: 'var(--text-secondary)', margin: 0 }}>
            An admin can load the history from the hand-built HubSpot report in Settings → Import newsletter history.
            {data.hubspotConfigured
              ? ' New sends arrive with the nightly HubSpot sync.'
              : ' New sends will arrive nightly once HUBSPOT_TOKEN is set on the server.'}
          </p>
        </Card>
      ) : tab === 'overall' ? (
        sales
          ? <Sales data={data} byNl={byNl} toggle={<SalesToggle on={sales} onChange={setSales} />} />
          : <Overall data={data} byNl={byNl} onPick={setTab} toggle={<SalesToggle on={sales} onChange={setSales} />} />
      ) : picked?.rss ? (
        <FrontBurnerDetail key={tab} nl={picked} sends={byNl.get(tab).sends} links={byNl.get(tab).links} fbImport={data.frontburnerImport} events={data.events} />
      ) : picked ? (
        <NewsletterDetail key={tab} nl={picked} sends={byNl.get(tab).sends} sectionsBySend={byNl.get(tab).sections} events={data.events} />
      ) : null}
    </div>
  );
}

function SubNav({ groups, nlById, tab, onChange }) {
  const btn = (id, label) => (
    <button key={id} type="button" aria-pressed={tab === id} onClick={() => onChange(id)}
      style={{
        border: '1px solid', borderColor: tab === id ? 'var(--text-primary)' : 'var(--border)', borderRadius: 999,
        padding: '4px 11px', fontSize: 12.5, cursor: 'pointer', whiteSpace: 'nowrap',
        background: tab === id ? 'var(--text-primary)' : 'transparent',
        color: tab === id ? 'var(--bg-surface)' : 'var(--text-secondary)',
      }}>
      {label}
    </button>
  );
  const label = { fontSize: 11, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.04em', marginRight: 2 };
  return (
    <nav aria-label="Newsletters" style={{ display: 'flex', flexWrap: 'wrap', gap: '10px 22px', alignItems: 'center' }}>
      <div style={{ display: 'flex', gap: 6 }}>{btn('overall', 'All newsletters')}</div>
      {groups.map(g => (
        <div key={g.name} style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
          <span style={label}>{g.name}</span>
          {g.ids.filter(id => nlById[id]).map(id => btn(id, nlById[id].name))}
        </div>
      ))}
    </nav>
  );
}

// Switches the All newsletters page between the editorial numbers (bots
// excluded) and the ad-sales numbers (bots included). Same look as the
// header's Comparisons switch.
function SalesToggle({ on, onChange }) {
  return (
    <button type="button" role="switch" aria-checked={on} onClick={() => onChange(!on)}
      title="Show the numbers HubSpot reports to advertisers, bots included"
      style={{
        all: 'unset', marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer', userSelect: 'none',
        fontSize: 12.5, color: on ? 'var(--text-primary)' : 'var(--text-muted)',
      }}>
      Sales view
      <span style={{ position: 'relative', width: 34, height: 18, borderRadius: 9, background: on ? 'var(--accent-gold)' : 'var(--border)', transition: 'background 0.15s', flexShrink: 0 }}>
        <span style={{ position: 'absolute', top: 2, left: on ? 18 : 2, width: 14, height: 14, borderRadius: '50%', background: '#fff', transition: 'left 0.15s' }} />
      </span>
    </button>
  );
}

function StatusLine({ data }) {
  const s = data.lastSync;
  const when = (iso) => new Date(iso).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  const parts = [];
  if (!data.hubspotConfigured) parts.push('HubSpot sync is off (no HUBSPOT_TOKEN on the server)');
  else if (s?.at) parts.push(`Last HubSpot sync ${when(s.at)}: ${s.saved} sends updated${s.errors?.length ? `, ${s.errors.length} errors` : ''}`);
  else parts.push('HubSpot sync is set up and runs nightly at 5:15 a.m.');
  if (data.importRecord?.at) parts.push(`history imported ${when(data.importRecord.at)}`);
  return <p style={{ fontSize: 12, color: 'var(--text-muted)', margin: '-6px 0 0' }}>{parts.join(' · ')}.</p>;
}

const PERIODS = {
  all: { label: 'All sends', from: () => '0000' },
  cleanup: { label: 'Since Aug 15 cleanup', from: (d) => d.cleanupDate },
  recent: { label: 'Last 3 months', from: () => last3MonthsStart() },
};

function rowsFor(data, byNl, period, bots) {
  const from = PERIODS[period].from(data);
  return data.newsletters.map(n => {
    const sends = byNl.get(n.id).sends.filter(s => s.send_date >= from);
    const fallbackUnsub = n.rss ? frontburnerUnsubRate(data.frontburnerImport) : null;
    const t = totals(sends, { bots, fallbackUnsub });
    return { key: n.id, id: n.id, name: n.name, rss: n.rss, sends, t, ...(t || {}) };
  }).filter(r => r.t);
}

function Overall({ data, byNl, onPick, toggle }) {
  const [period, setPeriod] = useState('cleanup');
  const rows = rowsFor(data, byNl, period, false);
  const all = totals(rows.flatMap(r => r.sends));
  const bars = (k) => rows.filter(r => r[k] != null).map(r => ({ label: r.name, value: r[k] })).sort((a, b) => b.value - a.value);

  return (
    <>
      <div style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' }}>
        <Seg label="Period" value={period} onChange={setPeriod} options={Object.entries(PERIODS).map(([k, v]) => [k, v.label])} />
        <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>Rates exclude bots and are computed from summed counts, so bigger sends weigh more.</span>
        {toggle}
      </div>

      <Kpis items={[
        { label: 'Sends', value: fmtInt(all?.n), sub: `${rows.length} newsletters` },
        { label: 'Open rate', value: fmtPct(all?.open), sub: 'all newsletters' },
        { label: 'Click-through', value: fmtPct(all?.ctr), sub: 'unique clicks ÷ opens' },
        { label: 'Unique clicks', value: fmtInt(all?.clicks), sub: 'total' },
      ]} />

      <div style={grid2}>
        <Card title="Open rate by newsletter" note="The dashed line is the rate across all newsletters.">
          <CatBars layout="horizontal" data={bars('open')} fmt={(v) => fmtPct(v)} avgLine={all?.open} highlight={(d) => d.value >= (all?.open ?? 0)} />
        </Card>
        <Card title="Click-through by newsletter" note="Unique clicks ÷ unique opens. The dashed line is the rate across all newsletters.">
          <CatBars layout="horizontal" data={bars('ctr')} fmt={(v) => fmtPct(v)} avgLine={all?.ctr} highlight={(d) => d.value >= (all?.ctr ?? 0)} />
        </Card>
      </div>

      <Card title="Every newsletter" note="Select a name for its own page. Latest list is the number delivered on its most recent send.">
        <SortTable rows={rows} initialSort={{ key: 'open', dir: -1 }} columns={[
          { key: 'name', label: 'Newsletter', render: (r) => <button type="button" onClick={() => onPick(r.id)} style={{ all: 'unset', cursor: 'pointer', textDecoration: 'underline', textUnderlineOffset: 2 }}>{r.name}</button> },
          { key: 'n', label: 'Sends', num: true, fmt: fmtInt },
          { key: 'latestList', label: 'Latest list', num: true, fmt: fmtInt },
          { key: 'open', label: 'Open rate', num: true, fmt: (v) => fmtPct(v) },
          { key: 'ctr', label: 'Click-through', num: true, fmt: (v) => fmtPct(v) },
          { key: 'clicks', label: 'Unique clicks', num: true, fmt: fmtInt },
          { key: 'clicksPerSend', label: 'Clicks per send', num: true, fmt: fmtInt },
          { key: 'unsub', label: 'Unsub rate', num: true, render: (r) => `${fmtPct(r.unsub, 2)}${r.rss && !r.sends.some(s => s.unsubs != null) ? '*' : ''}` },
        ]} />
        {rows.some(r => r.rss) && (
          <p style={{ fontSize: 12, color: 'var(--text-muted)', margin: 0 }}>
            * FrontBurner's estimated sends carry no unsubscribes, so its rate comes from the hand-built weekday reports.
          </p>
        )}
      </Card>

      <EmailTraffic data={data} />
    </>
  );
}

function EmailTraffic({ data }) {
  const weeks = data.traffic.filter(w => w.users != null);
  const uu = data.emailUniqueUsers;
  if (!weeks.length && !uu?.users) return null;
  const avg = weeks.length ? weeks.reduce((a, w) => a + w.users, 0) / weeks.length : null;
  const best = weeks.reduce((a, w) => (!a || w.users > a.users ? w : a), null);
  const ev = data.events.map(e => ({ ...e, short: EVENT_SHORT[e.date] }));
  return (
    <Card title="Website visits from email" note="Weekly unique users arriving on dmagazine.com from HubSpot emails, from Marfeel. New weeks are added every Monday.">
      <Kpis items={[
        ...(uu?.users ? [{ label: 'Unique users', value: fmtInt(uu.users), sub: uu.period || 'over the hand-built report period' }] : []),
        { label: 'Average week', value: fmtInt(avg), sub: `${weeks.length} weeks` },
        { label: 'Best week', value: fmtInt(best?.users), sub: best ? `week of ${fmtDateY(best.week_start)}` : '' },
      ]} />
      <SendLine data={weeks.map(w => ({ date: w.week_start, value: w.users }))} name="Unique users" fmt={fmtInt} events={ev} average />
    </Card>
  );
}

function Sales({ data, byNl, toggle }) {
  const [period, setPeriod] = useState('recent');
  const rows = rowsFor(data, byNl, period, true);
  const all = totals(rows.flatMap(r => r.sends), { bots: true });
  // Combined list: each newsletter's most recent delivered count, added up.
  const combined = rows.reduce((a, r) => a + (r.latestList || 0), 0);
  const order = ['recent', 'cleanup', 'all'];

  return (
    <>
      <div style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' }}>
        <Seg label="Period" value={period} onChange={setPeriod} options={order.map(k => [k, PERIODS[k].label])} />
        <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
          These numbers include bot opens and clicks, as HubSpot reports them to advertisers. Turn Sales view off for editorial decisions.
        </span>
        {toggle}
      </div>

      <Kpis items={[
        { label: 'Combined list', value: fmtInt(combined), sub: 'latest send of each newsletter' },
        { label: 'Delivered', value: fmtInt(all?.delivered), sub: `${fmtInt(all?.n)} sends` },
        { label: 'Opens', value: fmtInt(all?.opens), sub: `${fmtPct(all?.open)} open rate` },
        { label: 'Clicks', value: fmtInt(all?.clicks), sub: `${fmtPct(all?.clickRate)} of delivered` },
      ]} />

      <div style={grid2}>
        <Card title="Average opens per send" note="Unique opens, bots included.">
          <CatBars layout="horizontal" data={rows.filter(r => r.opensPerSend != null).map(r => ({ label: r.name, value: r.opensPerSend })).sort((a, b) => b.value - a.value)} fmt={fmtInt} highlight={() => true} />
        </Card>
        <Card title="Open rate" note="Unique opens ÷ delivered, bots included. The dashed line is the rate across all newsletters.">
          <CatBars layout="horizontal" data={rows.filter(r => r.open != null).map(r => ({ label: r.name, value: r.open })).sort((a, b) => b.value - a.value)} fmt={(v) => fmtPct(v)} avgLine={all?.open} highlight={() => true} />
        </Card>
      </div>

      <Card title="By newsletter">
        <SortTable rows={rows} initialSort={{ key: 'latestList', dir: -1 }} columns={[
          { key: 'name', label: 'Newsletter' },
          { key: 'n', label: 'Sends', num: true, fmt: fmtInt },
          { key: 'latestList', label: 'Latest list', num: true, fmt: fmtInt },
          { key: 'avgDelivered', label: 'Avg. delivered', num: true, fmt: fmtInt },
          { key: 'opensPerSend', label: 'Opens per send', num: true, fmt: fmtInt },
          { key: 'open', label: 'Open rate', num: true, fmt: (v) => fmtPct(v) },
          { key: 'clicksPerSend', label: 'Clicks per send', num: true, fmt: fmtInt },
          { key: 'clickRate', label: 'Click rate', num: true, fmt: (v) => fmtPct(v, 2) },
        ]} />
        <p style={{ fontSize: 12, color: 'var(--text-muted)', margin: 0 }}>
          Click rate is unique clicks ÷ delivered.
        </p>
      </Card>
    </>
  );
}
