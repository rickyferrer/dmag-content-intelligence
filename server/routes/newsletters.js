import express, { Router } from 'express';
import { getDb, logAudit } from '../db.js';
import { requireAdmin } from '../auth.js';
import { GROUPS, NEWSLETTERS, EVENTS, CLEANUP_DATE } from '../newsletters/config.js';
import { newsletterData, importReportHistory } from '../newsletters/store.js';
import { hubspotConfigured } from '../sync/hubspot.js';

const router = Router();

const safeDecode = (s) => { try { return s ? decodeURIComponent(s) : null; } catch { return null; } };

// GET /api/newsletters — everything the Newsletters tab draws, in one go
// (nine newsletters × about a year of weekly sends is a few hundred rows).
router.get('/', (req, res) => {
  res.json({
    groups: GROUPS,
    newsletters: NEWSLETTERS.map(n => ({
      id: n.id, name: n.name, cadence: n.cadence, rss: !!n.rss,
      sectionOrder: n.sections?.order || null,
    })),
    events: EVENTS,
    cleanupDate: CLEANUP_DATE,
    hubspotConfigured: hubspotConfigured(),
    ...newsletterData(getDb()),
  });
});

// POST /api/newsletters/import — body is the hand-built "D Newsletter
// Reports" HTML page; loads its history (see newsletters/store.js).
router.post('/import', requireAdmin, express.text({ type: '*/*', limit: '15mb' }), (req, res) => {
  const html = typeof req.body === 'string' ? req.body : '';
  if (!html.includes('id="data"')) return res.status(400).json({ error: 'That file doesn’t look like the D Newsletter Reports page.' });
  try {
    const result = importReportHistory(getDb(), html, { filename: safeDecode(req.get('X-Filename')) || null });
    logAudit(req.auth?.user || 'unknown', 'import_newsletter_history', result);
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

export default router;
