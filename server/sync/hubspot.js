// Newsletter performance from HubSpot, replacing the hand-exported email reports.
//
// Needs HUBSPOT_TOKEN: a HubSpot private app access token with the `content`
// scope (and `marketing.email.read` where offered). Without it the sync is
// skipped quietly.
//
// Per send, three sources:
//   1. The marketing email itself (GET /marketing/v3/emails): which newsletter
//      it is, send time, subject, delivered/bounce/unsubscribe/spam counts,
//      and its web version for the section map.
//   2. The email's OPEN and CLICK events (legacy email events API). These are
//      what turn into the numbers the hand-built reports showed: unique and
//      total opens and clicks with bots excluded (events HubSpot marks
//      `filteredEvent`) and included, read/skim/glance from how long each
//      open lasted, desktop vs. mobile clicks, and clicks per URL.
//   3. The email's HTML, read by sections.js to place each URL in a section.
//
// HubSpot keeps adding opens and clicks for weeks after a send, so every run
// refreshes the counts for sends in the last NEWSLETTER_SYNC_DAYS (default
// 45) and re-reads events for sends from the last 10 days (older sends only
// if they've never had events read).

import { getDb } from '../db.js';
import { newsletterFor } from '../newsletters/config.js';
import { assignSections, normalizeUrl, sectionClicks, titlesByUrl, titleFromUrl } from '../newsletters/sections.js';
import { setMeta } from '../newsletters/store.js';

const BASE = 'https://api.hubapi.com';
const TZ = 'America/Chicago';
const EVENTS_REFRESH_DAYS = 10;
// HubSpot's "Time spent viewing email": read is 8 seconds or more, skimmed
// 2 to 8 seconds, glanced under 2 seconds (or no duration reported).
const READ_MS = 8000;
const SKIM_MS = 2000;

export function hubspotConfigured() {
  return !!process.env.HUBSPOT_TOKEN;
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// GET with the token, spaced out and retried on rate limits and server errors.
async function hs(path, params = {}) {
  const url = new URL(BASE + path);
  for (const [k, v] of Object.entries(params)) {
    if (v == null) continue;
    for (const one of Array.isArray(v) ? v : [v]) url.searchParams.append(k, String(one));
  }
  for (let attempt = 0; ; attempt++) {
    await sleep(120); // stays well under private-app limits (100+ requests per 10s)
    let res;
    try {
      res = await fetch(url, { headers: { Authorization: `Bearer ${process.env.HUBSPOT_TOKEN}` }, signal: AbortSignal.timeout(30000) });
    } catch (err) {
      if (attempt < 3) { await sleep(2000 * (attempt + 1)); continue; }
      throw new Error(`HubSpot ${path} network error: ${err.message}`);
    }
    if (res.ok) return res.json();
    if ((res.status === 429 || res.status >= 500) && attempt < 4) {
      const wait = Number(res.headers.get('retry-after')) * 1000 || 2000 * (attempt + 1);
      await sleep(wait);
      continue;
    }
    const body = (await res.text()).slice(0, 300);
    const err = new Error(`HubSpot ${path} ${res.status}: ${body}`);
    err.status = res.status;
    throw err;
  }
}

function central(iso) {
  const d = new Date(iso);
  const date = d.toLocaleDateString('en-CA', { timeZone: TZ });
  const time = d.toLocaleTimeString('en-US', { timeZone: TZ, hour: 'numeric', minute: '2-digit' });
  return { date, time };
}

// Every published marketing email sent since `sinceIso`, with stats.
async function listEmails(sinceIso) {
  const out = new Map();
  const pass = async (extra) => {
    let after;
    for (let page = 0; page < 60; page++) {
      const r = await hs('/marketing/v3/emails', { limit: 100, includeStats: true, publishedAfter: sinceIso, archived: false, after, ...extra });
      for (const e of r.results || []) out.set(String(e.id), e);
      after = r.paging?.next?.after;
      if (!after) break;
    }
  };
  await pass({});
  // RSS digests (FrontBurner) are sent as child emails; ask for them by type
  // in case the default listing leaves them out.
  try { await pass({ type: 'RSS_EMAIL_CHILD' }); } catch (err) {
    console.warn('[HubSpot] RSS child listing failed:', err.message);
  }
  const since = Date.parse(sinceIso);
  return [...out.values()].filter(e => Date.parse(e.publishDate || e.publishedAt || 0) >= since);
}

function counter(counters, ...keys) {
  for (const k of keys) if (counters?.[k] != null) return Number(counters[k]);
  return null;
}

// The rendered email for the section map: the public web version when the
// email has one, else its HTML pieced together from the editor's modules.
async function emailHtml(email) {
  const web = email.webversion?.enabled !== false ? email.webversion?.url : null;
  if (web) {
    try {
      const res = await fetch(web, { headers: { 'User-Agent': 'Mozilla/5.0 (newsletter dashboard)' }, signal: AbortSignal.timeout(20000) });
      if (res.ok) {
        const html = await res.text();
        if (/<a\s/i.test(html)) return { html, from: 'web version' };
      }
    } catch { /* fall through to the editor content */ }
  }
  const content = email.content || (await hs(`/marketing/v3/emails/${email.id}`).catch(() => null))?.content;
  if (!content) return null;
  const pieces = [];
  const collect = (v) => {
    if (typeof v === 'string') { if (/<[a-z]/i.test(v)) pieces.push(v); return; }
    if (Array.isArray(v)) { v.forEach(collect); return; }
    if (v && typeof v === 'object') Object.values(v).forEach(collect);
  };
  const widgets = content.widgets || {};
  const ordered = [];
  for (const s of content.flexAreas?.main?.sections || []) {
    for (const c of s.columns || []) for (const w of c.widgets || []) ordered.push(w);
  }
  const names = ordered.length ? ordered : Object.keys(widgets).sort((a, b) => (widgets[a]?.order ?? 0) - (widgets[b]?.order ?? 0));
  for (const n of names) collect(widgets[n]?.body);
  return pieces.length ? { html: `<body>${pieces.map(p => `<div>${p}</div>`).join('')}</body>`, from: 'editor modules' } : null;
}

function isMobile(ev) {
  const t = `${ev.browser?.type || ''} ${ev.userAgent || ''}`;
  return /mobile|iphone|ipad|android|phone|tablet/i.test(t);
}

// Read every OPEN and CLICK event for one send and boil them down.
async function readEvents(campaignIds) {
  const opensAll = new Set(), opens = new Set(), clickersAll = new Set(), clickers = new Set();
  let topensAll = 0, topens = 0, tclicksAll = 0, tclicks = 0;
  let read = 0, skim = 0, glance = 0, mobile = 0, desktop = 0;
  const urls = new Map(); // normalized url → { clicks, clicks_all }

  for (const campaignId of campaignIds) {
    let appId;
    try { appId = (await hs(`/email/public/v1/campaigns/${campaignId}`)).appId; } catch { /* events may still work without it */ }
    for (const eventType of ['OPEN', 'CLICK']) {
      let offset;
      for (let page = 0; page < 500; page++) {
        const r = await hs('/email/public/v1/events', { campaignId, appId, eventType, limit: 1000, offset });
        for (const ev of r.events || []) {
          const who = ev.recipient || ev.sentBy?.id || ev.id;
          const bot = ev.filteredEvent === true;
          if (eventType === 'OPEN') {
            topensAll++; opensAll.add(who);
            if (!bot) {
              topens++; opens.add(who);
              const ms = Number(ev.duration) || 0;
              if (ms >= READ_MS) read++; else if (ms >= SKIM_MS) skim++; else glance++;
            }
          } else {
            tclicksAll++; clickersAll.add(who);
            const u = normalizeUrl(ev.url);
            const entry = urls.get(u) || { clicks: 0, clicks_all: 0 };
            entry.clicks_all++;
            if (!bot) {
              tclicks++; clickers.add(who); entry.clicks++;
              if (isMobile(ev)) mobile++; else desktop++;
            }
            if (u) urls.set(u, entry);
          }
        }
        if (!r.hasMore || !r.offset) break;
        offset = r.offset;
      }
    }
  }
  const depth = read + skim + glance;
  const dev = mobile + desktop;
  const pct = (n, d) => (d ? Math.round((n / d) * 1000) / 10 : null);
  return {
    uopens: opens.size, topens, uclicks: clickers.size, tclicks,
    uopens_all: opensAll.size, topens_all: topensAll, uclicks_all: clickersAll.size, tclicks_all: tclicksAll,
    read_pct: pct(read, depth), skim_pct: pct(skim, depth), glance_pct: pct(glance, depth),
    click_desktop: pct(desktop, dev), click_mobile: pct(mobile, dev),
    urls,
  };
}

export async function syncHubspotNewsletters({ days = Number(process.env.NEWSLETTER_SYNC_DAYS) || 45, forceEvents = false } = {}) {
  if (!hubspotConfigured()) return { skipped: 'HUBSPOT_TOKEN not set' };
  const db = getDb();
  const started = new Date();
  const since = new Date(started.getTime() - days * 86400000).toISOString();
  const eventsCutoff = new Date(started.getTime() - EVENTS_REFRESH_DAYS * 86400000).toLocaleDateString('en-CA', { timeZone: TZ });
  const result = { at: started.toISOString(), days, emails_seen: 0, matched: {}, saved: 0, events_read: 0, sections_mapped: 0, errors: [], counter_keys: null };

  const emails = await listEmails(since);
  result.emails_seen = emails.length;

  // One send per newsletter per day: if HubSpot has two (a resend, a test),
  // keep the one delivered to more people.
  const picked = new Map();
  for (const e of emails) {
    const n = newsletterFor({ name: e.name, subject: e.subject, subscriptionId: e.subscriptionDetails?.subscriptionId, type: e.type });
    if (!n) continue;
    const when = e.publishDate || e.publishedAt;
    if (!when) continue;
    // Scheduled emails have a future publish date and no stats yet; they get
    // picked up by the sync after they go out.
    if (Date.parse(when) > started.getTime() || e.state === 'SCHEDULED') continue;
    const { date, time } = central(when);
    const delivered = counter(e.stats?.counters, 'delivered') || 0;
    const key = `${n.id}|${date}`;
    if (!picked.has(key) || delivered > picked.get(key).delivered) picked.set(key, { n, e, date, time, delivered });
  }

  const existing = db.prepare('SELECT events_synced_at, source FROM nl_sends WHERE newsletter = ? AND send_date = ?');
  const upsert = db.prepare(`
    INSERT INTO nl_sends (newsletter, send_date, send_time, hubspot_id, subject, preview, web_url, sent, delivered, bounces, unsubs, spam,
      uopens, topens, uclicks, tclicks, uopens_all, topens_all, uclicks_all, tclicks_all,
      read_pct, skim_pct, glance_pct, click_desktop, click_mobile, has_map, estimated, source, stats_synced_at, events_synced_at)
    VALUES (@newsletter, @send_date, @send_time, @hubspot_id, @subject, @preview, @web_url, @sent, @delivered, @bounces, @unsubs, @spam,
      @uopens, @topens, @uclicks, @tclicks, @uopens_all, @topens_all, @uclicks_all, @tclicks_all,
      @read_pct, @skim_pct, @glance_pct, @click_desktop, @click_mobile, @has_map, 0, 'api', @stats_synced_at, @events_synced_at)
    ON CONFLICT(newsletter, send_date) DO UPDATE SET
      send_time=excluded.send_time, hubspot_id=excluded.hubspot_id, subject=excluded.subject,
      preview=COALESCE(excluded.preview, nl_sends.preview), web_url=COALESCE(excluded.web_url, nl_sends.web_url),
      sent=excluded.sent, delivered=excluded.delivered, bounces=excluded.bounces, unsubs=excluded.unsubs, spam=excluded.spam,
      uopens=COALESCE(excluded.uopens, nl_sends.uopens), topens=COALESCE(excluded.topens, nl_sends.topens),
      uclicks=COALESCE(excluded.uclicks, nl_sends.uclicks), tclicks=COALESCE(excluded.tclicks, nl_sends.tclicks),
      uopens_all=COALESCE(excluded.uopens_all, nl_sends.uopens_all), topens_all=COALESCE(excluded.topens_all, nl_sends.topens_all),
      uclicks_all=COALESCE(excluded.uclicks_all, nl_sends.uclicks_all), tclicks_all=COALESCE(excluded.tclicks_all, nl_sends.tclicks_all),
      read_pct=COALESCE(excluded.read_pct, nl_sends.read_pct), skim_pct=COALESCE(excluded.skim_pct, nl_sends.skim_pct),
      glance_pct=COALESCE(excluded.glance_pct, nl_sends.glance_pct),
      click_desktop=COALESCE(excluded.click_desktop, nl_sends.click_desktop), click_mobile=COALESCE(excluded.click_mobile, nl_sends.click_mobile),
      has_map=MAX(excluded.has_map, nl_sends.has_map), estimated=0, source='api',
      stats_synced_at=excluded.stats_synced_at, events_synced_at=COALESCE(excluded.events_synced_at, nl_sends.events_synced_at)
  `);
  const delSections = db.prepare('DELETE FROM nl_sections WHERE newsletter = ? AND send_date = ?');
  const insSection = db.prepare('INSERT INTO nl_sections (newsletter, send_date, section, clicks, clicks_all) VALUES (?, ?, ?, ?, ?)');
  const delLinks = db.prepare('DELETE FROM nl_link_clicks WHERE newsletter = ? AND send_date = ?');
  const insLink = db.prepare('INSERT INTO nl_link_clicks (newsletter, send_date, url, title, clicks, clicks_all) VALUES (?, ?, ?, ?, ?, ?)');

  // Earlier syncs saved scheduled emails before they went out; drop those.
  const today = started.toLocaleDateString('en-CA', { timeZone: TZ });
  db.transaction(() => {
    for (const t of ['nl_sections', 'nl_link_clicks']) {
      db.prepare(`DELETE FROM ${t} WHERE send_date > ? AND (newsletter, send_date) IN (SELECT newsletter, send_date FROM nl_sends WHERE source = 'api' AND send_date > ?)`).run(today, today);
    }
    db.prepare("DELETE FROM nl_sends WHERE source = 'api' AND send_date > ?").run(today);
  })();

  let eventsBlocked = false;
  for (const { n, e, date, time } of picked.values()) {
    result.matched[n.id] = (result.matched[n.id] || 0) + 1;
    try {
      const counters = e.stats?.counters || {};
      if (!result.counter_keys?.length) result.counter_keys = Object.keys(counters);
      const prev = existing.get(n.id, date);
      const wantEvents = forceEvents || !prev?.events_synced_at || prev.source !== 'api' || date >= eventsCutoff;

      const campaignIds = [...new Set([...(e.allEmailCampaignIds || []), e.primaryEmailCampaignId].filter(Boolean).map(String))];
      let ev = null;
      if (wantEvents && campaignIds.length && !eventsBlocked) {
        try {
          ev = await readEvents(campaignIds);
          result.events_read++;
        } catch (err) {
          // Still save the send's counts; opens, clicks and sections wait for
          // the next run.
          result.errors.push(`${n.name} ${date} events: ${err.message}`);
          if (err.status === 401 || err.status === 403) eventsBlocked = true; // missing scope — don't try every send
        }
      }

      let occurrences = null;
      if (ev) {
        const page = await emailHtml(e);
        if (page) occurrences = assignSections(page.html, n.sections || { start: 'Email', markers: [] });
      }

      const row = {
        newsletter: n.id, send_date: date, send_time: time, hubspot_id: String(e.id),
        subject: e.subject || null,
        preview: e.content?.widgets?.preview_text?.body?.value || null,
        web_url: e.webversion?.enabled !== false ? e.webversion?.url || null : null,
        sent: counter(counters, 'sent'),
        delivered: counter(counters, 'delivered'),
        bounces: counter(counters, 'bounce', 'bounced'),
        unsubs: counter(counters, 'unsubscribed', 'unsubscribe'),
        spam: counter(counters, 'spamreport', 'spamReport'),
        uopens: ev?.uopens ?? null, topens: ev?.topens ?? null, uclicks: ev?.uclicks ?? null, tclicks: ev?.tclicks ?? null,
        uopens_all: ev?.uopens_all ?? null, topens_all: ev?.topens_all ?? null, uclicks_all: ev?.uclicks_all ?? null, tclicks_all: ev?.tclicks_all ?? null,
        read_pct: ev?.read_pct ?? null, skim_pct: ev?.skim_pct ?? null, glance_pct: ev?.glance_pct ?? null,
        click_desktop: ev?.click_desktop ?? null, click_mobile: ev?.click_mobile ?? null,
        has_map: n.sections && occurrences?.length ? 1 : 0,
        stats_synced_at: started.toISOString(),
        events_synced_at: ev ? started.toISOString() : null,
      };

      db.transaction(() => {
        upsert.run(row);
        if (!ev) return;
        const titles = occurrences ? titlesByUrl(occurrences) : new Map();
        delLinks.run(n.id, date);
        for (const [url, c] of ev.urls) insLink.run(n.id, date, url, titles.get(url) || titleFromUrl(url), c.clicks, c.clicks_all);
        if (n.sections && occurrences?.length) {
          delSections.run(n.id, date);
          for (const s of sectionClicks(occurrences, ev.urls)) insSection.run(n.id, date, s.section, s.clicks, s.clicks_all);
          result.sections_mapped++;
        }
      })();
      result.saved++;
    } catch (err) {
      console.error(`[HubSpot] ${n.name} ${date}:`, err.message);
      result.errors.push(`${n.name} ${date}: ${err.message}`);
      if (err.status === 401 || err.status === 403) break; // bad token or missing scope — every call will fail the same way
    }
  }

  result.errors = result.errors.slice(0, 20);
  result.finished = new Date().toISOString();
  setMeta(db, 'last_sync', result);
  console.log(`[HubSpot] Newsletters: ${result.saved} sends saved from ${result.emails_seen} emails (${result.events_read} with events, ${result.sections_mapped} section maps, ${result.errors.length} errors)`);
  return result;
}
