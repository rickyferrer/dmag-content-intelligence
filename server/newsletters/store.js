// Newsletter tables, and the one-time import of the hand-built report's history.
//
// nl_sends       one row per send. Two sets of engagement counts: the plain
//                columns exclude bots (what HubSpot shows with its bot filter
//                on, used for editorial decisions) and the *_all columns
//                include them (the Sales view's reach numbers).
// nl_sections    clicks per email section per send (the heat map).
// nl_link_clicks clicks per URL per send, kept so sections can be recomputed
//                when the section rules change, and for FrontBurner's
//                top-stories list.
// nl_email_traffic weekly unique site visitors arriving from HubSpot email
//                (Marfeel source "Hs_email").
// nl_meta        small JSON blobs: imported FrontBurner weekday reports and
//                top links, the import record, the last sync result.
//
// Rows from the import carry source='import'; the HubSpot sync writes
// source='api' and replaces an imported row for the same newsletter and date
// (newer numbers win), but never the other way around.

import { NEWSLETTERS } from './config.js';

export function initNewsletterSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS nl_sends (
      newsletter TEXT NOT NULL,
      send_date TEXT NOT NULL,
      send_time TEXT,
      hubspot_id TEXT,
      subject TEXT,
      preview TEXT,
      web_url TEXT,
      sent INTEGER,
      delivered INTEGER,
      bounces INTEGER,
      unsubs INTEGER,
      spam INTEGER,
      uopens INTEGER, topens INTEGER, uclicks INTEGER, tclicks INTEGER,
      uopens_all INTEGER, topens_all INTEGER, uclicks_all INTEGER, tclicks_all INTEGER,
      read_pct REAL, skim_pct REAL, glance_pct REAL,
      click_desktop REAL, click_mobile REAL,
      has_map INTEGER DEFAULT 0,
      estimated INTEGER DEFAULT 0,
      source TEXT NOT NULL,
      stats_synced_at TEXT,
      events_synced_at TEXT,
      PRIMARY KEY (newsletter, send_date)
    );

    CREATE TABLE IF NOT EXISTS nl_sections (
      newsletter TEXT NOT NULL,
      send_date TEXT NOT NULL,
      section TEXT NOT NULL,
      clicks REAL,
      clicks_all REAL,
      PRIMARY KEY (newsletter, send_date, section)
    );

    CREATE TABLE IF NOT EXISTS nl_link_clicks (
      newsletter TEXT NOT NULL,
      send_date TEXT NOT NULL,
      url TEXT NOT NULL,
      title TEXT,
      clicks INTEGER,
      clicks_all INTEGER,
      PRIMARY KEY (newsletter, send_date, url)
    );

    CREATE TABLE IF NOT EXISTS nl_email_traffic (
      week_start TEXT PRIMARY KEY,
      users INTEGER,
      source TEXT
    );

    CREATE TABLE IF NOT EXISTS nl_meta (
      key TEXT PRIMARY KEY,
      value TEXT,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
  `);
}

export function getMeta(db, key) {
  const row = db.prepare('SELECT value FROM nl_meta WHERE key = ?').get(key);
  if (!row) return null;
  try { return JSON.parse(row.value); } catch { return null; }
}

export function setMeta(db, key, value) {
  db.prepare(`INSERT INTO nl_meta (key, value, updated_at) VALUES (?, ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
    .run(key, JSON.stringify(value));
}

// ── Import ────────────────────────────────────────────────────────────────
//
// The hand-built "D Newsletter Reports" page embeds each newsletter's data as
// a pair of <script type="application/json" id="data"> blocks, in nav order:
// first with bots excluded, then with bots included (the Sales view). The
// weekly email-traffic series is a literal array in the Overall view's code.

const FB_EXACT_FROM = '2026-10-30';
const IMPORT_ORDER = ['dbrief', 'sidedish', 'thingstodo', 'strongside', 'frontburner', 'dceo', 'dceorealestate', 'hotproperties', 'athome'];
const num = (v) => (v == null || v === '' || Number.isNaN(Number(v)) ? null : Number(v));
const int = (v) => (num(v) == null ? null : Math.round(num(v)));

export function parseReportHtml(html) {
  const blocks = [...html.matchAll(/<script type="application\/json" id="data">([\s\S]*?)<\/script>/g)]
    .map(m => JSON.parse(m[1]));
  if (blocks.length !== IMPORT_ORDER.length * 2) {
    throw new Error(`Expected ${IMPORT_ORDER.length * 2} data blocks in the report, found ${blocks.length}. Is this the D Newsletter Reports page?`);
  }
  const byId = {};
  IMPORT_ORDER.forEach((id, i) => { byId[id] = { clean: blocks[i * 2], bots: blocks[i * 2 + 1] }; });

  let weekly = [];
  const w = html.match(/(\[\{"w": "\d{4}-\d{2}-\d{2}", "u": \d+\}(?:, \{"w": "\d{4}-\d{2}-\d{2}", "u": \d+\})*\])/);
  if (w) weekly = JSON.parse(w[1]);
  const uu = html.match(/Unique users<\/span><b>([\d,]+)<\/b><small>([^<]*)<\/small>/);
  const uniqueUsers = uu ? { users: Number(uu[1].replace(/,/g, '')), period: uu[2] } : null;
  return { byId, weekly, uniqueUsers };
}

export function importReportHistory(db, html, { filename = null } = {}) {
  const { byId, weekly, uniqueUsers } = parseReportHtml(html);
  const counts = {};

  const upsertSend = db.prepare(`
    INSERT INTO nl_sends (newsletter, send_date, send_time, subject, preview, web_url, sent, delivered, bounces, unsubs, spam,
      uopens, topens, uclicks, tclicks, uopens_all, topens_all, uclicks_all, tclicks_all,
      read_pct, skim_pct, glance_pct, click_desktop, click_mobile, has_map, estimated, source)
    VALUES (@newsletter, @send_date, @send_time, @subject, @preview, @web_url, @sent, @delivered, @bounces, @unsubs, @spam,
      @uopens, @topens, @uclicks, @tclicks, @uopens_all, @topens_all, @uclicks_all, @tclicks_all,
      @read_pct, @skim_pct, @glance_pct, @click_desktop, @click_mobile, @has_map, @estimated, 'import')
    ON CONFLICT(newsletter, send_date) DO UPDATE SET
      send_time=excluded.send_time, subject=excluded.subject, preview=excluded.preview, web_url=excluded.web_url,
      sent=excluded.sent, delivered=excluded.delivered, bounces=excluded.bounces, unsubs=excluded.unsubs, spam=excluded.spam,
      uopens=excluded.uopens, topens=excluded.topens, uclicks=excluded.uclicks, tclicks=excluded.tclicks,
      uopens_all=excluded.uopens_all, topens_all=excluded.topens_all, uclicks_all=excluded.uclicks_all, tclicks_all=excluded.tclicks_all,
      read_pct=excluded.read_pct, skim_pct=excluded.skim_pct, glance_pct=excluded.glance_pct,
      click_desktop=excluded.click_desktop, click_mobile=excluded.click_mobile, has_map=excluded.has_map, estimated=excluded.estimated
    WHERE nl_sends.source = 'import'
  `);
  const isApi = db.prepare("SELECT 1 FROM nl_sends WHERE newsletter = ? AND send_date = ? AND source = 'api'");
  const delSections = db.prepare('DELETE FROM nl_sections WHERE newsletter = ? AND send_date = ?');
  const insSection = db.prepare('INSERT OR REPLACE INTO nl_sections (newsletter, send_date, section, clicks, clicks_all) VALUES (?, ?, ?, ?, ?)');

  db.transaction(() => {
    for (const id of IMPORT_ORDER) {
      const { clean, bots } = byId[id];
      let n = 0;

      if (id === 'frontburner') {
        // FrontBurner's sends carry open rate, click-through and unique
        // clicks only; before Oct 30 they're estimates from its weekday email
        // totals, since HubSpot's reports don't break those out by send.
        const allByDate = new Map(bots.sends.map(r => [r.date, r]));
        for (const r of clean.sends) {
          if (isApi.get(id, r.date)) continue;
          const b = allByDate.get(r.date) || {};
          const sent = int(r.sent);
          upsertSend.run({
            newsletter: id, send_date: r.date, send_time: null, subject: r.subj || null, preview: null, web_url: null,
            sent, delivered: sent, bounces: null, unsubs: null, spam: null,
            uopens: sent != null && r.open != null ? Math.round(sent * r.open / 100) : null, topens: null,
            uclicks: int(r.clicks), tclicks: null,
            uopens_all: sent != null && b.open != null ? Math.round(sent * b.open / 100) : null, topens_all: null,
            uclicks_all: int(b.clicks), tclicks_all: null,
            read_pct: null, skim_pct: null, glance_pct: null, click_desktop: null, click_mobile: null,
            has_map: 0, estimated: r.date < FB_EXACT_FROM ? 1 : 0,
          });
          n++;
        }
        setMeta(db, 'import_frontburner', { reports: clean.reports, reports_all: bots.reports, links: clean.links, links_all: bots.links });
        counts[id] = n;
        continue;
      }

      const allByDate = new Map(bots.sends.map(r => [r.date, r]));
      for (const r of clean.sends) {
        if (isApi.get(id, r.date)) continue;
        const b = allByDate.get(r.date) || {};
        upsertSend.run({
          newsletter: id, send_date: r.date, send_time: r.time || null,
          subject: r.subject || r.subject_line || null, preview: r.preview || null, web_url: r.web || null,
          sent: null, delivered: int(r.delivered), bounces: int(r.bounces), unsubs: int(r.unsubs), spam: int(r.spam),
          uopens: int(r.uopens), topens: int(r.topens), uclicks: int(r.uclicks), tclicks: int(r.tclicks),
          uopens_all: int(b.uopens), topens_all: int(b.topens), uclicks_all: int(b.uclicks), tclicks_all: int(b.tclicks),
          read_pct: num(r.read), skim_pct: num(r.skim), glance_pct: num(r.glance),
          click_desktop: num(r.click_desktop), click_mobile: num(r.click_mobile),
          has_map: r.has_map ? 1 : 0, estimated: 0,
        });
        n++;
      }

      // Section clicks: c is the estimated clicks (bots excluded) and the
      // bots-included block carries the same shares scaled to its own total.
      const allSec = new Map(bots.sections.map(s => [`${s.d}|${s.s}`, s]));
      const dates = new Set(clean.sections.map(s => s.d));
      for (const d of dates) {
        if (isApi.get(id, d)) continue;
        delSections.run(id, d);
      }
      for (const s of clean.sections) {
        if (isApi.get(id, s.d)) continue;
        insSection.run(id, s.d, s.s, num(s.c), num(allSec.get(`${s.d}|${s.s}`)?.c));
      }
      counts[id] = n;
    }

    const insWeek = db.prepare(`INSERT INTO nl_email_traffic (week_start, users, source) VALUES (?, ?, 'import')
      ON CONFLICT(week_start) DO UPDATE SET users = excluded.users WHERE nl_email_traffic.source = 'import'`);
    for (const w of weekly) insWeek.run(w.w, w.u);
    if (uniqueUsers) setMeta(db, 'import_email_unique_users', uniqueUsers);

    setMeta(db, 'import_record', { at: new Date().toISOString(), filename, sends: counts, weeks: weekly.length });
  })();

  return { sends: counts, weeks: weekly.length };
}

// ── Reads for the API ─────────────────────────────────────────────────────

export function newsletterData(db) {
  const sends = db.prepare(`
    SELECT newsletter, send_date, send_time, hubspot_id, subject, preview, web_url, sent, delivered, bounces, unsubs, spam,
      uopens, topens, uclicks, tclicks, uopens_all, topens_all, uclicks_all, tclicks_all,
      read_pct, skim_pct, glance_pct, click_desktop, click_mobile, has_map, estimated, source
    FROM nl_sends ORDER BY send_date
  `).all();
  const sections = db.prepare('SELECT newsletter, send_date, section, clicks, clicks_all FROM nl_sections').all();
  const links = db.prepare(`
    SELECT newsletter, send_date, url, title, clicks, clicks_all FROM nl_link_clicks
    WHERE newsletter IN (${NEWSLETTERS.filter(n => n.rss).map(() => '?').join(',') || "''"})
  `).all(...NEWSLETTERS.filter(n => n.rss).map(n => n.id));
  const traffic = db.prepare('SELECT week_start, users FROM nl_email_traffic ORDER BY week_start').all();
  return {
    sends,
    sections,
    links,
    traffic,
    frontburnerImport: getMeta(db, 'import_frontburner'),
    emailUniqueUsers: getMeta(db, 'import_email_unique_users'),
    importRecord: getMeta(db, 'import_record'),
    lastSync: getMeta(db, 'last_sync'),
  };
}
