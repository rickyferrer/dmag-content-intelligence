import React, { useMemo, useState } from 'react';
import { Card, Seg, Kpis, grid2, SendLine, CatBars, DepthBars, SortTable, MonthRange, Empty, ACCENT } from './ui.jsx';
import { fmtInt, fmtPct, fmtDate, fmtDateY, monthLabel, monthShort, sendRates, totals, sectionTotals } from '../../utils/newsletters.js';

export const EVENT_SHORT = { '2026-07-16': 'Bot filter', '2026-08-15': 'List cleanup' };

export function useMonthRange(sends) {
  const months = useMemo(() => [...new Set(sends.map(s => s.send_date.slice(0, 7)))].sort().map(m => ({ value: m, label: monthLabel(m) })), [sends]);
  const [range, setRange] = useState(null);
  const from = range?.[0] ?? months[0]?.value;
  const to = range?.[1] ?? months[months.length - 1]?.value;
  const [a, b] = from <= to ? [from, to] : [to, from];
  const inView = sends.filter(s => s.send_date.slice(0, 7) >= a && s.send_date.slice(0, 7) <= b);
  return { months, from, to, setRange: (x, y) => setRange([x, y]), inView };
}

export function sourceNote(sends, name) {
  const imp = sends.filter(s => s.source === 'import');
  const api = sends.filter(s => s.source === 'api');
  const parts = [];
  if (imp.length) parts.push(`${imp.length} sends from the hand-built HubSpot report (${fmtDateY(imp[0].send_date)} to ${fmtDateY(imp[imp.length - 1].send_date)})`);
  if (api.length) parts.push(`${api.length} synced from HubSpot (${fmtDateY(api[0].send_date)} to ${fmtDateY(api[api.length - 1].send_date)})`);
  return `${name}: ${parts.join(', plus ') || 'no sends yet'}. Rates exclude bots.`;
}

export default function NewsletterDetail({ nl, sends, sectionsBySend, events }) {
  const { months, from, to, setRange, inView } = useMonthRange(sends);
  const [metric, setMetric] = useState('share');
  const [picked, setPicked] = useState(null);
  const [query, setQuery] = useState('');
  const ev = events.map(e => ({ ...e, short: EVENT_SHORT[e.date] }));

  const t = totals(inView);
  const sec = sectionTotals(inView.map(s => s.send_date), sectionsBySend, nl.sectionOrder);
  const maxShare = Math.max(1, ...sec.rows.map(r => r.share));
  const pickedName = picked && sec.rows.some(r => r.section === picked) ? picked : sec.rows[0]?.section;

  const perSend = inView.map(s => ({ ...s, ...sendRates(s) }));
  const byMonth = Object.entries(inView.reduce((m, s) => { const k = s.send_date.slice(0, 7); m[k] = (m[k] || 0) + (s.uclicks || 0); return m; }, {}))
    .sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => ({ label: monthShort(k), value: v }));

  const tableRows = perSend
    .filter(s => !query || (s.subject || '').toLowerCase().includes(query.toLowerCase()))
    .map(s => ({ ...s, key: s.send_date }));

  if (!sends.length) return <Empty text={`No ${nl.name} sends yet. Import the history in Settings, or wait for the HubSpot sync.`} />;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
      <p style={{ fontSize: 13, color: 'var(--text-secondary)', margin: 0 }}>
        {nl.cadence}. <b>{t?.n ?? 0}</b> sends in view, averaging <b>{fmtInt(t?.avgDelivered)}</b> delivered,
        with a <b>{fmtPct(t?.open)}</b> open rate and <b>{fmtPct(t?.ctr)}</b> click-through.
      </p>

      <MonthRange months={months} from={from} to={to} onChange={setRange} />

      <Kpis items={[
        { label: 'Sends', value: fmtInt(t?.n), sub: 'in view' },
        { label: 'Avg. delivered', value: fmtInt(t?.avgDelivered), sub: 'per send' },
        { label: 'Open rate', value: fmtPct(t?.open), sub: 'bots excluded' },
        { label: 'Click-through', value: fmtPct(t?.ctr), sub: 'unique clicks ÷ opens' },
        { label: 'Unique clicks', value: fmtInt(t?.clicks), sub: 'total' },
        { label: 'Unsubscribe rate', value: fmtPct(t?.unsub, 2), sub: `${fmtInt(t?.unsubs)} unsubscribes` },
      ]} />

      {nl.sectionOrder && (
        <Card
          title="Which sections earn the clicks"
          right={<Seg label="Heat map metric" value={metric} onChange={setMetric} options={[['share', 'Share of clicks'], ['clicks', 'Est. clicks']]} />}
          note="Sections in the order they appear in the email. Darker, longer bars drew more of the clicks across the sends in view. Select a section to see it send by send."
        >
          {sec.rows.length === 0 ? <Empty text="No section data for these sends." /> : (
            <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 420px) minmax(0, 1fr)', gap: 24, alignItems: 'start' }}>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                <div style={{ fontSize: 12, color: 'var(--text-muted)', marginBottom: 4 }}>{fmtInt(sec.total)} est. clicks across {sec.sends} sends</div>
                {sec.rows.map(r => {
                  const strength = r.share / maxShare;
                  const on = r.section === pickedName;
                  return (
                    <button key={r.section} type="button" aria-pressed={on} onClick={() => setPicked(r.section)}
                      style={{
                        all: 'unset', boxSizing: 'border-box', cursor: 'pointer', position: 'relative', overflow: 'hidden',
                        display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10,
                        padding: '6px 12px', minHeight: 30 + strength * 26, borderRadius: 6, fontSize: 13,
                        background: `color-mix(in srgb, ${ACCENT} ${Math.round(8 + strength * 80)}%, #fff)`,
                        color: strength > 0.45 ? '#fff' : 'var(--text-primary)',
                        boxShadow: on ? '0 0 0 2px var(--text-primary)' : 'none',
                      }}>
                      <span>{r.section}</span>
                      <span style={{ fontFamily: 'var(--font-mono)', fontSize: 12.5 }}>{metric === 'share' ? fmtPct(r.share) : fmtInt(r.clicks)}</span>
                    </button>
                  );
                })}
              </div>
              <SectionDetail name={pickedName} sends={inView} sectionsBySend={sectionsBySend} />
            </div>
          )}
        </Card>
      )}

      <div style={grid2}>
        <Card title="Click-through by send" note="Unique clicks ÷ opens. The dashed line is the straight-line trend over the sends in view. HubSpot began filtering bot clicks on July 16, which lowered click-through from then on.">
          <SendLine data={perSend.map(s => ({ date: s.send_date, value: s.ctr, subject: s.subject }))} name="Click-through" fmt={(v) => fmtPct(v)} events={ev} trend />
        </Card>
        <Card title="Delivered per send" note="List size at send time. The August 15 cleanup removed unengaged contacts.">
          <SendLine data={perSend.map(s => ({ date: s.send_date, value: s.delivered, subject: s.subject }))} name="Delivered" fmt={fmtInt} events={ev} />
        </Card>
        <Card title="Open rate by send" note="Bots excluded. The dashed line is the average for the sends in view.">
          <SendLine data={perSend.map(s => ({ date: s.send_date, value: s.open, subject: s.subject }))} name="Open rate" fmt={(v) => fmtPct(v)} events={ev} average />
        </Card>
        <Card title="Unique clicks by month" note="Total unique clicks from the sends in view, by the month they were sent.">
          <CatBars data={byMonth} fmt={fmtInt} />
        </Card>
        <Card title="Unsubscribes per send" note="Unsubscribes attributed to each send.">
          <SendLine data={perSend.map(s => ({ date: s.send_date, value: s.unsubs, subject: s.subject }))} name="Unsubscribes" fmt={fmtInt} events={ev} bars />
        </Card>
        <Card title="How long readers spend" note="Share of opens that were read, skimmed or glanced. Before HubSpot's July 16 bot filter, scanner opens were counted as reads, so earlier sends show far more reading.">
          <DepthBars data={inView} />
        </Card>
      </div>

      <Card
        title="Every send"
        right={<input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search subject lines" aria-label="Search subject lines"
          style={{ padding: '6px 10px', border: '1px solid var(--border)', borderRadius: 5, fontSize: 12.5, minWidth: 220 }} />}
        note="Click a column to sort. Dates link to the send's web version where HubSpot has one."
      >
        <SortTable
          rows={tableRows}
          initialSort={{ key: 'send_date', dir: -1 }}
          columns={[
            { key: 'send_date', label: 'Date', render: (r) => r.web_url ? <a href={r.web_url} target="_blank" rel="noreferrer">{fmtDateY(r.send_date)}</a> : fmtDateY(r.send_date) },
            { key: 'subject', label: 'Subject line', render: (r) => r.subject || '—' },
            { key: 'delivered', label: 'Delivered', num: true, fmt: fmtInt },
            { key: 'open', label: 'Open rate', num: true, fmt: (v) => fmtPct(v) },
            { key: 'ctr', label: 'Click-through', num: true, fmt: (v) => fmtPct(v) },
            { key: 'uclicks', label: 'Unique clicks', num: true, fmt: fmtInt },
            { key: 'unsubs', label: 'Unsubs', num: true, fmt: fmtInt },
          ]}
        />
        <p style={{ fontSize: 12, color: 'var(--text-muted)', margin: 0 }}>{sourceNote(sends, nl.name)}</p>
      </Card>
    </div>
  );
}

function SectionDetail({ name, sends, sectionsBySend }) {
  if (!name) return null;
  const rows = sends.map(s => {
    const secs = sectionsBySend.get(s.send_date) || [];
    const total = secs.reduce((a, x) => a + (x.clicks || 0), 0);
    const hit = secs.find(x => x.section === name);
    return hit && total ? { date: s.send_date, subject: s.subject, clicks: hit.clicks, share: (hit.clicks / total) * 100 } : null;
  }).filter(Boolean);
  const best = [...rows].sort((a, b) => b.share - a.share).slice(0, 5);
  const avg = rows.length ? rows.reduce((a, r) => a + r.share, 0) / rows.length : null;
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10, minWidth: 0 }}>
      <h4 style={{ fontFamily: 'var(--font-display)', fontSize: 18, fontWeight: 400 }}>{name}</h4>
      <div style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
        In {rows.length} of {sends.length} sends, averaging <b>{fmtPct(avg)}</b> of each send's clicks.
      </div>
      <SendLine data={rows.map(r => ({ date: r.date, value: r.share, subject: r.subject }))} name="Share of clicks" fmt={(v) => fmtPct(v)} height={170} />
      {best.length > 0 && (
        <div>
          <div style={{ fontSize: 12, color: 'var(--text-muted)', marginBottom: 4 }}>Its strongest sends</div>
          <ol style={{ margin: 0, paddingLeft: 18, display: 'flex', flexDirection: 'column', gap: 4, fontSize: 13 }}>
            {best.map(r => (
              <li key={r.date}>
                <span style={{ fontFamily: 'var(--font-mono)', fontSize: 12, color: 'var(--text-muted)' }}>{fmtDate(r.date)} · {fmtPct(r.share)} · {fmtInt(r.clicks)} clicks</span>
                <div>{r.subject}</div>
              </li>
            ))}
          </ol>
        </div>
      )}
    </div>
  );
}
