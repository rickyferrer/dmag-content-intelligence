import React from 'react';

const WEEKDAYS = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];

const iso = (y, m, d) => `${y}-${String(m + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;

const monthStart = (y, m) => { const d = new Date(y, m, 1); return { y: d.getFullYear(), m: d.getMonth() }; };

const sevenColumns = { display: 'grid', gridTemplateColumns: 'repeat(7, 1fr)', rowGap: 1, textAlign: 'center' };

function Month({ y, m, from, to, max, onPick }) {
  const lead = new Date(y, m, 1).getDay();
  const days = new Date(y, m + 1, 0).getDate();
  return (
    <div style={sevenColumns}>
      {Array.from({ length: lead }, (_, i) => <span key={`lead${i}`} />)}
      {Array.from({ length: days }, (_, i) => {
        const day = iso(y, m, i + 1);
        const isEnd = day === from || day === to;
        const inRange = !!from && !!to && day > from && day < to;
        const disabled = day > max;
        return (
          <button
            key={day}
            type="button"
            disabled={disabled}
            aria-label={day}
            aria-pressed={isEnd || inRange}
            onClick={() => onPick(day)}
            style={{
              height: 24, border: 'none', padding: 0, fontSize: 12,
              borderRadius: isEnd ? 12 : 0,
              background: isEnd ? 'var(--accent-gold)' : inRange ? 'var(--accent-gold-bg)' : 'transparent',
              color: isEnd ? '#fff' : disabled ? 'var(--border)' : 'var(--text-primary)',
              fontWeight: isEnd ? 600 : 400,
              cursor: disabled ? 'default' : 'pointer',
            }}
          >
            {i + 1}
          </button>
        );
      })}
    </div>
  );
}

// Two months — `month` and the one before it, so a trailing range is visible
// across the boundary — highlighting from..to (YYYY-MM-DD strings). The parent
// owns which month is showing and what a click on a day means.
export default function RangeCalendar({ month, onMonthChange, from, to, max, onPick }) {
  const { y, m } = month;
  const atLastMonth = iso(y, m, 1) >= `${max.slice(0, 7)}-01`;
  const shown = [monthStart(y, m - 1), month];

  const arrow = (label, n, disabled) => (
    <button
      type="button"
      aria-label={label}
      disabled={disabled}
      onClick={() => onMonthChange(monthStart(y, m + n))}
      style={{
        width: 26, height: 22, border: '1px solid var(--border)', borderRadius: 4, background: 'var(--bg-surface)',
        color: 'var(--text-secondary)', cursor: disabled ? 'default' : 'pointer', opacity: disabled ? 0.35 : 1,
      }}
    >
      {n < 0 ? '‹' : '›'}
    </button>
  );

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
      <div style={{ ...sevenColumns, borderBottom: '1px solid var(--border-subtle)', paddingBottom: 2 }}>
        {WEEKDAYS.map((w, i) => <span key={i} style={{ fontSize: 10, color: 'var(--text-muted)' }}>{w}</span>)}
      </div>
      {shown.map((it, i) => (
        <React.Fragment key={`${it.y}-${it.m}`}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginTop: 2 }}>
            <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-secondary)' }}>
              {new Date(it.y, it.m, 1).toLocaleDateString('en-US', { month: 'long', year: 'numeric' })}
            </span>
            {i === 0 && (
              <span style={{ display: 'flex', gap: 4 }}>
                {arrow('Previous month', -1, false)}
                {arrow('Next month', 1, atLastMonth)}
              </span>
            )}
          </div>
          <Month y={it.y} m={it.m} from={from} to={to} max={max} onPick={onPick} />
        </React.Fragment>
      ))}
    </div>
  );
}
