// Shared math for the Newsletters tab. Every rate is computed from summed
// counts, never by averaging per-send rates, so a small send can't swing a
// period's rate:
//   open rate      = unique opens ÷ delivered
//   click-through  = unique clicks ÷ unique opens
//   click rate     = unique clicks ÷ delivered (Sales view)
//   unsubscribe    = unsubscribes ÷ delivered
// `bots` picks the bots-included counts (Sales view) instead of the filtered
// ones used everywhere else.

const MS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

export const fmtInt = (v) => (v == null || Number.isNaN(v) ? '—' : Math.round(v).toLocaleString('en-US'));
export const fmtPct = (v, d = 1) => (v == null || !Number.isFinite(v) ? '—' : `${v.toFixed(d)}%`);
export const fmtDate = (s) => { const d = new Date(`${s}T12:00:00Z`); return `${MS[d.getUTCMonth()]} ${d.getUTCDate()}`; };
export const fmtDateY = (s) => `${fmtDate(s)}, ${s.slice(0, 4)}`;
export const monthLabel = (ym) => `${MONTHS[Number(ym.slice(5, 7)) - 1]} ${ym.slice(0, 4)}`;
export const monthShort = (ym) => `${MS[Number(ym.slice(5, 7)) - 1]} ${ym.slice(2, 4)}`;
export const ts = (date) => Date.parse(`${date}T12:00:00Z`);

export const opens = (r, bots) => (bots ? r.uopens_all : r.uopens);
export const clicks = (r, bots) => (bots ? r.uclicks_all : r.uclicks);
export const totalClicks = (r, bots) => (bots ? r.tclicks_all : r.tclicks);

const sum = (rows, f) => rows.reduce((a, r) => a + (f(r) ?? 0), 0);

export function sendRates(r, bots = false) {
  const o = opens(r, bots), c = clicks(r, bots);
  return {
    open: r.delivered && o != null ? (o / r.delivered) * 100 : null,
    ctr: o && c != null ? (c / o) * 100 : null,
    clickRate: r.delivered && c != null ? (c / r.delivered) * 100 : null,
    unsub: r.delivered && r.unsubs != null ? (r.unsubs / r.delivered) * 100 : null,
  };
}

// fallbackUnsub: FrontBurner's estimated sends carry no unsubscribes, so its
// rate comes from the imported weekday reports instead.
export function totals(rows, { bots = false, fallbackUnsub = null } = {}) {
  if (!rows.length) return null;
  const withOpens = rows.filter(r => r.delivered && opens(r, bots) != null);
  const withClicks = withOpens.filter(r => clicks(r, bots) != null);
  const withUnsubs = rows.filter(r => r.delivered && r.unsubs != null);
  const delivered = sum(withOpens, r => r.delivered);
  const o = sum(withOpens, r => opens(r, bots));
  const c = sum(withClicks, r => clicks(r, bots));
  const latest = rows.reduce((a, r) => (r.send_date > a.send_date ? r : a), rows[0]);
  return {
    n: rows.length,
    delivered: sum(rows, r => r.delivered),
    avgDelivered: sum(rows, r => r.delivered) / rows.filter(r => r.delivered).length || null,
    opens: o,
    clicks: c,
    unsubs: sum(withUnsubs, r => r.unsubs),
    open: delivered ? (o / delivered) * 100 : null,
    ctr: o ? (c / sum(withClicks, r => opens(r, bots))) * 100 : null,
    clickRate: delivered ? (c / sum(withClicks, r => r.delivered)) * 100 : null,
    unsub: withUnsubs.length ? (sum(withUnsubs, r => r.unsubs) / sum(withUnsubs, r => r.delivered)) * 100 : fallbackUnsub,
    unsubPartial: withUnsubs.length > 0 && withUnsubs.length < rows.length,
    latestList: latest.delivered,
    clicksPerSend: withClicks.length ? c / withClicks.length : null,
    opensPerSend: withOpens.length ? o / withOpens.length : null,
  };
}

// FrontBurner's unsubscribe rate from its imported weekday reports.
export function frontburnerUnsubRate(fbImport) {
  const rep = fbImport?.reports;
  if (!rep?.length) return null;
  const d = rep.reduce((a, r) => a + (r.delivered || 0), 0);
  const u = rep.reduce((a, r) => a + (r.unsubscribes || 0), 0);
  return d ? (u / d) * 100 : null;
}

// Section clicks summed over the given sends, in email order.
//   bySend: Map(send_date → [{section, clicks, clicks_all}])
export function sectionTotals(dates, bySend, order, bots = false) {
  const t = new Map();
  let sends = 0;
  for (const d of dates) {
    const secs = bySend.get(d);
    if (!secs?.length) continue;
    sends++;
    for (const s of secs) t.set(s.section, (t.get(s.section) || 0) + ((bots ? s.clicks_all : s.clicks) || 0));
  }
  const total = [...t.values()].reduce((a, b) => a + b, 0);
  const names = [...(order || []).filter(s => t.has(s)), ...[...t.keys()].filter(s => !(order || []).includes(s))];
  return { sends, total, rows: names.map(s => ({ section: s, clicks: t.get(s), share: total ? (t.get(s) / total) * 100 : 0 })) };
}

export function last3MonthsStart(today = new Date()) {
  const d = new Date(today);
  d.setMonth(d.getMonth() - 3);
  return d.toISOString().slice(0, 10);
}
