import React, { useState } from 'react';
import { api } from '../api/index.js';

// Admin-only: load the history from the hand-built "D Newsletter Reports"
// page (every send from January on, with its section clicks) into the
// Newsletters tab. The HubSpot sync takes over from there. Re-importing
// replaces the earlier import; sends the sync already wrote are kept.
export default function NewsletterImport() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState(null);

  const choose = async (e) => {
    const file = e.target.files?.[0];
    setError(''); setResult(null);
    if (!file) return;
    setBusy(true);
    try {
      setResult(await api.importNewsletterHistory(await file.text(), file.name));
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
      e.target.value = '';
    }
  };

  const total = result ? Object.values(result.sends).reduce((a, b) => a + b, 0) : 0;

  return (
    <div style={{ marginTop: 20, paddingTop: 16, borderTop: '1px solid var(--border-subtle)' }}>
      <h4 style={{ fontSize: 13, color: 'var(--text-primary)', marginBottom: 4 }}>Import newsletter history</h4>
      <p style={{ fontSize: 12, color: 'var(--text-muted)', marginBottom: 10 }}>
        Choose the <em>D Newsletter Reports</em> HTML page to load every send it covers into the Newsletters tab.
        The daily HubSpot sync (<code>HUBSPOT_TOKEN</code>) adds new sends after that. Safe to run again: sends
        the sync has already written are kept.
      </p>
      <input type="file" accept=".html,text/html" onChange={choose} disabled={busy} style={{ fontSize: 12 }} />
      {busy && <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 8 }}>Importing…</div>}
      {error && <div style={{ fontSize: 12, color: '#d9534f', marginTop: 8 }}>{error}</div>}
      {result && (
        <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 8 }}>
          Imported <strong>{total.toLocaleString()}</strong> sends across {Object.keys(result.sends).length} newsletters
          and {result.weeks} weeks of email traffic.
        </div>
      )}
    </div>
  );
}
