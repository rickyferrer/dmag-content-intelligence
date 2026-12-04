import Database from 'better-sqlite3';
import path from 'path';
import { fileURLToPath } from 'url';
import { DATA_START } from './utils/dataStart.js';
import { initNewsletterSchema } from './newsletters/store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DB_PATH = process.env.DB_PATH || path.join(__dirname, '..', 'content.db');

let db;

export function getDb() {
  if (!db) {
    db = new Database(DB_PATH);
    db.pragma('journal_mode = WAL');
    db.pragma('foreign_keys = ON');
    initSchema();
  }
  return db;
}

function initSchema() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS content (
      id INTEGER PRIMARY KEY,
      wp_id INTEGER UNIQUE,
      slug TEXT,
      url TEXT,
      title TEXT,
      content_text TEXT,
      content_type TEXT,
      author TEXT,
      published_at TEXT,
      modified_at TEXT,
      section TEXT,
      categories TEXT,
      tags TEXT,
      subscription_required INTEGER DEFAULT 0,
      user_need TEXT,
      user_need_secondary TEXT,
      user_need_confidence REAL,
      user_need_rationale TEXT,
      classified_at TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS analytics_snapshots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      wp_id INTEGER,
      snapshot_at TEXT,
      ga4_pageviews INTEGER,
      ga4_users INTEGER,
      ga4_loyal_users INTEGER,
      ga4_inmarket_pageviews INTEGER,
      ga4_loyal_inmarket_pv INTEGER,
      ga4_avg_engagement_time REAL,
      ga4_sessions INTEGER,
      ga4_subscribe_clicks INTEGER,
      ga4_email_signups INTEGER,
      ga4_ad_revenue REAL,
      mf_unique_users INTEGER,
      mf_pageviews INTEGER,
      mf_loyal_users INTEGER,
      mf_scroll_depth REAL,
      mf_recirculation_rate REAL,
      true_value REAL,
      FOREIGN KEY (wp_id) REFERENCES content(wp_id)
    );

    CREATE TABLE IF NOT EXISTS sync_state (
      key TEXT PRIMARY KEY,
      value TEXT,
      updated_at TEXT
    );

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    CREATE INDEX IF NOT EXISTS idx_content_wp_id ON content(wp_id);
    CREATE INDEX IF NOT EXISTS idx_content_type ON content(content_type);
    CREATE INDEX IF NOT EXISTS idx_content_section ON content(section);
    CREATE INDEX IF NOT EXISTS idx_content_user_need ON content(user_need);
    CREATE INDEX IF NOT EXISTS idx_content_published ON content(published_at);
    CREATE INDEX IF NOT EXISTS idx_snapshots_wp_id ON analytics_snapshots(wp_id);
    CREATE INDEX IF NOT EXISTS idx_snapshots_at ON analytics_snapshots(snapshot_at);
    -- Covering index for the "latest (or as-of) snapshot per article" subquery
    -- (SELECT wp_id, MAX(snapshot_at) ... GROUP BY wp_id) used across nearly
    -- every analytics query — with a year of history that would otherwise scan
    -- millions of rows instead of reading one index entry per article.
    CREATE INDEX IF NOT EXISTS idx_snapshots_wp_at ON analytics_snapshots(wp_id, snapshot_at);

    CREATE TABLE IF NOT EXISTS content_sources (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      wp_id       INTEGER,
      snapshot_at TEXT,
      source      TEXT,
      pageviews   INTEGER DEFAULT 0,
      FOREIGN KEY (wp_id) REFERENCES content(wp_id)
    );
    CREATE INDEX IF NOT EXISTS idx_sources_wp_snap ON content_sources(wp_id, snapshot_at);
    CREATE INDEX IF NOT EXISTS idx_sources_snap     ON content_sources(snapshot_at);
    CREATE INDEX IF NOT EXISTS idx_sources_source   ON content_sources(source);

    -- Site-wide daily pageviews by traffic source. content_sources above
    -- only holds one rolling-30-day total per article per sync, which can't
    -- be re-cut into an arbitrary date range; this can. Each sync upserts the
    -- days Marfeel returns (trailing 30), so history accumulates past 30
    -- days over time. Not per-article: Marfeel's per-article response has no
    -- per-day values, so type filtering isn't possible against this table.
    CREATE TABLE IF NOT EXISTS source_daily (
      date      TEXT,
      source    TEXT,
      pageviews INTEGER DEFAULT 0,
      PRIMARY KEY (date, source)
    );

    CREATE TABLE IF NOT EXISTS source_performance (
      id                  INTEGER PRIMARY KEY AUTOINCREMENT,
      snapshot_at         TEXT,
      channel             TEXT,
      users               INTEGER DEFAULT 0,
      sessions            INTEGER DEFAULT 0,
      subscribe_clicks    INTEGER DEFAULT 0,
      avg_engagement_time REAL    DEFAULT 0,
      ad_revenue          REAL    DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_srcperf_snap ON source_performance(snapshot_at);

    CREATE TABLE IF NOT EXISTS gsc_queries (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      wp_id       INTEGER,
      snapshot_at TEXT,
      query       TEXT,
      clicks      INTEGER DEFAULT 0,
      impressions INTEGER DEFAULT 0,
      ctr         REAL    DEFAULT 0,
      position    REAL    DEFAULT 0,
      FOREIGN KEY (wp_id) REFERENCES content(wp_id)
    );
    CREATE INDEX IF NOT EXISTS idx_gsc_wp_snap ON gsc_queries(wp_id, snapshot_at);
    CREATE INDEX IF NOT EXISTS idx_gsc_snap     ON gsc_queries(snapshot_at);

    -- Per-page (not per-query) daily GSC performance — used to detect the AI
    -- Overview "fingerprint" (impressions holding steady while CTR drops) for
    -- articles that never get enough clicks on any single query to show up
    -- in gsc_queries. One row per (wp_id, date); each sync overwrites the
    -- days it re-fetches, so this stays current without snapshot retention.
    CREATE TABLE IF NOT EXISTS gsc_page_daily (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      wp_id       INTEGER,
      date        TEXT,
      clicks      INTEGER DEFAULT 0,
      impressions INTEGER DEFAULT 0,
      ctr         REAL    DEFAULT 0,
      position    REAL    DEFAULT 0,
      FOREIGN KEY (wp_id) REFERENCES content(wp_id)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_gsc_daily_wp_date ON gsc_page_daily(wp_id, date);

    -- Microsoft Clarity reader-behavior snapshots (sync/clarity.js). Clarity's
    -- export API only looks back 1-3 days and allows ~10 calls a day, so there
    -- is no backfill: each daily sync stores the trailing 24 hours under the
    -- sync date, and this table is the only history. The frustration columns
    -- are COUNTS OF SESSIONS that hit the signal (rage click, dead click, ...)
    -- so days can be summed and divided by sessions for a true range rate.
    -- scroll_depth / active_time / total_time are per-session averages.
    CREATE TABLE IF NOT EXISTS clarity_page_daily (
      id               INTEGER PRIMARY KEY AUTOINCREMENT,
      wp_id            INTEGER,
      date             TEXT,
      sessions         INTEGER DEFAULT 0,
      users            INTEGER DEFAULT 0,
      scroll_depth     REAL    DEFAULT 0,
      active_time      REAL    DEFAULT 0,
      total_time       REAL    DEFAULT 0,
      dead_click       INTEGER DEFAULT 0,
      rage_click       INTEGER DEFAULT 0,
      quickback        INTEGER DEFAULT 0,
      excessive_scroll INTEGER DEFAULT 0,
      script_error     INTEGER DEFAULT 0,
      FOREIGN KEY (wp_id) REFERENCES content(wp_id)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_clarity_daily_wp_date ON clarity_page_daily(wp_id, date);
    CREATE INDEX IF NOT EXISTS idx_clarity_daily_date ON clarity_page_daily(date);

    -- One-time import of historical per-article newsletter signups from a
    -- Marfeel CSV export (server/scripts/import-historical-newsletter-signups.mjs).
    -- The live Marfeel API has no date-range/lookback capability at all (see
    -- marfeel.js) — this is the only way to see newsletter performance for
    -- content trafficked before this app started collecting it. Weekly
    -- grain, matching the export's cadence; not an ongoing sync.
    CREATE TABLE IF NOT EXISTS historical_newsletter_signups (
      id                       INTEGER PRIMARY KEY AUTOINCREMENT,
      wp_id                    INTEGER,
      week_start               TEXT,
      newsletter_signup        INTEGER DEFAULT 0,
      newsletter_signup_inline INTEGER DEFAULT 0,
      unique_users             INTEGER DEFAULT 0,
      imported_at              TEXT,
      FOREIGN KEY (wp_id) REFERENCES content(wp_id)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_hist_newsletter_wp_week ON historical_newsletter_signups(wp_id, week_start);

    -- Per-article subscribe_click history from GA4's Data API. Kept current
    -- by the daily analytics sync (sync/subscribeClicksDaily.js), which
    -- re-reads a recent window each run and reaches further back if the
    -- newest stored day is stale; server/scripts/backfill-historical-
    -- subscribe-clicks.mjs is for a manual deep backfill.
    -- Daily grain (subscribe_clicks is a safe-to-sum event count).
    CREATE TABLE IF NOT EXISTS historical_subscribe_clicks (
      id               INTEGER PRIMARY KEY AUTOINCREMENT,
      wp_id            INTEGER,
      date             TEXT,
      subscribe_clicks INTEGER DEFAULT 0,
      imported_at      TEXT,
      FOREIGN KEY (wp_id) REFERENCES content(wp_id)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_hist_subclicks_wp_date ON historical_subscribe_clicks(wp_id, date);

    -- Site-wide GA4 traffic by calendar date, independent of which articles
    -- were published that day. Lets date-range filters answer "how much
    -- traffic did the site get in this window" rather than only "how did
    -- articles published in this window perform" (the per-article/
    -- analytics_snapshots approach, which returns 0 for any range with no
    -- new publishes — e.g. a weekend — even though the site still had readers).
    CREATE TABLE IF NOT EXISTS site_daily_metrics (
      date                TEXT PRIMARY KEY,
      users               INTEGER DEFAULT 0,
      loyal_users         INTEGER DEFAULT 0,
      pageviews           INTEGER DEFAULT 0,
      sessions            INTEGER DEFAULT 0,
      subscribe_clicks    INTEGER DEFAULT 0,
      ad_revenue          REAL    DEFAULT 0,
      newsletter_signups  INTEGER DEFAULT 0,
      avg_engagement_time REAL    DEFAULT 0,
      updated_at          TEXT DEFAULT CURRENT_TIMESTAMP
    );

    -- Records every admin-gated mutation (sync triggers, score recalculation,
    -- scoring exclusion changes, destructive data cleanup, weight edits) —
    -- who (the admin Basic Auth username), what, and when.
    CREATE TABLE IF NOT EXISTS audit_log (
      id      INTEGER PRIMARY KEY AUTOINCREMENT,
      ts      TEXT DEFAULT CURRENT_TIMESTAMP,
      actor   TEXT,
      action  TEXT,
      details TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_audit_ts ON audit_log(ts);

    -- Insights chat history — lets a conversation survive a page reload, and
    -- lets follow-up questions ("what about last month?") be answered with
    -- the prior Q&A as context instead of starting from scratch every time.
    CREATE TABLE IF NOT EXISTS insight_conversations (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      title      TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS insight_messages (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      conversation_id INTEGER NOT NULL REFERENCES insight_conversations(id),
      role            TEXT NOT NULL,
      content         TEXT NOT NULL,
      queries_run     TEXT,
      created_at      TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_insight_messages_conv ON insight_messages(conversation_id);

    -- Google Cloud Natural Language content-category classification
    -- (https://docs.cloud.google.com/natural-language/docs/categories). One
    -- row per (article, category) since classifyText can return several
    -- categories per article with independent confidence scores — unlike
    -- user_need, which is a single primary/secondary pair on content itself.
    CREATE TABLE IF NOT EXISTS content_categories (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      wp_id       INTEGER NOT NULL,
      category    TEXT NOT NULL,
      confidence  REAL,
      snapshot_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_content_categories_wp ON content_categories(wp_id);
    CREATE INDEX IF NOT EXISTS idx_content_categories_cat ON content_categories(category);

    -- Editorial "Voice" taxonomy (requested by the VP of Audience
    -- Development) — a fixed 15-value set describing the tone/register of a
    -- piece (Witty, Snarky, Insider, ...), classified by Claude. One row per
    -- (article, voice): unlike user_need, an article can genuinely carry
    -- several voices at once (a FrontBurner post can be both Snarky and
    -- Insider), so this follows content_categories' multi-row shape rather
    -- than user_need's single primary/secondary columns on content itself.
    CREATE TABLE IF NOT EXISTS content_voices (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      wp_id       INTEGER NOT NULL,
      voice       TEXT NOT NULL,
      confidence  REAL,
      snapshot_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_content_voices_wp ON content_voices(wp_id);
    CREATE INDEX IF NOT EXISTS idx_content_voices_voice ON content_voices(voice);

    -- Rolling 30-day Content Value benchmark recalibration (see
    -- utils/benchmarkCheck.js) — flags a dimension when too much real content
    -- is maxing out its benchmark (proposing a higher value) or too little
    -- ever reaches it (proposing a lower one). One row per FLAGGED dimension
    -- per check run — a healthy dimension writes nothing, so an empty table
    -- since the last check means "nothing to review," not "never checked"
    -- (see sync_state's last_benchmark_check for that). Never auto-applied —
    -- applied_at/applied_by are set only when an admin clicks Apply.
    CREATE TABLE IF NOT EXISTS benchmark_checks (
      id                INTEGER PRIMARY KEY AUTOINCREMENT,
      checked_at        TEXT DEFAULT CURRENT_TIMESTAMP,
      benchmark_key     TEXT NOT NULL,
      direction         TEXT NOT NULL,  -- 'too_soft' | 'too_hard'
      current_value     REAL,
      recommended_value REAL,
      capping_pct       REAL,
      sample_size       INTEGER,
      dismissed         INTEGER DEFAULT 0,
      applied_at        TEXT,
      applied_by        TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_benchmark_checks_checked_at ON benchmark_checks(checked_at);

    -- Editor-defined goals ("hit 500K pageviews this month," "20 articles
    -- from the Food & Drink section this quarter") — see utils/goals.js for
    -- how progress/pacing against one of these is computed. metric and
    -- scope_type are validated against utils/goals.js's METRICS/SCOPES
    -- catalogs in routes/goals.js, not by a DB constraint, so the catalog
    -- can grow without a migration. scope_value is NULL for a site-wide goal.
    --
    -- recurrence = 'none' (default) is a plain one-off goal. 'monthly' means
    -- start_date/end_date are the CURRENT period only — utils/goals.js's
    -- rollForwardIfDue() advances them to the next calendar month once
    -- end_date is in the past (logging the closed period to goal_history
    -- first), so the same goal row keeps tracking "this month" indefinitely
    -- instead of silently going stale.
    CREATE TABLE IF NOT EXISTS goals (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      name        TEXT NOT NULL,
      metric      TEXT NOT NULL,
      scope_type  TEXT NOT NULL,
      scope_value TEXT,
      target      REAL NOT NULL,
      start_date  TEXT NOT NULL,
      end_date    TEXT NOT NULL,
      recurrence  TEXT NOT NULL DEFAULT 'none',
      archived    INTEGER DEFAULT 0,
      created_at  TEXT DEFAULT CURRENT_TIMESTAMP,
      updated_at  TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_goals_archived ON goals(archived);

    -- One row per closed period of a recurring goal (see rollForwardIfDue in
    -- utils/goals.js) — the result the goal had when its month ended, kept
    -- so "recurring" means a real month-over-month record instead of the
    -- previous period's outcome just disappearing when the goal rolls
    -- forward. A one-off (non-recurring) goal never writes here.
    CREATE TABLE IF NOT EXISTS goal_history (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      goal_id      INTEGER NOT NULL,
      period_start TEXT NOT NULL,
      period_end   TEXT NOT NULL,
      target       REAL NOT NULL,
      final_value  REAL NOT NULL,
      status       TEXT NOT NULL,
      closed_at    TEXT DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (goal_id) REFERENCES goals(id)
    );
    CREATE INDEX IF NOT EXISTS idx_goal_history_goal ON goal_history(goal_id);

    -- Competitor headlines for the Coverage Gaps report (see coverage/
    -- competitors.js). Feeds only reach back ~1 day for the busiest sites, so
    -- they're ingested every few hours and accumulated here; the weekly report
    -- then reads a 7-day window. Titles and links plus a short snippet only —
    -- never article bodies. title_from_url marks sources (the Dallas Morning
    -- News sitemap) that give no headline, so the title is a slug rewrite.
    CREATE TABLE IF NOT EXISTS competitor_articles (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      source         TEXT NOT NULL,
      url            TEXT NOT NULL UNIQUE,
      title          TEXT NOT NULL,
      title_from_url INTEGER DEFAULT 0,
      summary        TEXT,
      section        TEXT,
      published_at   TEXT,
      first_seen_at  TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_competitor_pub ON competitor_articles(published_at);
    CREATE INDEX IF NOT EXISTS idx_competitor_source ON competitor_articles(source);

    -- One generated Coverage Gaps report per week (keyed by that week's Monday).
    -- report_json holds the whole report (agenda as read, gaps, exclusives,
    -- resolved evidence links, source health) so the page renders from one row;
    -- re-running a week replaces it.
    CREATE TABLE IF NOT EXISTS coverage_reports (
      week_start   TEXT PRIMARY KEY,
      generated_at TEXT,
      model        TEXT,
      report_json  TEXT NOT NULL
    );

    -- Cloudflare Stream minutes viewed, per video per day (see
    -- sync/cloudflare.js). Keyed by the Stream video UID rather than wp_id:
    -- content.stream_video_id (from the post's acf.stream_video_id) is the
    -- join, so a re-published post or a video that isn't in content yet
    -- doesn't lose its history. Daily grain so any date range can be summed.
    -- Never pruned: Cloudflare only serves ~92 days back, so this table is the
    -- only long-term record of video viewing.
    CREATE TABLE IF NOT EXISTS video_minutes_daily (
      stream_video_id TEXT NOT NULL,
      date            TEXT NOT NULL,
      minutes_viewed  REAL DEFAULT 0,
      PRIMARY KEY (stream_video_id, date)
    );
    CREATE INDEX IF NOT EXISTS idx_video_minutes_date ON video_minutes_daily(date);

    -- Latest trailing-30-day GA4 figures per article split by device category
    -- (mobile / desktop / tablet), powering the Content tab's device filter
    -- (see syncGA4ByDevice in sync/ga4.js). Only the latest run is kept — the
    -- whole table is replaced each sync — since unlike analytics_snapshots
    -- nothing here needs history. Same metric definitions as the overall
    -- per-article snapshot, so the two are directly comparable.
    CREATE TABLE IF NOT EXISTS content_device_metrics (
      wp_id               INTEGER NOT NULL,
      device              TEXT NOT NULL,
      pageviews           INTEGER DEFAULT 0,
      users               INTEGER DEFAULT 0,
      loyal_users         INTEGER DEFAULT 0,
      inmarket_pageviews  INTEGER DEFAULT 0,
      avg_engagement_time REAL    DEFAULT 0,
      sessions            INTEGER DEFAULT 0,
      subscribe_clicks    INTEGER DEFAULT 0,
      snapshot_at         TEXT,
      PRIMARY KEY (wp_id, device)
    );

    -- Disqus comment threads and comments (see sync/disqus.js). A thread is one
    -- article page's comment section; wp_id is NULL until it matches content.
    -- No comment text or commenter details are stored: author_key is a one-way
    -- hash, kept only to count distinct commenters.
    CREATE TABLE IF NOT EXISTS disqus_threads (
      thread_id     TEXT PRIMARY KEY,
      wp_id         INTEGER,
      link          TEXT,
      identifiers   TEXT,
      created_at    TEXT,
      comment_count INTEGER DEFAULT 0,
      likes         INTEGER DEFAULT 0,
      dislikes      INTEGER DEFAULT 0,
      checked_at    TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_disqus_threads_wp ON disqus_threads(wp_id);

    -- created_at is UTC; date is the Central-time calendar day.
    CREATE TABLE IF NOT EXISTS disqus_comments (
      comment_id   TEXT PRIMARY KEY,
      thread_id    TEXT NOT NULL,
      parent_id    TEXT,
      author_key   TEXT,
      is_anonymous INTEGER DEFAULT 0,
      created_at   TEXT,
      date         TEXT,
      likes        INTEGER DEFAULT 0,
      dislikes     INTEGER DEFAULT 0,
      seen_at      TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_disqus_comments_thread ON disqus_comments(thread_id, date);
    CREATE INDEX IF NOT EXISTS idx_disqus_comments_date ON disqus_comments(date);
    CREATE INDEX IF NOT EXISTS idx_disqus_comments_created ON disqus_comments(created_at);

    -- Thread likes/dislikes carry no timestamps, so these snapshots (a row for
    -- each day the numbers changed) are the only history they'll ever have.
    CREATE TABLE IF NOT EXISTS disqus_thread_daily (
      thread_id     TEXT NOT NULL,
      date          TEXT NOT NULL,
      comment_count INTEGER DEFAULT 0,
      likes         INTEGER DEFAULT 0,
      dislikes      INTEGER DEFAULT 0,
      PRIMARY KEY (thread_id, date)
    );

    -- Emoji reactions: each thread's current votes per emoji, and the changes
    -- seen between readings (Disqus gives no vote dates).
    CREATE TABLE IF NOT EXISTS disqus_reactions (
      thread_id   TEXT NOT NULL,
      reaction_id TEXT NOT NULL,
      label       TEXT,
      position    INTEGER DEFAULT 0,
      votes       INTEGER DEFAULT 0,
      PRIMARY KEY (thread_id, reaction_id)
    );
    CREATE TABLE IF NOT EXISTS disqus_reaction_changes (
      thread_id   TEXT NOT NULL,
      date        TEXT NOT NULL,
      reaction_id TEXT NOT NULL,
      label       TEXT,
      delta       INTEGER DEFAULT 0,
      PRIMARY KEY (thread_id, date, reaction_id)
    );
    CREATE INDEX IF NOT EXISTS idx_disqus_reaction_changes_date ON disqus_reaction_changes(date);
    CREATE TABLE IF NOT EXISTS disqus_reaction_checks (
      thread_id        TEXT PRIMARY KEY,
      first_checked_at TEXT,
      checked_at       TEXT
    );

    -- When each article's thread was last looked up, to rotate through older ones.
    CREATE TABLE IF NOT EXISTS disqus_content_checks (
      wp_id      INTEGER PRIMARY KEY,
      checked_at TEXT
    );
  `);

  // Schema migrations — safe to run on every startup
  try { db.exec('ALTER TABLE analytics_snapshots ADD COLUMN mf_newsletter_signups INTEGER DEFAULT 0'); } catch {}
  try { db.exec("ALTER TABLE content ADD COLUMN writer TEXT DEFAULT ''"); } catch {}
  try { db.exec('ALTER TABLE content ADD COLUMN excluded_from_scoring INTEGER DEFAULT 0'); } catch {}
  try { db.exec('ALTER TABLE site_daily_metrics ADD COLUMN newsletter_signups INTEGER DEFAULT 0'); } catch {}
  try { db.exec('ALTER TABLE content ADD COLUMN nlp_classified_at TEXT'); } catch {}
  try { db.exec('ALTER TABLE content ADD COLUMN stream_video_id TEXT'); } catch {}
  try { db.exec('CREATE INDEX IF NOT EXISTS idx_content_stream_video ON content(stream_video_id)'); } catch {}
  try { db.exec('ALTER TABLE content ADD COLUMN voice_classified_at TEXT'); } catch {}
  // "Lifetime Content Value" — see utils/trueValue.js's shapeForLifetime().
  // Deliberately a separate column from true_value, not a replacement: this
  // one factors in an article's full historical newsletter/subscribe-click
  // record, not just the trailing 30 days, and is only ever shown/sorted on
  // for individual articles (Content tab, article detail) — true_value keeps
  // feeding every grouped rollup (Sections, Writers, User Needs, etc.).
  try { db.exec('ALTER TABLE analytics_snapshots ADD COLUMN lifetime_value REAL'); } catch {}
  // Per-article LIFETIME GA4 totals (since LIFETIME_FLOOR in sync/ga4.js) — the
  // inputs to lifetime_value. Unlike analytics_snapshots' rolling-30-day
  // numbers, GA4 is asked for the whole date range at once, so users/loyal/
  // in-market are distinct readers over the article's life (never a sum of
  // days). One row per article, refreshed by the daily sync; the count
  // columns only ever move up (see sync/lifetimeMetrics.js), engagement is a
  // rate and just takes the latest value.
  db.exec(`
    CREATE TABLE IF NOT EXISTS lifetime_metrics (
      wp_id               INTEGER PRIMARY KEY,
      users               INTEGER DEFAULT 0,
      pageviews           INTEGER DEFAULT 0,
      sessions            INTEGER DEFAULT 0,
      loyal_users         INTEGER DEFAULT 0,
      inmarket_users      INTEGER DEFAULT 0,
      avg_engagement_time REAL DEFAULT 0,
      ad_revenue          REAL DEFAULT 0,
      updated_at          TEXT,
      since               TEXT
    )
  `);
  // `since` = the DATA_START the counts were taken from. Lets
  // sync/lifetimeMetrics.js replace (not high-water-mark) rows measured from a
  // different start date when DATA_START changes.
  try { db.exec('ALTER TABLE lifetime_metrics ADD COLUMN since TEXT'); } catch {}
  // WordPress featured-image URL (a display-size thumbnail, not the full
  // original) — see sync/wordpress.js's fetchMediaUrls().
  try { db.exec('ALTER TABLE content ADD COLUMN cover_image_url TEXT'); } catch {}
  // Manual issue assignment for reporting — e.g. an annually-updated guide
  // that lives under /guides/ (deliberately not tied to any one issue) but
  // should still roll up under a publication for reporting. NULL means "use
  // the URL" (the normal /publications/{pub}/{year}/{month}/ parse everyone
  // else gets); when set, it's "{pub}/{year}/{month}" — the exact same
  // string shape as the `issue` query param and by-issue's grouping key —
  // and wins over the URL everywhere an issue is derived (routes/content.js's
  // `issue` filter, routes/analytics.js's /by-issue and Vulnerability's
  // extractPublication). Set via PUT /api/content/:id/publication.
  try { db.exec('ALTER TABLE content ADD COLUMN publication_override TEXT'); } catch {}
  // Single-issue sales from Shopify (see sync/shopify.js): units per product
  // per day, replaced wholesale on every sync. shopify_product_map is the
  // manual override for which issue a product counts toward — "{pub}/{year}/
  // {month}", or 'ignore' — for titles the parser in sync/shopify.js misreads.
  db.exec(`
    CREATE TABLE IF NOT EXISTS shopify_sales_daily (
      product_id    TEXT NOT NULL,
      date          TEXT NOT NULL,
      product_title TEXT,
      units         INTEGER DEFAULT 0,
      revenue       REAL DEFAULT 0,
      PRIMARY KEY (product_id, date)
    );
    CREATE TABLE IF NOT EXISTS shopify_product_map (
      product_id TEXT PRIMARY KEY,
      issue      TEXT NOT NULL
    );
  `);
  // Per-user ownership (individual logins). No FK: users live in the separate
  // auth.db (see authDb.js). NULL = created before logins existed; bootstrapAdmin()
  // hands those to the first admin.
  try { db.exec('ALTER TABLE goals ADD COLUMN user_id INTEGER'); } catch {}
  try { db.exec("ALTER TABLE goals ADD COLUMN recurrence TEXT NOT NULL DEFAULT 'none'"); } catch {}
  try { db.exec('ALTER TABLE insight_conversations ADD COLUMN user_id INTEGER'); } catch {}
  db.exec('CREATE INDEX IF NOT EXISTS idx_goals_user ON goals(user_id)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_insight_conv_user ON insight_conversations(user_id)');

  // ── Newsletter signup history ──────────────────────────────────────────────
  // Marfeel's third newsletter goal (newsletter_signup_modal) — the weekly
  // CSV-import table only had columns for the first two.
  try { db.exec('ALTER TABLE historical_newsletter_signups ADD COLUMN newsletter_signup_modal INTEGER DEFAULT 0'); } catch {}

  // Per-article DAILY newsletter signups, captured by the daily sync (see
  // sync/newsletterDaily.js) and by the CSV importer's daily mode. Exists
  // because Marfeel's live API only ever reports a rolling 30-day total, so a
  // signup that isn't captured the day it falls out of that window is gone
  // for good. (The weekly table above was a one-time export that stopped at
  // Jul 27, which left a hole between it and the live window.) No FK to
  // content on purpose — the old-content cleanup deletes content rows.
  db.exec(`
    CREATE TABLE IF NOT EXISTS newsletter_signups_daily (
      wp_id                    INTEGER NOT NULL,
      date                     TEXT NOT NULL,
      newsletter_signup        INTEGER DEFAULT 0,
      newsletter_signup_inline INTEGER DEFAULT 0,
      newsletter_signup_modal  INTEGER DEFAULT 0,
      PRIMARY KEY (wp_id, date)
    );
    CREATE INDEX IF NOT EXISTS idx_newsletter_daily_date ON newsletter_signups_daily(date);
  `);

  // Signups added by hand — ones Marfeel never recorded (e.g. they happened
  // before an article's tracking was set up). Kept apart from the daily table
  // so they keep their real date yet count straight away: see the view below.
  db.exec(`
    CREATE TABLE IF NOT EXISTS newsletter_signups_manual (
      wp_id      INTEGER NOT NULL,
      date       TEXT NOT NULL,
      signups    INTEGER NOT NULL,
      note       TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      PRIMARY KEY (wp_id, date)
    );
  `);

  // Everything stored about past newsletter signups, weekly, daily and manual
  // rows together, as one (wp_id, period_start, signups, event_date) shape — what every
  // "history + live" total reads, so adding a goal or a source of history is a
  // change here instead of nine copies of the same SQL. period_start is a
  // week's Monday for the weekly rows and the day itself for the daily ones;
  // callers filter `period_start < <30 days ago>` so nothing double-counts
  // against the live rolling window. The weekly and daily tables never cover
  // the same days: the importer skips daily rows already inside a stored week.
  // event_date is when the signups happened — use it for anything that shows
  // dates. For manual rows period_start is set 31 days earlier than that: the
  // live window never held them, so the 30-day cutoff must pass them from their
  // real date on (and not before it, for "as of" comparisons). Dropped and
  // recreated every start so a definition change always takes effect.
  db.exec('DROP VIEW IF EXISTS newsletter_history_all');
  db.exec(`
    CREATE VIEW newsletter_history_all AS
      SELECT wp_id, week_start AS period_start,
             COALESCE(newsletter_signup, 0) + COALESCE(newsletter_signup_inline, 0) + COALESCE(newsletter_signup_modal, 0) AS signups,
             week_start AS event_date
        FROM historical_newsletter_signups
        WHERE week_start >= '${DATA_START}'
      UNION ALL
      SELECT wp_id, date AS period_start,
             COALESCE(newsletter_signup, 0) + COALESCE(newsletter_signup_inline, 0) + COALESCE(newsletter_signup_modal, 0) AS signups,
             date AS event_date
        FROM newsletter_signups_daily
        WHERE date >= '${DATA_START}'
      UNION ALL
      SELECT wp_id, date(date, '-31 days') AS period_start, signups, date AS event_date
        FROM newsletter_signups_manual
        WHERE date >= '${DATA_START}'
  `);

  // The subscribe-click history the dashboard actually counts: only days from
  // DATA_START on (see utils/dataStart.js). The table itself may hold earlier
  // days from the original backfill; they stay stored but are never read, so
  // moving DATA_START either way needs no data change. Every "history + live"
  // total reads this view, not the table — only the writers
  // (sync/subscribeClicksDaily.js and the backfill script) touch the table.
  db.exec('DROP VIEW IF EXISTS subscribe_clicks_history');
  db.exec(`
    CREATE VIEW subscribe_clicks_history AS
      SELECT wp_id, date, subscribe_clicks
        FROM historical_subscribe_clicks
        WHERE date >= '${DATA_START}'
  `);

  // One-time fix: site_daily_metrics.newsletter_signups has been labeled one
  // day late since it began. Marfeel's "last 1 day" is YESTERDAY's complete
  // total (verified: the value stored at 6 am equals what Marfeel reports at
  // 2 pm for the same call, and nested windows slice into exact calendar days
  // matching a per-day export), but it was filed under the day the sync ran.
  // Moving every value back a day makes row D hold what happened on D; the
  // latest row becomes 0 until the next sync fills it. Guarded by a flag so it
  // can only ever run once; the capture in scheduler.js now files under
  // yesterday, so the two changes ship together.
  if (!db.prepare("SELECT 1 FROM sync_state WHERE key = 'newsletter_daily_shift_v1'").get()) {
    const nonzero = db.prepare('SELECT date, newsletter_signups AS n FROM site_daily_metrics WHERE newsletter_signups > 0').all();
    const dayBefore = (iso) => new Date(new Date(iso + 'T00:00:00Z').getTime() - 86400000).toISOString().slice(0, 10);
    const clear = db.prepare('UPDATE site_daily_metrics SET newsletter_signups = 0 WHERE date = ?');
    // Upsert, not UPDATE: the day before the very first stored value may have
    // no row yet. Only the newsletter column is touched on conflict.
    const refile = db.prepare(`
      INSERT INTO site_daily_metrics (date, newsletter_signups, updated_at) VALUES (?, ?, datetime('now'))
      ON CONFLICT(date) DO UPDATE SET newsletter_signups = excluded.newsletter_signups
    `);
    db.transaction(() => {
      // Clear every day first, then re-file — a day's new home can be another
      // day's old one, so doing both in one pass would overwrite itself.
      for (const r of nonzero) clear.run(r.date);
      for (const r of nonzero) refile.run(dayBefore(r.date), r.n);
      db.prepare("INSERT OR REPLACE INTO sync_state (key, value, updated_at) VALUES ('newsletter_daily_shift_v1', ?, datetime('now'))")
        .run(`moved ${nonzero.length} nonzero days back one day`);
    })();
    if (nonzero.length) console.log(`[DB] Moved ${nonzero.length} site-wide newsletter daily values back one day (they were labeled a day late)`);
  }

  // One-time split of the old combined "loyal in-market" weight into two
  // independent weights (score_w_loyal, score_w_inmarket) — see
  // utils/trueValue.js. Runs exactly once per install: if score_w_inmarket
  // doesn't exist yet, this predates the split, so seed it (10) and — only
  // if score_w_loyal is still sitting at its pre-split default of 25 (i.e.
  // nobody has customized it) — reduce it to 15, preserving the same
  // combined 25% strategic weight this pair had before. An admin-customized
  // score_w_loyal is left untouched either way.
  const hasInmarketWeight = db.prepare("SELECT 1 FROM settings WHERE key = 'score_w_inmarket'").get();
  if (!hasInmarketWeight) {
    const currentLoyal = db.prepare("SELECT value FROM settings WHERE key = 'score_w_loyal'").get();
    if (!currentLoyal || currentLoyal.value === '25') {
      db.prepare("INSERT INTO settings (key, value) VALUES ('score_w_loyal', '15') ON CONFLICT(key) DO UPDATE SET value = '15'").run();
    }
    db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('score_w_inmarket', '10')").run();
  }

  // Seed default scoring weights if not present.
  // The Content Value score blends per-reader conversion/quality rates, weighted by
  // strategic priority. Subscriptions matter most; ad revenue (≈ traffic) is minor.
  const weights = {
    score_w_subscription: '40',  // subscribe-click rate per reader (the goal)
    score_w_loyal:        '15',  // share of audience that is loyal (repeat) readers
    score_w_inmarket:     '10',  // share of audience that is in-market (DFW-area) readers
    score_w_newsletter:   '15',  // newsletter signup rate per reader
    score_w_engagement:   '15',  // reading depth / attention
    score_w_ad_revenue:   '5',   // ad revenue per reader (minor — avoids "just pageviews")
    score_confidence_k:   '100', // readers needed before an article earns full confidence
    score_response_boost: '50',  // Engagement points a full comments/reactions response adds
  };

  const upsertSetting = db.prepare(`
    INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)
  `);
  for (const [key, value] of Object.entries(weights)) {
    upsertSetting.run(key, value);
  }

  // Seed default scoring benchmarks (the count/rate that earns a 100 on each
  // dimension) if not present — moved from hardcoded constants into settings
  // so the 30-day recalibration check (utils/benchmarkCheck.js) can propose
  // new values that take effect without a code deploy. Values here must
  // match utils/trueValue.js's DEFAULT_BENCHMARKS — that module can't be
  // imported here (avoids a circular import risk), so keep them in sync by
  // hand if either changes.
  const benchmarks = {
    benchmark_sub_count:     '5',    // subscribe clicks in 30 days
    benchmark_news_count:    '5',    // newsletter signups in 30 days
    benchmark_loyal_count:   '1400', // loyal (repeat) readers in 30 days
    benchmark_inmarket_share:'0.51', // DFW-area users ÷ total users
    benchmark_eng_seconds:   '800',  // avg engagement seconds
    benchmark_ad_rpm:        '71',   // (notional) ad revenue per 1,000 readers
    benchmark_commenter_count: '5',  // distinct commenters
    benchmark_reaction_count:  '50', // Disqus emoji votes
  };
  for (const [key, value] of Object.entries(benchmarks)) {
    upsertSetting.run(key, value);
  }

  initNewsletterSchema(db);
}

// actor: the signed-in username (req.auth.user), or 'system' for
// scheduled/cron-triggered actions. details: any JSON-serializable object.
export function logAudit(actor, action, details) {
  const db = getDb();
  db.prepare('INSERT INTO audit_log (actor, action, details) VALUES (?, ?, ?)')
    .run(actor || 'unknown', action, details != null ? JSON.stringify(details) : null);
}

export function getAuditLog(limit = 100) {
  const db = getDb();
  const rows = db.prepare('SELECT id, ts, actor, action, details FROM audit_log ORDER BY id DESC LIMIT ?').all(limit);
  return rows.map(r => ({ ...r, details: r.details ? JSON.parse(r.details) : null }));
}

// Every conversation function is scoped to its owner (userId) — a
// conversation another user owns is indistinguishable from one that
// doesn't exist.
export function listInsightConversations(userId, limit = 200) {
  const db = getDb();
  return db.prepare(`
    SELECT id, title, created_at, updated_at
    FROM insight_conversations
    WHERE user_id = ?
    ORDER BY updated_at DESC
    LIMIT ?
  `).all(userId, limit);
}

export function getInsightConversation(id, userId) {
  const db = getDb();
  const conversation = db.prepare('SELECT id, title, created_at, updated_at FROM insight_conversations WHERE id = ? AND user_id = ?').get(id, userId);
  if (!conversation) return null;
  const messages = db.prepare(`
    SELECT id, role, content, queries_run, created_at
    FROM insight_messages WHERE conversation_id = ? ORDER BY id
  `).all(id);
  return {
    ...conversation,
    messages: messages.map(m => ({ ...m, queries_run: m.queries_run ? JSON.parse(m.queries_run) : [] })),
  };
}

export function createInsightConversation(title, userId) {
  const db = getDb();
  return db.prepare('INSERT INTO insight_conversations (title, user_id) VALUES (?, ?)').run(title, userId).lastInsertRowid;
}

export function appendInsightMessage(conversationId, role, content, queriesRun = null) {
  const db = getDb();
  db.prepare('INSERT INTO insight_messages (conversation_id, role, content, queries_run) VALUES (?, ?, ?, ?)')
    .run(conversationId, role, content, queriesRun?.length ? JSON.stringify(queriesRun) : null);
  db.prepare('UPDATE insight_conversations SET updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(conversationId);
}

export function deleteInsightConversation(id, userId) {
  const db = getDb();
  if (!db.prepare('SELECT 1 FROM insight_conversations WHERE id = ? AND user_id = ?').get(id, userId)) return;
  db.prepare('DELETE FROM insight_messages WHERE conversation_id = ?').run(id);
  db.prepare('DELETE FROM insight_conversations WHERE id = ?').run(id);
}

// Most-recent N messages, chronological — bounds how much prior context (and
// token cost) a follow-up question drags along.
export function getRecentInsightMessages(conversationId, limit = 12) {
  const db = getDb();
  const rows = db.prepare(`
    SELECT role, content FROM insight_messages
    WHERE conversation_id = ? ORDER BY id DESC LIMIT ?
  `).all(conversationId, limit);
  return rows.reverse();
}

export function getSyncState(key) {
  const db = getDb();
  const row = db.prepare('SELECT value FROM sync_state WHERE key = ?').get(key);
  return row ? row.value : null;
}

export function setSyncState(key, value) {
  const db = getDb();
  db.prepare(`
    INSERT OR REPLACE INTO sync_state (key, value, updated_at)
    VALUES (?, ?, datetime('now'))
  `).run(key, value);
}

// Drops a sync_state row. Used to clear a "last error" marker once the step
// that wrote it succeeds, so the Settings page only shows a failure while it
// is still the latest outcome.
export function clearSyncState(key) {
  getDb().prepare('DELETE FROM sync_state WHERE key = ?').run(key);
}

export function getSettings() {
  const db = getDb();
  const rows = db.prepare('SELECT key, value FROM settings').all();
  return Object.fromEntries(rows.map(r => [r.key, parseFloat(r.value)]));
}

export function updateSettings(updates) {
  const db = getDb();
  const stmt = db.prepare(`
    INSERT OR REPLACE INTO settings (key, value, updated_at)
    VALUES (?, ?, datetime('now'))
  `);
  const updateMany = db.transaction((pairs) => {
    for (const [key, value] of pairs) {
      stmt.run(key, String(value));
    }
  });
  updateMany(Object.entries(updates));
}

// Goals are private to their creator — every function takes the owner's id.
export function listGoals(userId, includeArchived = false) {
  const db = getDb();
  const archived = includeArchived ? '' : 'AND archived = 0';
  return db.prepare(`SELECT * FROM goals WHERE user_id = ? ${archived} ORDER BY end_date ASC, created_at DESC`).all(userId);
}

export function getGoal(id, userId) {
  const db = getDb();
  return db.prepare('SELECT * FROM goals WHERE id = ? AND user_id = ?').get(id, userId);
}

export function createGoal(goal, userId) {
  const db = getDb();
  const result = db.prepare(`
    INSERT INTO goals (name, metric, scope_type, scope_value, target, start_date, end_date, recurrence, user_id)
    VALUES (@name, @metric, @scope_type, @scope_value, @target, @start_date, @end_date, @recurrence, @user_id)
  `).run({ recurrence: 'none', ...goal, user_id: userId });
  return getGoal(result.lastInsertRowid, userId);
}

export function updateGoal(id, goal, userId) {
  const db = getDb();
  db.prepare(`
    UPDATE goals SET
      name = @name, metric = @metric, scope_type = @scope_type, scope_value = @scope_value,
      target = @target, start_date = @start_date, end_date = @end_date, recurrence = @recurrence,
      updated_at = CURRENT_TIMESTAMP
    WHERE id = @id AND user_id = @user_id
  `).run({ recurrence: 'none', ...goal, id, user_id: userId });
  return getGoal(id, userId);
}

export function setGoalArchived(id, archived, userId) {
  const db = getDb();
  db.prepare('UPDATE goals SET archived = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND user_id = ?').run(archived ? 1 : 0, id, userId);
  return getGoal(id, userId);
}

export function deleteGoal(id, userId) {
  const db = getDb();
  // A recurring goal can have accumulated goal_history rows (its closed
  // periods) — the FK has no ON DELETE CASCADE, so those have to go first
  // or the delete fails outright once a goal has rolled forward even once.
  db.transaction(() => {
    db.prepare('DELETE FROM goal_history WHERE goal_id = ? AND goal_id IN (SELECT id FROM goals WHERE id = ? AND user_id = ?)').run(id, id, userId);
    db.prepare('DELETE FROM goals WHERE id = ? AND user_id = ?').run(id, userId);
  })();
}

// Advances a recurring goal to its next period (called by rollForwardIfDue
// in utils/goals.js once the current period has closed). Ownership-checked
// via user_id, same as every other goals.* writer here.
export function setGoalPeriod(id, userId, startDate, endDate) {
  const db = getDb();
  db.prepare('UPDATE goals SET start_date = ?, end_date = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND user_id = ?')
    .run(startDate, endDate, id, userId);
}

// Records a recurring goal's result for the period that just closed.
export function insertGoalHistory({ goal_id, period_start, period_end, target, final_value, status }) {
  const db = getDb();
  db.prepare(`
    INSERT INTO goal_history (goal_id, period_start, period_end, target, final_value, status)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(goal_id, period_start, period_end, target, final_value, status);
}

// Past closed periods for a recurring goal, most recent first. Joins through
// goals to enforce the same per-user ownership as every other goals.* reader.
export function listGoalHistory(goalId, userId) {
  const db = getDb();
  return db.prepare(`
    SELECT gh.* FROM goal_history gh
    JOIN goals g ON g.id = gh.goal_id
    WHERE gh.goal_id = ? AND g.user_id = ?
    ORDER BY gh.period_start DESC
  `).all(goalId, userId);
}

// The last `limit` closed periods only — what routes/goals.js embeds in
// every GET /api/goals response (for a recurring goal's card sparkline) so
// the list view doesn't need one extra request per recurring goal to show
// history. The full record is still GET /api/goals/:id/history above.
export function recentGoalHistory(goalId, userId, limit = 6) {
  const db = getDb();
  return db.prepare(`
    SELECT gh.* FROM goal_history gh
    JOIN goals g ON g.id = gh.goal_id
    WHERE gh.goal_id = ? AND g.user_id = ?
    ORDER BY gh.period_start DESC
    LIMIT ?
  `).all(goalId, userId, limit);
}

// Run db init when executed directly
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  getDb();
  console.log('Database initialized at', DB_PATH);
  process.exit(0);
}
