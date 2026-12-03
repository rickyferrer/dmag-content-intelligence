import React from 'react';
import {
  ComposedChart, Line, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, ReferenceLine, BarChart, Cell,
} from 'recharts';
import { fmtDate, ts } from '../../utils/newsletters.js';

export const ACCENT = '#ff291c';
export const ACCENT_SOFT = '#ffb3ad';
export const MUTED = '#c9c6c3';

export function Card({ title, note, children, right, style }) {
  return (
    <section style={{ background: 'var(--bg-surface)', border: '1px solid var(--border)', borderRadius: 8, padding: '16px 18px', minWidth: 0, display: 'flex', flexDirection: 'column', gap: 10, ...style }}>
      {(title || right) && (
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
          {title && <h3 style={{ fontFamily: 'var(--font-display)', fontSize: 18, fontWeight: 400, color: 'var(--text-primary)' }}>{title}</h3>}
          {right}
        </div>
      )}
      {note && <p style={{ fontSize: 12.5, color: 'var(--text-secondary)', margin: 0 }}>{note}</p>}
      {children}
    </section>
  );
}

export function Seg({ options, value, onChange, label }) {
  return (
    <div role="group" aria-label={label} style={{ display: 'inline-flex', border: '1px solid var(--border)', borderRadius: 6, overflow: 'hidden' }}>
      {options.map(([v, l]) => (
        <button
          key={v}
          type="button"
          aria-pressed={value === v}
          onClick={() => onChange(v)}
          style={{
            border: 0, padding: '5px 11px', fontSize: 12, cursor: 'pointer',
            background: value === v ? 'var(--accent-gold)' : 'transparent',
            color: value === v ? '#fff' : 'var(--text-secondary)',
          }}
        >
          {l}
        </button>
      ))}
    </div>
  );
}

export function Kpis({ items }) {
  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 1, background: 'var(--border)', border: '1px solid var(--border)', borderRadius: 8, overflow: 'hidden' }}>
      {items.map(k => (
        <div key={k.label} style={{ background: 'var(--bg-surface)', padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: 2 }}>
          <span style={{ fontSize: 11, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.02em' }}>{k.label}</span>
          <b style={{ fontFamily: 'var(--font-mono)', fontWeight: 500, fontSize: 24, color: 'var(--text-primary)' }}>{k.value}</b>
          {k.sub && <small style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>{k.sub}</small>}
        </div>
      ))}
    </div>
  );
}

export const grid2 = { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 440px), 1fr))', gap: 16 };

const tickDate = (t) => fmtDate(new Date(t).toISOString().slice(0, 10));
const axisStyle = { fontSize: 11, fill: 'var(--text-muted)' };

// Recharts passes its own `label` (the hovered x value) to custom tooltip
// content and it overrides ours, so the heading function is `headingFor`.
function TipBox({ active, payload, fmt, headingFor }) {
  if (!active || !payload?.length) return null;
  const p = payload[0].payload;
  const show = typeof fmt === 'function' ? fmt : (v) => v;
  return (
    <div style={{ background: 'var(--bg-surface)', border: '1px solid var(--border)', borderRadius: 6, padding: '7px 9px', fontSize: 12, boxShadow: '0 4px 14px rgb(0 0 0 / .12)', maxWidth: 280 }}>
      <div style={{ fontFamily: 'var(--font-mono)', fontSize: 11, color: 'var(--text-muted)' }}>{typeof headingFor === 'function' ? headingFor(p) : fmtDate(p.date)}</div>
      {payload.filter(x => x.dataKey !== 'trend' && x.value != null).map(x => (
        <div key={x.dataKey}>{x.name}: <b>{show(x.value)}</b></div>
      ))}
      {p.subject && <div style={{ color: 'var(--text-secondary)', marginTop: 2 }}>{p.subject}</div>}
    </div>
  );
}

// Per-send line on a real time axis, so uneven gaps between sends show as
// gaps and the hub-wide event dates can be marked.
//   data: [{ date, value, subject? }]
export function SendLine({ data, name, fmt, events = [], trend = false, average = false, height = 220, bars = false }) {
  const pts = data.map(d => ({ ...d, t: ts(d.date) }));
  if (trend && pts.length > 1) {
    const ys = pts.filter(p => p.value != null);
    const n = ys.length, mx = ys.reduce((a, p) => a + p.t, 0) / n, my = ys.reduce((a, p) => a + p.value, 0) / n;
    const den = ys.reduce((a, p) => a + (p.t - mx) ** 2, 0);
    const b = den ? ys.reduce((a, p) => a + (p.t - mx) * (p.value - my), 0) / den : 0;
    pts.forEach(p => { p.trend = my + b * (p.t - mx); });
  }
  const vals = pts.map(p => p.value).filter(v => v != null);
  const avg = vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
  const lo = pts.length ? pts[0].t : 0, hi = pts.length ? pts[pts.length - 1].t : 0;
  if (!pts.length) return <Empty />;
  return (
    <div style={{ width: '100%', height }}>
      <ResponsiveContainer>
        <ComposedChart data={pts} margin={{ top: 8, right: 12, bottom: 0, left: 0 }}>
          <CartesianGrid stroke="var(--border-subtle)" vertical={false} />
          <XAxis dataKey="t" type="number" scale="time" domain={[lo, hi]} tickFormatter={tickDate} tick={axisStyle} minTickGap={28} />
          <YAxis tickFormatter={fmt} tick={axisStyle} width={54} />
          <Tooltip content={<TipBox fmt={fmt} />} />
          {/* The two event dates are a month apart, so the first label sits
              left of its line and the next to the right, or they collide. */}
          {events.filter(e => ts(e.date) > lo && ts(e.date) < hi).map((e, i) => (
            <ReferenceLine key={e.date} x={ts(e.date)} stroke="var(--text-muted)" strokeDasharray="2 3" label={{ value: e.short || '', position: i % 2 ? 'insideTopLeft' : 'insideTopRight', fontSize: 10, fill: 'var(--text-muted)' }} />
          ))}
          {average && avg != null && <ReferenceLine y={avg} stroke={ACCENT} strokeDasharray="5 4" strokeOpacity={0.6} />}
          {bars
            ? <Bar dataKey="value" name={name} fill={ACCENT} radius={[2, 2, 0, 0]} maxBarSize={14} />
            : <Line dataKey="value" name={name} stroke={ACCENT} strokeWidth={2} dot={{ r: 2.5, fill: ACCENT }} activeDot={{ r: 4 }} connectNulls isAnimationActive={false} />}
          {trend && <Line dataKey="trend" stroke="var(--text-secondary)" strokeDasharray="5 4" dot={false} activeDot={false} isAnimationActive={false} />}
        </ComposedChart>
      </ResponsiveContainer>
    </div>
  );
}

// Category bars (months, newsletters, weekdays).
export function CatBars({ data, fmt, height = 220, highlight, layout = 'vertical-bars', avgLine }) {
  if (!data.length) return <Empty />;
  if (layout === 'horizontal') {
    return (
      <div style={{ width: '100%', height: Math.max(height, data.length * 30 + 30) }}>
        <ResponsiveContainer>
          <BarChart data={data} layout="vertical" margin={{ top: 4, right: 40, bottom: 0, left: 8 }}>
            <CartesianGrid stroke="var(--border-subtle)" horizontal={false} />
            <XAxis type="number" tickFormatter={fmt} tick={axisStyle} />
            <YAxis type="category" dataKey="label" width={150} tick={{ fontSize: 12, fill: 'var(--text-secondary)' }} />
            <Tooltip content={<TipBox fmt={fmt} headingFor={(p) => p.label} />} />
            {avgLine != null && <ReferenceLine x={avgLine} stroke="var(--text-secondary)" strokeDasharray="4 3" />}
            <Bar dataKey="value" name="Value" radius={[0, 3, 3, 0]} maxBarSize={18} label={{ position: 'right', fontSize: 11, fill: 'var(--text-secondary)', formatter: fmt }}>
              {data.map((d, i) => <Cell key={i} fill={highlight?.(d) ? ACCENT : ACCENT_SOFT} />)}
            </Bar>
          </BarChart>
        </ResponsiveContainer>
      </div>
    );
  }
  return (
    <div style={{ width: '100%', height }}>
      <ResponsiveContainer>
        <BarChart data={data} margin={{ top: 8, right: 12, bottom: 0, left: 0 }}>
          <CartesianGrid stroke="var(--border-subtle)" vertical={false} />
          <XAxis dataKey="label" tick={axisStyle} interval={data.length > 8 ? 'preserveStartEnd' : 0} minTickGap={6} />
          <YAxis tickFormatter={fmt} tick={axisStyle} width={54} />
          <Tooltip content={<TipBox fmt={fmt} headingFor={(p) => p.label} />} />
          <Bar dataKey="value" name="Value" fill={ACCENT} radius={[3, 3, 0, 0]} maxBarSize={36} />
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}

// Read / skimmed / glanced share of opens, one stacked bar per send.
export function DepthBars({ data, height = 220, events = [] }) {
  const rows = data.filter(d => d.read_pct != null).map(d => ({ ...d, label: fmtDate(d.send_date) }));
  if (!rows.length) return <Empty text="No reading-time data for these sends." />;
  return (
    <>
      <div style={{ width: '100%', height }}>
        <ResponsiveContainer>
          <BarChart data={rows} margin={{ top: 8, right: 12, bottom: 0, left: 0 }} barCategoryGap={1}>
            <CartesianGrid stroke="var(--border-subtle)" vertical={false} />
            <XAxis dataKey="label" tick={axisStyle} minTickGap={20} />
            <YAxis tickFormatter={(v) => `${v}%`} tick={axisStyle} width={46} domain={[0, 100]} ticks={[0, 25, 50, 75, 100]} />
            <Tooltip content={<DepthTip />} />
            <Bar dataKey="read_pct" stackId="d" name="Read" fill={ACCENT} isAnimationActive={false} />
            <Bar dataKey="skim_pct" stackId="d" name="Skimmed" fill={ACCENT_SOFT} isAnimationActive={false} />
            <Bar dataKey="glance_pct" stackId="d" name="Glanced" fill={MUTED} isAnimationActive={false} />
          </BarChart>
        </ResponsiveContainer>
      </div>
      <div style={{ display: 'flex', gap: 14, fontSize: 12, color: 'var(--text-secondary)' }}>
        <Swatch c={ACCENT} l="Read (8s+)" /><Swatch c={ACCENT_SOFT} l="Skimmed (2–8s)" /><Swatch c={MUTED} l="Glanced (under 2s)" />
      </div>
    </>
  );
}

function DepthTip({ active, payload }) {
  if (!active || !payload?.length) return null;
  const p = payload[0].payload;
  return (
    <div style={{ background: 'var(--bg-surface)', border: '1px solid var(--border)', borderRadius: 6, padding: '7px 9px', fontSize: 12 }}>
      <div style={{ fontFamily: 'var(--font-mono)', fontSize: 11, color: 'var(--text-muted)' }}>{fmtDate(p.send_date)}</div>
      <div>Read {p.read_pct}% · Skimmed {p.skim_pct}% · Glanced {p.glance_pct}%</div>
    </div>
  );
}

const Swatch = ({ c, l }) => <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}><span style={{ width: 11, height: 11, borderRadius: 2, background: c }} />{l}</span>;

export function Empty({ text = 'No sends in this range.' }) {
  return <div style={{ padding: '30px 0', textAlign: 'center', color: 'var(--text-muted)', fontSize: 13 }}>{text}</div>;
}

// Sortable table. columns: [{ key, label, num?, fmt?, render?, hideSm? }]
export function SortTable({ rows, columns, initialSort, maxHeight = 520, rowStyle }) {
  const [sort, setSort] = React.useState(initialSort || { key: columns[0].key, dir: -1 });
  const sorted = [...rows].sort((a, b) => {
    const x = a[sort.key], y = b[sort.key];
    if (x == null && y == null) return 0;
    if (x == null) return 1;
    if (y == null) return -1;
    return (x < y ? -1 : x > y ? 1 : 0) * sort.dir;
  });
  const th = { position: 'sticky', top: 0, background: 'var(--bg-surface)', textAlign: 'left', fontWeight: 600, fontSize: 12, borderBottom: '1px solid var(--border)', padding: '8px 10px', whiteSpace: 'nowrap', zIndex: 1 };
  const td = { padding: '7px 10px', borderBottom: '1px solid var(--border-subtle)', fontSize: 12.5, verticalAlign: 'top' };
  return (
    <div style={{ maxHeight, overflow: 'auto', border: '1px solid var(--border)', borderRadius: 6 }}>
      <table style={{ width: '100%', borderCollapse: 'collapse' }}>
        <thead>
          <tr>
            {columns.map(c => (
              <th key={c.key} style={{ ...th, textAlign: c.num ? 'right' : 'left' }} aria-sort={sort.key === c.key ? (sort.dir > 0 ? 'ascending' : 'descending') : 'none'}>
                <button type="button" onClick={() => setSort(s => ({ key: c.key, dir: s.key === c.key ? -s.dir : (c.num ? -1 : 1) }))}
                  style={{ all: 'unset', cursor: 'pointer' }}>
                  {c.label}{sort.key === c.key ? (sort.dir > 0 ? ' ↑' : ' ↓') : ''}
                </button>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {sorted.map((r, i) => (
            <tr key={r.key ?? i} style={rowStyle?.(r)}>
              {columns.map(c => (
                <td key={c.key} style={{ ...td, textAlign: c.num ? 'right' : 'left', fontVariantNumeric: c.num ? 'tabular-nums' : undefined, whiteSpace: c.num ? 'nowrap' : undefined }}>
                  {c.render ? c.render(r) : c.fmt ? c.fmt(r[c.key]) : r[c.key] ?? '—'}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function MonthRange({ months, from, to, onChange, children }) {
  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '10px 14px', alignItems: 'end', padding: '12px 14px', background: 'var(--bg-surface)', border: '1px solid var(--border)', borderRadius: 8 }}>
      {[['From', from, (v) => onChange(v, to)], ['To', to, (v) => onChange(from, v)]].map(([l, val, set]) => (
        <label key={l} style={{ display: 'flex', flexDirection: 'column', gap: 3, fontSize: 11.5, color: 'var(--text-muted)' }}>
          {l}
          <select value={val} onChange={(e) => set(e.target.value)} style={{ padding: '5px 8px', border: '1px solid var(--border)', borderRadius: 5, background: 'var(--bg-base)', fontSize: 12.5 }}>
            {months.map(m => <option key={m.value} value={m.value}>{m.label}</option>)}
          </select>
        </label>
      ))}
      <button type="button" onClick={() => onChange(months[0]?.value, months[months.length - 1]?.value)}
        style={{ padding: '6px 12px', border: '1px solid var(--border)', borderRadius: 5, background: 'transparent', fontSize: 12, cursor: 'pointer' }}>
        Reset
      </button>
      {children}
    </div>
  );
}
