import React from 'react';

// Catches a render error in one view so the rest of the dashboard (nav,
// header) stays up instead of the whole page going blank. Remounts when
// `resetKey` changes, e.g. on switching tabs.
export default class ErrorBoundary extends React.Component {
  state = { error: null };

  static getDerivedStateFromError(error) {
    return { error };
  }

  componentDidCatch(error, info) {
    console.error('View crashed:', error, info?.componentStack);
  }

  componentDidUpdate(prev) {
    if (this.state.error && prev.resetKey !== this.props.resetKey) this.setState({ error: null });
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div style={{ padding: '28px 0', fontSize: 13.5, color: 'var(--text-secondary)', display: 'flex', flexDirection: 'column', gap: 10, alignItems: 'flex-start' }}>
        <div>Something on this page broke. The rest of the dashboard still works.</div>
        <code style={{ fontSize: 12, color: 'var(--text-muted)' }}>{String(this.state.error?.message || this.state.error)}</code>
        <button type="button" onClick={() => this.setState({ error: null })}
          style={{ padding: '6px 12px', border: '1px solid var(--border)', borderRadius: 5, background: 'var(--bg-surface)', cursor: 'pointer', fontSize: 12.5 }}>
          Try again
        </button>
      </div>
    );
  }
}
