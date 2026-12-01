// Engaged/active time as MM:SS (e.g. 75 seconds -> "01:15"). Rounds to whole
// seconds first so 59.6 becomes "01:00", never "00:60".
export function formatDuration(seconds) {
  if (seconds === null || seconds === undefined) return '—';
  const total = Math.round(seconds);
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}
