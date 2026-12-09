// approved-route.js
// Reads the "Content Moderator | Approved Comments" Google Sheet through its Apps Script
// web app and serves it to the tracker as JSON at GET /api/approved (signed-in users only).
//
// Usage in server.js:
//   const mountApproved = require('./approved-route');
//   mountApproved(app, requireLogin);   // use the same auth middleware as /api/reports
//
// Environment variables (Render > your service > Environment):
//   APPROVED_SCRIPT_URL     the Web app URL from the Apps Script deployment (ends in /exec)
//   APPROVED_SCRIPT_SECRET  the same SECRET you typed in the Apps Script
//
// Needs Node 18+ (built-in fetch). No extra npm packages.

const path = require('path');
const fs = require('fs');

const SCRIPT_URL = process.env.APPROVED_SCRIPT_URL || '';
const SCRIPT_SECRET = process.env.APPROVED_SCRIPT_SECRET || '';
const CACHE_MS = 60 * 1000; // re-read the sheet at most once a minute

// Column headers are matched by name, so reordering columns in the sheet is fine.
const COLUMNS = {
  ts: /^timestamp/i,
  task: /task\s*id/i,
  author: /author/i,
  reason: /reason/i,
  violation: /violation/i,
  details: /additional/i,
  comment: /approved\s*comment/i,
  email: /^email/i,                 // the Gmail the form records
  workEmail: /airtasker\s*email/i,  // optional formula column with their @airtasker.com email
  screenshot: /screenshot/i         // Google Drive link(s) from the form's upload question
};

// The script sends dates as "YYYY-MM-DDTHH:MM:SS" in the sheet's time zone.
// Also accept "M/D/YYYY H:MM:SS" in case a timestamp cell is stored as text.
function toWallClock(v) {
  const s = String(v || '').trim();
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(s)) return s.slice(0, 19);
  const m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?/);
  if (!m) return null;
  const p = (x) => String(x).padStart(2, '0');
  return `${m[3]}-${p(m[1])}-${p(m[2])}T${p(m[4])}:${m[5]}:${m[6] || '00'}`;
}

let cache = { at: 0, payload: null };

async function readSheet() {
  if (!SCRIPT_URL || !SCRIPT_SECRET) {
    throw new Error('APPROVED_SCRIPT_URL or APPROVED_SCRIPT_SECRET is not set in Render.');
  }
  const url = SCRIPT_URL + (SCRIPT_URL.includes('?') ? '&' : '?') + 'key=' + encodeURIComponent(SCRIPT_SECRET);
  const res = await fetch(url, { redirect: 'follow' });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch (e) {
    throw new Error('The Apps Script did not return data. Check the deployment has "Who has access: Anyone".');
  }
  if (data.error) throw new Error('Apps Script: ' + data.error);

  const values = data.values || [];
  const header = (values[0] || []).map((x) => String(x).trim());
  const idx = {};
  Object.keys(COLUMNS).forEach((k) => { idx[k] = header.findIndex((h) => COLUMNS[k].test(h)); });
  const cell = (row, k) => (idx[k] >= 0 && row[idx[k]] != null ? String(row[idx[k]]).trim() : '');

  const rows = [];
  values.slice(1).forEach((row, i) => {
    const ts = toWallClock(idx.ts >= 0 ? row[idx.ts] : null);
    if (!ts) return; // blank or unreadable row
    rows.push({
      ts,
      date: ts.slice(0, 10),
      task: cell(row, 'task'),
      author: cell(row, 'author'),
      reason: cell(row, 'reason'),
      violation: cell(row, 'violation'),
      details: cell(row, 'details'),
      comment: cell(row, 'comment'),
      screenshot: cell(row, 'screenshot'),
      // Prefer the Airtasker email; fall back to the Gmail if the lookup found nothing.
      email: (cell(row, 'workEmail') || cell(row, 'email')).toLowerCase()
    });
  });

  // The sheet's address is deliberately not sent to the browser.
  return { rows, fetchedAt: new Date().toISOString() };
}

module.exports = function mountApproved(app, requireLogin) {
  // The page itself: send signed-out visitors to the login page instead of showing JSON.
  // Works whether approved.html sits in /public or next to server.js.
  const pageFile = [
    path.join(__dirname, 'public', 'approved.html'),
    path.join(__dirname, 'approved.html'),
    path.join(process.cwd(), 'public', 'approved.html'),
    path.join(process.cwd(), 'approved.html'),
    path.join(__dirname, '..', 'public', 'approved.html')
  ].find((f) => fs.existsSync(f));
  console.log('Approved Comments page: ' + (pageFile || 'approved.html NOT FOUND'));

  app.get('/approved', (req, res) => {
    if (!req.user || req.user.mustChange) return res.redirect('/login');
    if (!pageFile) {
      return res.status(500).send('approved.html was not found on the server. Put it in the public folder, next to index.html.');
    }
    res.sendFile(pageFile);
  });

  app.get('/api/approved', requireLogin, async (req, res) => {
    try {
      const fresh = req.query.fresh === '1';
      if (!cache.payload || fresh || Date.now() - cache.at > CACHE_MS) {
        cache = { at: Date.now(), payload: await readSheet() };
      }
      res.json(cache.payload);
    } catch (e) {
      console.error('Approved comments sheet:', e.message);
      res.status(502).json({ error: 'Approved comments could not be loaded right now. Please try again in a minute.' });
    }
  });
};
