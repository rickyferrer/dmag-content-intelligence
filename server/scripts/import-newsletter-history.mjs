// Load the history from the hand-built "D Newsletter Reports" page into the
// newsletter tables. Same import as Settings → Newsletter history, for when
// you have shell access instead:
//
//   node --env-file=.env server/scripts/import-newsletter-history.mjs path/to/D-Newsletter-Reports.html
//
// Safe to re-run: imported rows are replaced, rows the HubSpot sync wrote are
// left alone.
import fs from 'fs';
import path from 'path';
import { getDb } from '../db.js';
import { importReportHistory } from '../newsletters/store.js';

const file = process.argv[2];
if (!file) {
  console.error('Usage: node server/scripts/import-newsletter-history.mjs <D-Newsletter-Reports.html>');
  process.exit(1);
}
const html = fs.readFileSync(file, 'utf8');
const result = importReportHistory(getDb(), html, { filename: path.basename(file) });
console.log('Imported sends per newsletter:', result.sends);
console.log('Weeks of email traffic:', result.weeks);
