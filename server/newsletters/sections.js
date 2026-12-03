// Splits a newsletter email into sections and credits each clicked link to
// the section it sits in.
//
// HubSpot reports clicks per URL, not per position, so the email's own HTML
// is what says where each URL sat. The HTML is read top to bottom as a stream
// of text lines and links; each link belongs to the section whose heading
// (config.js `markers`) most recently came before it.
//
// Two rules on top of the headings, both from how the original hand-built
// reports were made:
//   - Ads. A line reading "ADVERTISEMENT" or "Sponsored Content" opens an ad
//     block that runs until its call-to-action link ("Learn More →"); "Presented
//     By" covers just the next link. Any URL that appears in an ad block, or
//     whose path is /sponsored/, counts as "Sponsored & ads" everywhere it
//     appears in that email.
//   - A URL that appears in more than one section (a story linked from two
//     places) splits its clicks evenly between them, since HubSpot can't say
//     which copy was clicked.

const DEFAULT_FOOTER = /^(Follow D (Magazine|CEO|Home)|D Magazine thanks our partners)/i;
const AD_OPEN = /^(ADVERTISEMENT|Sponsored Content)$/i;
const PRESENTED_BY = /^Presented By$/i;
const SPONSORED = 'Sponsored & ads';
const SKIP_LINK_TEXT = /^(View in browser|Manage Preferences|Unsubscribe|Privacy Policy)$/i;
export const UNMATCHED = 'Other links';

const BLOCK_TAGS = new Set(['p', 'div', 'td', 'tr', 'th', 'table', 'tbody', 'li', 'ul', 'ol', 'br', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'section', 'header', 'footer', 'center', 'blockquote']);
const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', mdash: '—', ndash: '–', hellip: '…', rarr: '→', copy: '©', middot: '·', bull: '•', zwnj: '', zwj: '' };

function decode(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') {
      const cp = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      try { return String.fromCodePoint(cp); } catch { return ''; }
    }
    return NAMED[e.toLowerCase()] ?? m;
  });
}

const clean = (s) => s.replace(/[\s͏​-‍⁠﻿]+/g, ' ').trim();

// HTML → [{type:'text', text} | {type:'link', url, text}], in document order.
// A link token is placed where its <a> opens, so a heading written inside a
// link still comes after it (the link is part of the section it starts).
export function tokenize(html) {
  let body = html;
  const b = body.search(/<body[\s>]/i);
  if (b >= 0) body = body.slice(b);
  body = body.replace(/<(script|style|head)[^>]*>[\s\S]*?<\/\1>/gi, '').replace(/<!--[\s\S]*?-->/g, '');

  const tokens = [];
  let buf = '';
  let open = null; // link token being filled
  const flush = () => {
    const t = clean(decode(buf));
    buf = '';
    if (t) tokens.push({ type: 'text', text: t });
  };

  const re = /<(\/?)([a-z0-9]+)([^>]*)>|([^<]+)/gi;
  let m;
  while ((m = re.exec(body))) {
    if (m[4] !== undefined) {
      buf += m[4];
      if (open) open.raw += m[4];
      continue;
    }
    const closing = m[1] === '/';
    const tag = m[2].toLowerCase();
    if (tag === 'a') {
      if (!closing) {
        const href = /href\s*=\s*("([^"]*)"|'([^']*)')/i.exec(m[3]);
        flush();
        open = { type: 'link', url: decode(href ? (href[2] ?? href[3]) : ''), text: '', raw: '' };
        tokens.push(open);
      } else if (open) {
        open.text = clean(decode(open.raw));
        delete open.raw;
        open = null;
      }
      continue;
    }
    if (BLOCK_TAGS.has(tag)) flush();
  }
  flush();
  if (open) { open.text = clean(decode(open.raw)); delete open.raw; }
  return tokens;
}

// Query parameters that only track the click; dropping them lets the URL in
// the email match the URL HubSpot records for the click.
const TRACKING_PARAM = /^(utm_|_hs|_gl$|hsa_|mc_|fbclid$|gclid$|si$|irgwc$|afsrc$|eci$|ecid$|hslang$|ref$|sharedid$|clickid$|irclickid$|_branch)/i;

export function normalizeUrl(raw) {
  if (!raw) return '';
  let s = decode(String(raw).trim());
  try {
    let u = new URL(s);
    // Outlook "safe links" wrap the real URL.
    if (/safelinks\.protection\.outlook\.com$/i.test(u.hostname) && u.searchParams.get('url')) {
      u = new URL(u.searchParams.get('url'));
    }
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    const path = u.pathname.replace(/\/+$/, '') || '';
    const keep = [...u.searchParams.entries()].filter(([k]) => !TRACKING_PARAM.test(k)).sort(([a], [b]) => a.localeCompare(b));
    const q = keep.map(([k, v]) => `${k}=${v}`).join('&');
    return host + path + (q ? `?${q}` : '');
  } catch {
    return s.toLowerCase();
  }
}

function isTrackable(url) {
  return /^https?:\/\//i.test(url);
}

// Every link in the email with the section it sits in:
// [{ url (normalized), text, section }].
export function assignSections(html, cfg) {
  if (!cfg) return [];
  const tokens = tokenize(html);
  const markers = cfg.markers || [];
  const rules = cfg.linkRules || [];
  const footer = cfg.footer || DEFAULT_FOOTER;

  let section = cfg.start;
  let inFooter = false;
  let ad = false;        // inside an ad block
  let adOne = false;     // "Presented By": the next link only
  let firstUrl = null;   // for firstOnly sections: the one story they hold
  const out = [];

  for (const t of tokens) {
    if (t.type === 'text') {
      if (inFooter) continue;
      if (footer.test(t.text)) { inFooter = true; section = 'Footer'; ad = adOne = false; continue; }
      if (AD_OPEN.test(t.text)) { ad = true; continue; }
      if (PRESENTED_BY.test(t.text)) { adOne = true; continue; }
      const hit = markers.find(([re]) => re.test(t.text));
      if (hit) { section = hit[1]; ad = adOne = false; firstUrl = null; }
      continue;
    }

    if (!isTrackable(t.url) || SKIP_LINK_TEXT.test(t.text)) continue;
    const url = normalizeUrl(t.url);
    let assigned = section;

    if (!inFooter) {
      if (ad || adOne || /\/sponsored\//i.test(url)) {
        assigned = SPONSORED;
        if (adOne) adOne = false;
        if (ad && /→\s*$/.test(t.text)) ad = false;
      } else {
        const rule = rules.find(r =>
          (!r.url || r.url.test(url)) &&
          (!r.text || r.text.test(t.text)) &&
          (!r.inSection || r.inSection === section) &&
          (!r.notInSection || r.notInSection !== section));
        if (rule) {
          assigned = rule.section;
          if (rule.switchTo) section = rule.switchTo;
          if (rule.after?.[section]) section = rule.after[section];
        } else if (cfg.firstOnly?.[section]) {
          // A section that holds a single story: the first URL in it stays,
          // the next different URL moves on to the section that follows.
          if (firstUrl == null) firstUrl = url;
          else if (url !== firstUrl) { section = cfg.firstOnly[section]; firstUrl = null; }
          assigned = section;
        }
      }
    }
    out.push({ url, text: t.text, section: assigned });
  }

  // A URL used in an ad anywhere is an ad everywhere.
  const adUrls = new Set(out.filter(o => o.section === SPONSORED).map(o => o.url));
  for (const o of out) if (adUrls.has(o.url)) o.section = SPONSORED;
  return out;
}

// The best human title for each URL among its link texts: the longest one
// that isn't a call-to-action.
export function titlesByUrl(occurrences) {
  const titles = new Map();
  for (const o of occurrences) {
    if (!o.text || /→\s*$/.test(o.text) || /^(here|click here|read more|learn more)$/i.test(o.text)) continue;
    if ((titles.get(o.url) || '').length < o.text.length) titles.set(o.url, o.text);
  }
  return titles;
}

// Credit clicks to sections.
//   occurrences: from assignSections()
//   clicks: Map(normalizedUrl → { clicks, clicks_all })
// Returns [{ section, clicks, clicks_all }] — fractional where a URL was split.
export function sectionClicks(occurrences, clicks) {
  const sectionsByUrl = new Map();
  for (const o of occurrences) {
    if (!sectionsByUrl.has(o.url)) sectionsByUrl.set(o.url, new Set());
    sectionsByUrl.get(o.url).add(o.section);
  }
  const totals = new Map();
  const add = (s, c, ca) => {
    const t = totals.get(s) || { section: s, clicks: 0, clicks_all: 0 };
    t.clicks += c; t.clicks_all += ca;
    totals.set(s, t);
  };
  for (const [url, v] of clicks) {
    const secs = sectionsByUrl.get(url);
    if (!secs) { add(UNMATCHED, v.clicks, v.clicks_all); continue; }
    for (const s of secs) add(s, v.clicks / secs.size, v.clicks_all / secs.size);
  }
  return [...totals.values()];
}

// A readable title for a story URL with no link text, from its slug.
export function titleFromUrl(url) {
  const slug = (url.split('?')[0].split('/').filter(Boolean).pop() || url).replace(/[-_]+/g, ' ');
  return slug.charAt(0).toUpperCase() + slug.slice(1);
}
