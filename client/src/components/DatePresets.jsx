import React, { useState, useEffect, useLayoutEffect, useRef } from 'react';
import { useComparisons } from '../context/ComparisonContext.jsx';
import { previousPeriodRange } from '../utils/period.js';
import RangeCalendar from './RangeCalendar.jsx';

export const DEFAULT_PRESET = '30d';

const PRESETS = [
  { label: 'All time',      value: 'all' },
  { label: 'Today',         value: 'today' },
  { label: 'Yesterday',     value: 'yesterday' },
  { label: 'Last 7 days',   value: '7d' },
  { label: 'Last 28 days',  value: '28d' },
  { label: 'Last 30 days',  value: '30d' },
  { label: 'Last 90 days',  value: '90d' },
  { label: 'This year',     value: 'year' },
  { label: 'Custom',        value: 'custom' },
];

// Format the LOCAL calendar date as YYYY-MM-DD. Deliberately not
// `d.toISOString().slice(0, 10)` — that converts to UTC first, which shifts
// the date by one for any timezone west of UTC once local time passes into
// evening (e.g. after ~7pm Central), silently turning "Today"/"Yesterday"
// into the wrong day and filtering out all of that day's real content.
function fmt(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function resolveDates(value) {
  const today = new Date();
  const ago = (n) => { const d = new Date(today); d.setDate(d.getDate() - n); return d; };

  switch (value) {
    case 'all':       return { from: '', to: '' };
    case 'today':     return { from: fmt(today), to: fmt(today) };
    case 'yesterday': return { from: fmt(ago(1)), to: fmt(ago(1)) };
    case '7d':        return { from: fmt(ago(6)),  to: fmt(today) };
    case '28d':       return { from: fmt(ago(27)), to: fmt(today) };
    case '30d':       return { from: fmt(ago(29)), to: fmt(today) };
    case '90d':       return { from: fmt(ago(89)), to: fmt(today) };
    case 'year':      return { from: `${today.getFullYear()}-01-01`, to: fmt(today) };
    case 'custom':    return { from: fmt(ago(29)), to: fmt(today) }; // sensible starting point
    default:          return { from: '', to: '' };
  }
}

const presetLabel = (value) => PRESETS.find(p => p.value === value)?.label || 'Custom';

function formatDay(day, withYear = true) {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString('en-US', { month: 'short', day: 'numeric', ...(withYear ? { year: 'numeric' } : {}) });
}

function formatRange(from, to) {
  if (from && to) {
    if (from === to) return formatDay(from);
    return `${formatDay(from, from.slice(0, 4) !== to.slice(0, 4))} – ${formatDay(to)}`;
  }
  if (from) return `From ${formatDay(from)}`;
  if (to) return `Through ${formatDay(to)}`;
  return '';
}

// What the +/-% badges are measured against for a given range, mirroring what
// the server does. 'period' is the equal-length range just before; 'snapshot'
// is Sources' fallback, which compares against the data as it stood on the
// start date. Null when there's nothing to compare with.
function comparisonFor(mode, from, to) {
  if (mode === 'snapshot') return from ? { text: `snapshot of ${formatDay(from)}`, from, to: '' } : null;
  const prev = previousPeriodRange(from, to);
  return prev ? { text: formatRange(prev.from, prev.to), ...prev } : null;
}

const monthOf = (day) => {
  const [y, m] = (day || fmt(new Date())).split('-').map(Number);
  return { y, m: m - 1 };
};

function DateField({ label, value, onChange }) {
  return (
    <label style={{ display: 'flex', flexDirection: 'column', gap: 3, flex: 1, minWidth: 0, fontSize: 11, color: 'var(--text-muted)' }}>
      {label}
      <input
        type="date"
        value={value || ''}
        disabled={!onChange}
        onChange={onChange ? e => onChange(e.target.value) : undefined}
        style={{ width: '100%', padding: '5px 8px', fontSize: 12, ...(onChange ? {} : { background: 'var(--bg-base)', color: 'var(--text-secondary)' }) }}
      />
    </label>
  );
}

function Switch({ checked, onChange, label }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      onClick={() => onChange(!checked)}
      style={{
        display: 'flex', alignItems: 'center', justifyContent: 'space-between', width: '100%',
        border: 'none', background: 'transparent', padding: '6px 14px', color: 'var(--text-primary)', fontWeight: 500,
      }}
    >
      {label}
      <span aria-hidden="true" style={{
        position: 'relative', width: 34, height: 18, borderRadius: 9, flexShrink: 0,
        background: checked ? 'var(--accent-gold)' : 'var(--border)', transition: 'background 0.15s',
      }}>
        <span style={{
          position: 'absolute', top: 2, left: checked ? 18 : 2, width: 14, height: 14,
          borderRadius: '50%', background: '#fff', transition: 'left 0.15s',
        }} />
      </span>
    </button>
  );
}

// The open dropdown. Everything in it is a draft until Apply, so Cancel,
// Escape and clicking away leave the filters (and the compare setting) alone.
function Picker({ value, from, to, compare, onApply, onCancel }) {
  const { showComparisons } = useComparisons();
  const [draft, setDraft] = useState({ preset: value, from: from || '', to: to || '', show: showComparisons });
  const [month, setMonth] = useState(() => monthOf(to));
  const [anchor, setAnchor] = useState(null); // first day clicked, while waiting for the second
  const [shift, setShift] = useState(0);
  const ref = useRef(null);
  const today = fmt(new Date());

  // Keep the dropdown on screen when the trigger sits near the right edge.
  useLayoutEffect(() => {
    const el = ref.current;
    const anchorLeft = el.parentElement.getBoundingClientRect().left;
    const overflow = anchorLeft + el.offsetWidth + 12 - document.documentElement.clientWidth;
    setShift(Math.max(12 - anchorLeft, Math.min(0, -overflow)));
    el.focus({ preventScroll: true });
    el.scrollIntoView({ block: 'nearest' });
  }, []);

  const pickPreset = (preset) => {
    // "Custom" starts from whatever range is already picked.
    const dates = preset === 'custom' && draft.from && draft.to ? draft : resolveDates(preset);
    setDraft(d => ({ ...d, preset, from: dates.from, to: dates.to }));
    setMonth(monthOf(dates.to));
    setAnchor(null);
  };

  const setDate = (key, day) => {
    setDraft(d => ({ ...d, preset: 'custom', [key]: day }));
    if (day >= '2000-01-01') setMonth(monthOf(day)); // ignore half-typed years
    setAnchor(null);
  };

  const pickDay = (day) => {
    const [a, b] = anchor ? [anchor, day].sort() : [day, day];
    setDraft(d => ({ ...d, preset: 'custom', from: a, to: b }));
    setAnchor(anchor ? null : day);
  };

  const invalid = !!draft.from && !!draft.to && draft.from > draft.to;
  const compared = compare && !invalid ? comparisonFor(compare, draft.from, draft.to) : null;
  const heading = { fontSize: 12, fontWeight: 600, color: 'var(--text-primary)' };

  return (
    <div
      ref={ref}
      role="dialog"
      aria-label="Date range"
      tabIndex={-1}
      style={{
        position: 'absolute', top: 'calc(100% + 4px)', left: shift, zIndex: 45,
        width: 520, maxWidth: 'calc(100vw - 24px)', outline: 'none',
        background: 'var(--bg-surface)', border: '1px solid var(--border)', borderRadius: 8,
        boxShadow: '0 12px 32px rgba(0,0,0,0.16)', textAlign: 'left',
      }}
    >
      <div style={{ display: 'flex' }}>
        <div style={{ width: 200, flexShrink: 0, borderRight: '1px solid var(--border)', padding: '6px 0' }}>
          {PRESETS.map(p => {
            const active = draft.preset === p.value;
            return (
              <button
                key={p.value}
                type="button"
                aria-pressed={active}
                onClick={() => pickPreset(p.value)}
                style={{
                  display: 'block', width: '100%', textAlign: 'left', border: 'none', padding: '6px 14px',
                  background: active ? 'var(--accent-gold-bg)' : 'transparent',
                  color: active ? 'var(--accent-gold)' : 'var(--text-primary)',
                }}
              >
                {p.label}
              </button>
            );
          })}
          {compare && (
            <div style={{ borderTop: '1px solid var(--border)', marginTop: 6, paddingTop: 6 }}>
              <Switch label="Compare" checked={draft.show} onChange={show => setDraft(d => ({ ...d, show }))} />
              {draft.show && (
                <div style={{ padding: '6px 14px', background: 'var(--accent-gold-bg)', color: 'var(--accent-gold)', fontSize: 13 }}>
                  {compare === 'snapshot' ? 'Earlier snapshot' : 'Previous period'}
                </div>
              )}
              <div style={{ padding: '6px 14px 2px', fontSize: 11, color: 'var(--text-muted)' }}>
                Turns +/-% badges on or off on every tab.
              </div>
            </div>
          )}
        </div>

        <div style={{ flex: 1, minWidth: 0, padding: 14, display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div style={{ display: 'flex', gap: 8 }}>
            <DateField label="Start date" value={draft.from} onChange={v => setDate('from', v)} />
            <DateField label="End date" value={draft.to} onChange={v => setDate('to', v)} />
          </div>
          {invalid && <div style={{ fontSize: 11, color: 'var(--accent-gold)' }}>The start date is after the end date.</div>}
          {compare && draft.show && !invalid && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <div style={heading}>Compare</div>
              {!compared ? (
                <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                  {draft.preset === 'all' ? 'All time has no earlier period to compare with.' : 'Pick both dates to compare.'}
                </div>
              ) : compare === 'snapshot' ? (
                <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>Against the data as it stood on {formatDay(compared.from)}.</div>
              ) : (
                <div style={{ display: 'flex', gap: 8 }}>
                  <DateField label="Start date" value={compared.from} />
                  <DateField label="End date" value={compared.to} />
                </div>
              )}
            </div>
          )}
          <RangeCalendar month={month} onMonthChange={setMonth} from={draft.from} to={draft.to} max={today} onPick={pickDay} />
        </div>
      </div>

      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, padding: '10px 14px', borderTop: '1px solid var(--border)' }}>
        <button type="button" onClick={onCancel}
          style={{ padding: '6px 14px', borderRadius: 4, border: 'none', background: 'transparent', color: 'var(--text-secondary)' }}>
          Cancel
        </button>
        <button type="button" disabled={invalid} onClick={() => onApply(draft)}
          style={{ padding: '6px 18px', borderRadius: 4, border: 'none', background: 'var(--accent-gold)', color: '#fff', fontWeight: 600, opacity: invalid ? 0.4 : 1, cursor: invalid ? 'default' : 'pointer' }}>
          Apply
        </button>
      </div>
    </div>
  );
}

// Date range selector. The range is fully controlled: the parent owns `value`
// (the preset key) plus the actual `from`/`to` date strings. This matters
// because a parent that conditionally unmounts its tree while loading (e.g.
// `if (loading) return <Spinner/>`) would otherwise wipe out any internal
// selection state on every reload, visually resetting the selector back to its
// default even though the real filter values were fine.
//
// `compare` is set by views that show +/-% badges ('period', or 'snapshot' —
// see comparisonFor) and adds the app-wide compare switch to the dropdown.
export default function DatePresets({ value, from, to, onChange, compare }) {
  const { showComparisons, setShowComparisons } = useComparisons();
  const [open, setOpen] = useState(false);
  const rootRef = useRef(null);
  const triggerRef = useRef(null);

  const close = () => { setOpen(false); triggerRef.current?.focus({ preventScroll: true }); };

  useEffect(() => {
    if (!open) return undefined;
    const onMouseDown = (e) => { if (!rootRef.current.contains(e.target)) setOpen(false); };
    const onKeyDown = (e) => { if (e.key === 'Escape') close(); };
    document.addEventListener('mousedown', onMouseDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onMouseDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  const apply = (draft) => {
    if (compare) setShowComparisons(draft.show);
    if (draft.preset !== value || draft.from !== (from || '') || draft.to !== (to || '')) {
      onChange(draft.preset, draft.from, draft.to);
    }
    close();
  };

  const range = value === 'all' ? '' : formatRange(from, to);
  const compared = compare && showComparisons ? comparisonFor(compare, from, to) : null;

  return (
    <div ref={rootRef} style={{ position: 'relative' }}>
      <button
        ref={triggerRef}
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen(o => !o)}
        style={{
          display: 'flex', alignItems: 'center', gap: 10, minHeight: 32, padding: '3px 10px',
          background: 'var(--bg-surface)', border: `1px solid ${open ? 'var(--accent-gold)' : 'var(--border)'}`,
          borderRadius: 4, color: 'var(--text-primary)', textAlign: 'left', whiteSpace: 'nowrap',
        }}
      >
        <span style={{ display: 'flex', flexDirection: 'column', lineHeight: 1.35 }}>
          <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            {range ? (
              <>
                <span style={{ fontSize: 10, fontWeight: 600, color: 'var(--text-secondary)', background: 'var(--bg-elevated)', borderRadius: 3, padding: '0 5px' }}>
                  {presetLabel(value)}
                </span>
                {range}
              </>
            ) : presetLabel(value)}
          </span>
          {compared && (
            <span style={{ fontSize: 11, color: 'var(--text-secondary)' }}>Compare: {compared.text}</span>
          )}
        </span>
        <span aria-hidden="true" style={{ marginLeft: 'auto', fontSize: 9, color: 'var(--text-muted)' }}>▼</span>
      </button>
      {open && <Picker value={value} from={from} to={to} compare={compare} onApply={apply} onCancel={close} />}
    </div>
  );
}
