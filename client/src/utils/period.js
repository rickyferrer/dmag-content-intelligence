// Client copy of previousPeriodRange in server/utils/period.js, so the date
// picker can name the comparison dates before a range is applied. The server
// does the actual comparing — keep the two in step.
const DAY_MS = 24 * 60 * 60 * 1000;

export function previousPeriodRange(dateFrom, dateTo) {
  if (!dateFrom || !dateTo) return null;
  const from = new Date(dateFrom + 'T00:00:00Z');
  const to = new Date(dateTo + 'T00:00:00Z');
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) return null;
  const durationDays = Math.max(1, Math.round((to.getTime() - from.getTime()) / DAY_MS));
  const priorTo = new Date(from.getTime() - DAY_MS);
  const priorFrom = new Date(priorTo.getTime() - durationDays * DAY_MS);
  return { from: priorFrom.toISOString().slice(0, 10), to: priorTo.toISOString().slice(0, 10) };
}
