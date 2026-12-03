import React, { useState } from 'react';
import { Card, Seg, Kpis, grid2, SendLine, CatBars, DepthBars, SortTable, MonthRange, Empty } from './ui.jsx';
import { fmtInt, fmtPct, fmtDateY, sendRates, totals, frontburnerUnsubRate } from '../../utils/newsletters.js';
import { EVENT_SHORT, useMonthRange, sourceNote } from './NewsletterDetail.jsx';

const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'];
const dayOf = (date) => ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][new Date(`${date}T12:00:00Z`).getUTCDay()];
// Story links only: dated D Magazine posts and microposts, not the nav,
// section fronts or social links around them.
const isStory = (url) => /dmagazine\.com\/(.+\/)?\d{4}\/\d{2}\/|dmagazine\.com\/micropost\//i.test(url);

// FrontBurner Daily Recap is an RSS digest of the day's blog posts, so instead
// of fixed sections it ranks the stories readers clicked.
export default function FrontBurnerDetail({ nl, sends, links, fbImport, events }) {
  const { months, from, to, setRange, inView: inMonths } = useMonthRange(sends);
  const [day, setDay] = useState('all');
  const ev = events.map(e => ({ ...e, short: EVENT_SHORT[e.date] }));
  const inView = inMonths.filter(s => day === 'all' || dayOf(s.send_date) === day);
  const t = totals(inView, { fallbackUnsub: frontburnerUnsubRate(fbImport) });
  const perSend = inView.map(s => ({ ...s, ...sendRates(s), day: dayOf(s.send_date) }));

  const byDay = DAYS.map(d => {
    const tt = totals(inMonths.filter(s => dayOf(s.send_date) === d));
    return { label: d, value: tt?.open ?? null, ctr: tt?.ctr ?? null };
  }).filter(d => d.value != null);

  // Top stories from synced sends in view.
  const dates = new Set(inView.map(s => s.send_date));
  const agg = new Map();
  for (const l of links) {
    if (!dates.has(l.send_date) || !isStory(l.url)) continue;
    const a = agg.get(l.url) || { url: l.url, title: l.title, clicks: 0, sends: new Set() };
    a.clicks += l.clicks || 0; a.sends.add(l.send_date);
    agg.set(l.url, a);
  }
  const top = [...agg.values()].sort((a, b) => b.clicks - a.clicks).slice(0, 25)
    .map(a => ({ ...a, key: a.url, first: [...a.sends].sort()[0] }));
  const imported = (fbImport?.links || []).filter(l => day === 'all' || l.day === day)
    .sort((a, b) => b.clicks - a.clicks).slice(0, 25).map((l, i) => ({ ...l, key: `${l.day}-${i}` }));

  const lastEstimate = sends.filter(s => s.estimated).map(s => s.send_date).sort().pop();

  if (!sends.length) return <Empty text="No FrontBurner sends yet." />;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
      <p style={{ fontSize: 13, color: 'var(--text-secondary)', margin: 0 }}>
        {nl.cadence}. An automatic digest of the day's FrontBurner posts, so this page ranks stories instead of sections.
        {lastEstimate && ` Sends through ${fmtDateY(lastEstimate)} are estimated from the hand-built report's weekday email totals, so they have no unsubscribe or reading-time data.`}
      </p>

      <MonthRange months={months} from={from} to={to} onChange={setRange}>
        <Seg label="Weekday" value={day} onChange={setDay} options={[['all', 'All days'], ...DAYS.map(d => [d, d])]} />
      </MonthRange>

      <Kpis items={[
        { label: 'Sends', value: fmtInt(t?.n), sub: day === 'all' ? 'in view' : `${day}days in view` },
        { label: 'Avg. delivered', value: fmtInt(t?.avgDelivered), sub: 'per send' },
        { label: 'Open rate', value: fmtPct(t?.open), sub: 'bots excluded' },
        { label: 'Click-through', value: fmtPct(t?.ctr), sub: 'unique clicks ÷ opens' },
        { label: 'Unique clicks', value: fmtInt(t?.clicks), sub: `${fmtInt(t?.clicksPerSend)} per send` },
        { label: 'Unsubscribe rate', value: fmtPct(t?.unsub, 2), sub: t?.unsubs ? `${fmtInt(t.unsubs)} unsubscribes` : 'from weekday reports' },
      ]} />

      <div style={grid2}>
        <Card title="Open rate by send" note="Bots excluded. The dashed line is the average for the sends in view.">
          <SendLine data={perSend.map(s => ({ date: s.send_date, value: s.open, subject: s.subject }))} name="Open rate" fmt={(v) => fmtPct(v)} events={ev} average />
        </Card>
        <Card title="Unique clicks by send" note="Readers who clicked at least one story.">
          <SendLine data={perSend.map(s => ({ date: s.send_date, value: s.uclicks, subject: s.subject }))} name="Unique clicks" fmt={fmtInt} events={ev} bars />
        </Card>
        <Card title="Open rate by weekday" note="Across the months in view, all weekdays.">
          <CatBars data={byDay} fmt={(v) => fmtPct(v)} />
        </Card>
        <Card title="How long readers spend" note="Share of opens read, skimmed or glanced, for sends synced from HubSpot.">
          <DepthBars data={inView} />
        </Card>
      </div>

      <Card title="Most-clicked stories" note="Clicks (bots excluded) on each story across the synced sends in view. A story that ran in several sends adds up.">
        {top.length ? (
          <SortTable rows={top} initialSort={{ key: 'clicks', dir: -1 }} maxHeight={420} columns={[
            { key: 'title', label: 'Story', render: (r) => <a href={`https://${r.url}`} target="_blank" rel="noreferrer">{r.title}</a> },
            { key: 'first', label: 'First sent', render: (r) => fmtDateY(r.first) },
            { key: 'clicks', label: 'Clicks', num: true, fmt: fmtInt },
          ]} />
        ) : <Empty text="No synced sends in view yet." />}
        {imported.length > 0 && (
          <>
            <h4 style={{ fontSize: 13, marginTop: 8 }}>Top stories from the hand-built report (Aug 24 to Oct 29, by weekday email)</h4>
            <SortTable rows={imported} initialSort={{ key: 'clicks', dir: -1 }} maxHeight={320} columns={[
              { key: 'story', label: 'Story', render: (r) => r.url ? <a href={r.url} target="_blank" rel="noreferrer">{r.story}</a> : r.story },
              { key: 'day', label: 'Day' },
              { key: 'clicks', label: 'Clicks', num: true, fmt: fmtInt },
            ]} />
          </>
        )}
      </Card>

      <Card title="Every send" note="Click a column to sort.">
        <SortTable rows={perSend.map(s => ({ ...s, key: s.send_date }))} initialSort={{ key: 'send_date', dir: -1 }} columns={[
          { key: 'send_date', label: 'Date', render: (r) => `${fmtDateY(r.send_date)} (${r.day})` },
          { key: 'subject', label: 'Subject line', render: (r) => r.subject || '—' },
          { key: 'delivered', label: 'Delivered', num: true, fmt: fmtInt },
          { key: 'open', label: 'Open rate', num: true, fmt: (v) => fmtPct(v) },
          { key: 'ctr', label: 'Click-through', num: true, fmt: (v) => fmtPct(v) },
          { key: 'uclicks', label: 'Unique clicks', num: true, fmt: fmtInt },
          { key: 'estimated', label: 'Source', render: (r) => (r.estimated ? 'Estimate' : r.source === 'api' ? 'HubSpot sync' : 'Report') },
        ]} />
        <p style={{ fontSize: 12, color: 'var(--text-muted)', margin: 0 }}>{sourceNote(sends, nl.name)}</p>
      </Card>
    </div>
  );
}
