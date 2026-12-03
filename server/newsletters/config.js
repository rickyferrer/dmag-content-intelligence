// The nine newsletters on the Newsletters tab: how to recognize each one's
// sends in HubSpot, and how to split an email's links into the sections shown
// in the "which sections earn the clicks" heat map.
//
// Recognizing a send: HubSpot's subscription type alone isn't enough — DBrief
// Alerts share DBrief's subscription, and Hot Properties and AtHome share one
// — so each newsletter also has a name and/or subject pattern. A send counts
// only if every rule given here matches.
//
// Sections: an email's web version is read top to bottom as a stream of text
// lines and links (see sections.js). Every link belongs to the section whose
// heading most recently appeared above it. `markers` are those headings,
// matched against a whole text line. The rest of the options cover the
// layouts that headings alone can't describe (see sections.js for how each
// is applied).

export const GROUPS = [
  { name: 'D Magazine', ids: ['dbrief', 'sidedish', 'thingstodo', 'strongside', 'frontburner'] },
  { name: 'D CEO', ids: ['dceo', 'dceorealestate'] },
  { name: 'D Home', ids: ['hotproperties', 'athome'] },
];

const DATE_LINE = /^(January|February|March|April|May|June|July|August|September|October|November|December) \d{1,2}, \d{4}$/i;
const PODCAST = /(youtube\.com|youtu\.be|spotify\.com|podcasts\.apple\.com|apple\.co\/|overcast\.fm|pca\.st|podcasts\.google)/i;

export const NEWSLETTERS = [
  {
    id: 'dbrief',
    name: 'DBrief',
    cadence: 'Weekly, Mondays',
    match: { subscriptionId: '3210478', name: /^DBrief \d/i, notSubject: /^DBrief Alert/i },
    sections: {
      order: ['Header & sponsor', "Editor's letter", 'Sponsored & ads', 'In the Know', 'What You Need to Know', 'Quote of the Week', 'ICYMI', 'Things to Do', 'Choose Your Adventure', 'Photo of the Week', 'Around Town', 'Footer'],
      start: 'Header & sponsor',
      markers: [
        [/^📅/, "Editor's letter"],
        [/^In the Know$/i, 'In the Know'],
        [/^What You Need to Know$/i, 'What You Need to Know'],
        [/^Quote of the Week$/i, 'Quote of the Week'],
        [/^ICYMI$/i, 'ICYMI'],
        [/^(Find Something To Do|Things to Do)/i, 'Things to Do'],
        [/^Choose Your Adventure/i, 'Choose Your Adventure'],
        [/^Photo of the Week$/i, 'Photo of the Week'],
        [/^Around Town$/i, 'Around Town'],
      ],
      footer: /^(What did you think about this week|📫|Follow D Magazine on social media)/i,
    },
  },
  {
    id: 'sidedish',
    name: 'SideDish',
    cadence: 'Weekly, Wednesdays',
    match: { subscriptionId: '576088', name: /^SideDish Newsletter/i },
    sections: {
      order: ['Header & sponsor', 'Lead story', 'Sponsored & ads', 'More stories', 'Footer'],
      start: 'Header & sponsor',
      markers: [[/^From the Desk of/i, 'Lead story']],
      // The lead story is the first article under "From the Desk of"; every
      // other article after it is "More stories".
      firstOnly: { 'Lead story': 'More stories' },
    },
  },
  {
    id: 'thingstodo',
    name: 'Things To Do',
    cadence: 'Weekly, Thursdays',
    match: { subscriptionId: '614261663', name: /^TTD\b/i, notSubject: /StrongSide/i },
    sections: {
      order: ["Header & editor's intro", 'Event picks', 'See all things to do', 'Sponsored & ads', 'Feature stories', "What We're Talking About", 'Footer'],
      start: "Header & editor's intro",
      markers: [[/^What We.re Talking About/i, "What We're Talking About"]],
      linkRules: [
        // The weekend guide link counts as "See all things to do" wherever it
        // appears; the first one after the event picks closes them.
        { url: /\/guides\/things-to-do-weekend-dallas/i, section: 'See all things to do', after: { 'Event picks': 'Feature stories' } },
        // The first ticket/learn-more link after the editor's intro opens the
        // event picks.
        { inSection: "Header & editor's intro", text: /→\s*$/, section: 'Event picks', switchTo: 'Event picks' },
      ],
    },
  },
  {
    id: 'strongside',
    name: 'StrongSide',
    cadence: 'Weekly, Fridays',
    match: { subscriptionId: '18044839', name: /^StrongSide Newsletter/i, notSubject: /Exclusive/i },
    sections: {
      order: ["Editor's note", 'The Show (episode links)', 'Sponsored & ads', 'Sports roundups', 'Reading List', 'More stories', "What I'm Watching", 'Footer'],
      start: "Editor's note",
      markers: [
        [/^Reading List$/i, 'Reading List'],
        [/^(Football|Basketball|Hockey|Baseball)$/i, 'Sports roundups'],
        [/^What I.m Watching/i, "What I'm Watching"],
        [/^More (stories|from)/i, 'More stories'],
      ],
      linkRules: [{ url: PODCAST, section: 'The Show (episode links)' }],
    },
  },
  {
    id: 'frontburner',
    name: 'FrontBurner Daily Recap',
    cadence: 'Weekdays (RSS)',
    rss: true,
    match: { subscriptionId: '3221559852', name: /^FrontBurner - RSS Feed/i, type: /RSS_EMAIL_CHILD/ },
    // FrontBurner is built from the blog feed, so it has no fixed sections:
    // its page ranks the individual stories readers clicked instead.
    sections: null,
  },
  {
    id: 'dceo',
    name: 'D CEO Weekly',
    cadence: 'Weekly, Tuesdays',
    match: { subscriptionId: '576118', name: /^D CEO Newsletter/i },
    sections: {
      order: ['Header', 'Lead story', 'Sponsored & ads', 'Business News + Features', 'Personnel Moves', 'Business Briefs', 'Subscription offer', 'Footer'],
      start: 'Header',
      markers: [
        [DATE_LINE, 'Lead story'],
        [/^Personnel Moves/i, 'Personnel Moves'],
        [/^Business Briefs/i, 'Business Briefs'],
        [/^Request D CEO Magazine/i, 'Subscription offer'],
      ],
      firstOnly: { 'Lead story': 'Business News + Features' },
      linkRules: [{ url: /d-ceo-request|request-d-ceo/i, section: 'Subscription offer' }],
      footer: /^(Follow D CEO|Follow D Magazine|D Magazine thanks our partners)/i,
    },
  },
  {
    id: 'dceorealestate',
    name: 'D CEO Real Estate',
    cadence: 'Every other Thursday',
    match: { subscriptionId: '576106', name: /^D CEO Real Estate/i },
    sections: {
      order: ['Header', 'Lead story', 'Sponsored & ads', 'Top Industry News', 'Real Estate Briefs', 'Subscription offer', 'Footer'],
      start: 'Header',
      markers: [
        [DATE_LINE, 'Lead story'],
        [/^Top Industry News/i, 'Top Industry News'],
        [/^Real Estate Briefs/i, 'Real Estate Briefs'],
        [/^Request D CEO Magazine/i, 'Subscription offer'],
      ],
      firstOnly: { 'Lead story': 'Top Industry News' },
      linkRules: [{ url: /d-ceo-request|request-d-ceo/i, section: 'Subscription offer' }],
      footer: /^(Follow D CEO|Follow D Magazine|D Magazine thanks our partners)/i,
    },
  },
  {
    id: 'hotproperties',
    name: 'Hot Properties',
    cadence: 'Weekly, Saturdays',
    match: { subscriptionId: '576134', name: /^Hot Propert/i, subject: /^Hot Properties/i },
    sections: {
      order: ['Masthead & nav', 'Featured home', 'More homes', 'Sponsored & ads', 'Footer'],
      start: 'Masthead & nav',
      markers: [
        [/^BUY D HOME$/i, 'Featured home'],
        [/^More Homes/i, 'More homes'],
      ],
    },
  },
  {
    id: 'athome',
    name: 'AtHome',
    cadence: 'Monthly',
    match: { subscriptionId: '576134', nameOrSubject: /AtHome/i },
    sections: {
      order: ['Masthead & nav', 'Lead story', 'Sponsored & ads', 'More stories', 'Hot Properties', 'Footer'],
      start: 'Masthead & nav',
      markers: [
        [/^BUY D HOME$/i, 'Lead story'],
        [/^More From D Home/i, 'More stories'],
      ],
      firstOnly: { 'Lead story': 'More stories' },
      // Hot Property stories count as "Hot Properties" wherever they appear
      // below the masthead (the masthead's own Hot Properties nav link stays
      // in the masthead).
      linkRules: [{ notInSection: 'Masthead & nav', url: /\/hot-propert|\/\d{4}\/\d{2}\/hot-/i, section: 'Hot Properties' }],
    },
  },
];

export const NEWSLETTER_BY_ID = Object.fromEntries(NEWSLETTERS.map(n => [n.id, n]));

// Dates the whole hub annotates: HubSpot began filtering automated (bot)
// opens and clicks on July 16, and unengaged contacts were removed from the
// lists on August 15.
export const EVENTS = [
  { date: '2026-07-16', label: 'HubSpot starts filtering bot opens and clicks' },
  { date: '2026-08-15', label: 'Unengaged contacts removed' },
];
export const CLEANUP_DATE = '2026-08-15';

// Which newsletter a HubSpot marketing email belongs to, or null.
//   email: { name, subject, subscriptionId, type }
export function newsletterFor(email) {
  for (const n of NEWSLETTERS) {
    const m = n.match;
    if (m.subscriptionId && String(email.subscriptionId || '') !== m.subscriptionId) continue;
    if (m.type && !m.type.test(email.type || '')) continue;
    if (m.name && !m.name.test(email.name || '')) continue;
    if (m.subject && !m.subject.test(email.subject || '')) continue;
    if (m.nameOrSubject && !m.nameOrSubject.test(`${email.name || ''} ${email.subject || ''}`)) continue;
    if (m.notSubject && m.notSubject.test(email.subject || '')) continue;
    return n;
  }
  return null;
}
