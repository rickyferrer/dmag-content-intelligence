// One-off: re-run the user-need classifier on articles that were already
// classified, e.g. after the prompt in classify/userNeeds.js changes (the daily
// cron only picks up new or edited articles, so old labels never refresh on
// their own). Costs one Claude call per article — scope it with the flags.
//
//   --issue=<publication/year/month>   only articles under that issue URL
//                                      (e.g. d-magazine/2026/november)
//   --need=<user_need>                 only articles currently labeled that way
//   --limit=<n>                        stop after n articles
//
//   node server/scripts/reclassify-needs.mjs --issue=d-magazine/2026/november
//   node server/scripts/reclassify-needs.mjs --issue=d-magazine/2026/november --need=divert_me
import { getDb } from '../db.js';
import { classifySingle } from '../classify/userNeeds.js';

const arg = (name) => process.argv.find(a => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const issue = arg('issue');
const need = arg('need');
const limit = parseInt(arg('limit') || '0', 10);

if (!issue && !need) {
  console.error('Pass at least --issue=<publication/year/month> or --need=<user_need> so this does not reclassify everything.');
  process.exit(1);
}

const where = ["title IS NOT NULL AND title != ''", "content_type != 'video'"];
const params = [];
if (issue) { where.push('(url LIKE ? OR publication_override = ?)'); params.push(`%/publications/${issue}/%`, issue); }
if (need) { where.push('user_need = ?'); params.push(need); }

const db = getDb();
let rows = db.prepare(`SELECT wp_id, title, user_need FROM content WHERE ${where.join(' AND ')} ORDER BY published_at DESC`).all(...params);
if (limit > 0) rows = rows.slice(0, limit);
console.log(`Reclassifying ${rows.length} articles`);

let done = 0, changed = 0, errors = 0;
for (const row of rows) {
  try {
    const result = await classifySingle(row.wp_id);
    done++;
    if (result.user_need !== row.user_need) changed++;
    console.log(`[${done}/${rows.length}] ${row.title.slice(0, 60)}: ${row.user_need || 'none'} -> ${result.user_need || 'none'}`);
  } catch (err) {
    errors++;
    console.error(`Error on ${row.wp_id} "${row.title}":`, err.message);
  }
  await new Promise(r => setTimeout(r, 300));
}
console.log(`Done. Reclassified: ${done}, changed label: ${changed}, errors: ${errors}`);
process.exit(0);
