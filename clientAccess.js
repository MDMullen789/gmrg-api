// ── CLIENT PAGES: EMAIL ONE-TIME CODES ─────────────────────────
// A client opens their link, types their email, gets a one-time code by email, and that device is set up.
// Only emails the agent put on the client's profile (switch on) get a code. If that email is already set up
// on its allowed number of devices (or switched off), no code is sent: the agent gets an alert instead.
//
// No Firebase admin key: the page key is an HMAC of the link with CLIENT_KEY_SECRET, so only this server
// (and signed-in agents who ask it) can work it out. Firestore rules do the rest:
//   clientPages/{key}/seats/{sha256(key:email)}  readable without sign-in only while it has a free device slot.
//   clientPages/{key}/alerts/*                   this server files "someone asked from a new device" here.
//
// Railway variables:
//   CLIENT_KEY_SECRET   long random string (required). Changing it breaks every client link.
//   SMTP_USER           Google Workspace mailbox that sends the codes, e.g. a no-reply@ginamullen.com
//   SMTP_PASS           that mailbox's app password (Google Account → Security → App passwords)
//   SMTP_FROM_NAME      optional, default "Gina Mullen Realty Group"
//   LIBRARY_URL         optional, default https://gmrglibrary.netlify.app (link in agent alerts)

const crypto = require('crypto');
const nodemailer = require('nodemailer');

const PROJECT = process.env.FIREBASE_PROJECT_ID || 'gmrg-tour-library';
const FS = 'https://firestore.googleapis.com/v1/projects/' + PROJECT + '/databases/(default)/documents/';
const LIBRARY = (process.env.LIBRARY_URL || 'https://gmrglibrary.netlify.app').replace(/\/$/, '');
const CODE_TTL = 10 * 60 * 1000;

const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const linkOk = l => /^[A-Za-z0-9]{20,40}$/.test(String(l || ''));
const emailOk = e => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) && e.length <= 120;
const cleanEmail = e => String(e || '').trim().toLowerCase();
function pageKey(linkId) {
  const secret = process.env.CLIENT_KEY_SECRET;
  if (!secret || secret.length < 24) throw new Error('CLIENT_KEY_SECRET is not set');
  return crypto.createHmac('sha256', secret).update('client-page:' + linkId).digest('hex');
}
const seatId = (key, email) => sha(key + ':' + email);

// ── Small in-memory limits (one Railway instance) ──
const hits = new Map();
function limited(bucket, max, windowMs) {
  const now = Date.now(), arr = (hits.get(bucket) || []).filter(t => now - t < windowMs);
  if (arr.length >= max) { hits.set(bucket, arr); return true; }
  arr.push(now); hits.set(bucket, arr); return false;
}
const codes = new Map(); // linkId|email -> { hash, exp, tries }
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of codes) if (v.exp < now) codes.delete(k);
  for (const [k, v] of hits) if (!v.some(t => now - t < 3600000)) hits.delete(k);
}, 10 * 60 * 1000).unref();
const ipOf = req => String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();

// ── Firestore REST without sign-in (rules decide) ──
const str = v => (v && v.stringValue) || '';
async function fsGet(path) {
  const r = await fetch(FS + path);
  if (r.status === 200) return { status: 200, doc: await r.json() };
  return { status: r.status };
}
async function fsCreate(collectionPath, fields) {
  const r = await fetch(FS + collectionPath, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ fields }) });
  if (!r.ok) console.warn('[client] alert write', r.status, (await r.text()).slice(0, 200));
}

let mailer = null;
function mail() {
  if (!process.env.SMTP_USER || !process.env.SMTP_PASS) throw new Error('SMTP_USER / SMTP_PASS are not set');
  if (!mailer) mailer = nodemailer.createTransport({ host: 'smtp.gmail.com', port: 465, secure: true, auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS } });
  return mailer;
}
const FROM = () => '"' + (process.env.SMTP_FROM_NAME || 'Gina Mullen Realty Group').replace(/"/g, '') + '" <' + process.env.SMTP_USER + '>';
const esc = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

function codeEmail(code, first, agentName) {
  const text = 'Your code is ' + code + '\n\nEnter it on the page ' + (agentName ? agentName + ' ' : 'your agent ') + 'sent you. It works once and expires in 10 minutes.\n\nIf you didn’t ask for this, you can ignore this email.\n\nGina Mullen Realty Group · Real Broker, LLC';
  const html = '<div style="font-family:Helvetica,Arial,sans-serif;color:#1E2F2E;max-width:460px;margin:0 auto;padding:28px 20px">' +
    '<div style="font-size:13px;letter-spacing:.16em;font-weight:600">GINA MULLEN</div><div style="font-size:8px;letter-spacing:.4em;margin-top:3px;color:#5B6966">REALTY GROUP</div>' +
    '<p style="font-size:16px;margin:28px 0 8px">' + (first ? 'Hi ' + esc(first) + ',' : 'Hi,') + '</p>' +
    '<p style="font-size:15px;color:#4E5C59;margin:0 0 18px">Here’s your code to open the page ' + (agentName ? esc(agentName) + ' ' : 'your agent ') + 'sent you.</p>' +
    '<div style="font-family:Georgia,serif;font-size:36px;letter-spacing:.24em;background:#F3F0ED;border-radius:12px;padding:18px;text-align:center">' + code + '</div>' +
    '<p style="font-size:13px;color:#5B6966;margin:18px 0 0">It works once and expires in 10 minutes. If you didn’t ask for this, you can ignore this email.</p></div>';
  return { text, html };
}

module.exports = function mount(app, { requireSignInAlways }) {
  // Signed-in agents: the page key for one of their client links (used to publish the page).
  app.post('/api/client/key', requireSignInAlways, (req, res) => {
    const link = String((req.body || {}).link || '');
    if (!linkOk(link)) return res.status(400).json({ error: 'Bad link' });
    try { res.json({ key: pageKey(link) }); } catch (e) { console.error('[client]', e.message); res.status(503).json({ error: 'Client pages aren’t set up on the server yet.' }); }
  });

  // Client: ask for a code.
  app.post('/api/client/code', async (req, res) => {
    const link = String((req.body || {}).link || ''), email = cleanEmail((req.body || {}).email);
    if (!linkOk(link) || !emailOk(email)) return res.status(400).json({ error: 'bad' });
    if (limited('ip:' + ipOf(req), 20, 3600000) || limited('send:' + link + '|' + email, 3, 15 * 60000)) return res.status(429).json({ error: 'wait' });
    let key;
    try { key = pageKey(link); } catch (e) { console.error('[client]', e.message); return res.status(503).json({ error: 'setup' }); }
    try {
      const L = await fsGet('clientLinks/' + link);
      if (L.status !== 200) return res.status(404).json({ error: 'gone' });
      const lf = L.doc.fields || {};
      const seat = await fsGet('clientPages/' + key + '/seats/' + seatId(key, email));
      if (seat.status === 404) return res.status(404).json({ error: 'notfound' });
      if (seat.status === 403) {
        // Already set up on its allowed devices, or switched off: no code. Tell the agent.
        if (!limited('alert:' + link + '|' + email, 1, 30 * 60000)) {
          await fsCreate('clientPages/' + key + '/alerts', { email: { stringValue: email }, kind: { stringValue: 'device' }, at: { timestampValue: new Date().toISOString() } });
          const owner = str(lf.owner);
          if (owner) {
            const url = LIBRARY + '/clients.html' + (str(lf.client) ? '?c=' + encodeURIComponent(str(lf.client)) : '');
            mail().sendMail({ from: FROM(), to: owner, subject: 'New device asking for ' + (str(lf.first) || 'a client') + '’s page',
              text: 'Someone asked for a code for ' + email + ' on ' + (str(lf.first) || 'a client') + '’s page, but that email is already set up on another device (or switched off), so no code was sent.\n\nIf it’s really them, open their profile and choose “Allow one more device”, then ask them to request a code again. If it isn’t, check with your client.\n\n' + url })
              .catch(e => console.warn('[client] alert mail', e.message));
          }
        }
        return res.status(403).json({ error: 'full' });
      }
      if (seat.status !== 200) return res.status(502).json({ error: 'busy' });
      const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
      codes.set(link + '|' + email, { hash: sha(link + '|' + email + '|' + code), exp: Date.now() + CODE_TTL, tries: 0 });
      const m = codeEmail(code, str(lf.first), str(lf.agentName));
      await mail().sendMail({ from: FROM(), to: email, subject: 'Your code: ' + code, text: m.text, html: m.html });
      res.json({ ok: true });
    } catch (e) { console.error('[client] code', e.message); res.status(502).json({ error: 'busy' }); }
  });

  // Client: check the code. Right code once → the page key, so this device can set itself up.
  app.post('/api/client/verify', (req, res) => {
    const link = String((req.body || {}).link || ''), email = cleanEmail((req.body || {}).email), code = String((req.body || {}).code || '').replace(/\D/g, '');
    if (!linkOk(link) || !emailOk(email) || code.length !== 6) return res.status(400).json({ error: 'bad' });
    if (limited('vip:' + ipOf(req), 60, 3600000)) return res.status(429).json({ error: 'wait' });
    const k = link + '|' + email, c = codes.get(k);
    if (!c || c.exp < Date.now()) { codes.delete(k); return res.status(410).json({ error: 'expired' }); }
    c.tries++;
    const a = Buffer.from(c.hash), b = Buffer.from(sha(k + '|' + code));
    if (!crypto.timingSafeEqual(a, b)) { if (c.tries >= 5) codes.delete(k); return res.status(401).json({ error: c.tries >= 5 ? 'expired' : 'wrong' }); }
    codes.delete(k); // one use
    let key; try { key = pageKey(link); } catch (e) { return res.status(503).json({ error: 'setup' }); }
    res.json({ key, seat: seatId(key, email) });
  });

  // Signed-in agents: send one after-closing reminder (written on the Clients page) to one client's emails.
  // From the team mailbox under the agent's name; replies go to the agent.
  app.post('/api/client/remind', requireSignInAlways, async (req, res) => {
    const b = req.body || {}, agent = (req.agent && req.agent.email) || '';
    const to = (Array.isArray(b.to) ? b.to : []).map(cleanEmail).filter(emailOk).slice(0, 6);
    const subject = String(b.subject || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 160);
    const text = String(b.text || '').slice(0, 6000);
    const replyTo = cleanEmail(b.replyTo);
    if (!to.length || !subject || !text) return res.status(400).json({ error: 'Missing email, subject or message' });
    if (!replyTo.endsWith('@' + (process.env.TEAM_DOMAIN || 'ginamullen.com')) || (agent && replyTo !== agent)) return res.status(400).json({ error: 'Replies must go to your own email' });
    if (limited('remind:' + (agent || ipOf(req)), 300, 24 * 3600000)) return res.status(429).json({ error: 'Too many reminders today' });
    const name = String(b.fromName || '').replace(/["<>\r\n]/g, '').slice(0, 60);
    const html = '<div style="font-family:Helvetica,Arial,sans-serif;color:#1E2F2E;max-width:560px;font-size:15px;line-height:1.55">' +
      esc(text).replace(/(https:\/\/[^\s<]+)/g, '<a href="$1" style="color:#1F5C5C">$1</a>').replace(/\n/g, '<br>') + '</div>';
    try {
      await mail().sendMail({ from: '"' + (name ? name + ' · ' : '') + 'Gina Mullen Realty Group" <' + process.env.SMTP_USER + '>', to, replyTo, subject, text, html });
      res.json({ ok: true });
    } catch (e) { console.error('[client] remind', e.message); res.status(502).json({ error: 'Couldn’t send email' }); }
  });

  // On each reminder date, nudge the agents that reminders are ready (no client data needed).
  // REMINDER_NUDGE_TO: comma-separated agent emails (default: the team owners).
  const NUDGES = [['01-05', 'Homestead: you can file now'], ['01-25', 'Settlement statement for taxes'], ['04-01', 'Homestead: last call'], ['04-15', 'Protest season'], ['05-05', 'Protest: final nudge']];
  const nudged = new Set();
  setInterval(() => {
    const now = new Date(), ct = new Date(now.toLocaleString('en-US', { timeZone: 'America/Chicago' }));
    const md = String(ct.getMonth() + 1).padStart(2, '0') + '-' + String(ct.getDate()).padStart(2, '0');
    const hit = NUDGES.find(n => n[0] === md); if (!hit || ct.getHours() !== 9) return;
    const tag = ct.getFullYear() + '-' + md; if (nudged.has(tag)) return; nudged.add(tag);
    const to = (process.env.REMINDER_NUDGE_TO || process.env.TEAM_OWNERS || 'matt@ginamullen.com,gina@ginamullen.com,shaylee@ginamullen.com').split(',').map(s => s.trim()).filter(Boolean);
    if (!process.env.SMTP_USER) return;
    mail().sendMail({ from: FROM(), to: process.env.SMTP_USER, bcc: to, subject: 'Client reminders ready: ' + hit[1],
      text: '“' + hit[1] + '” reminders are ready for your past clients.\n\nOpen Clients to review the list and send: ' + LIBRARY + '/clients.html\n\nNothing goes to a client until you click Send.' })
      .catch(e => console.warn('[client] nudge', e.message));
  }, 15 * 60 * 1000).unref();
};
module.exports.pageKey = pageKey;
module.exports.seatId = seatId;
