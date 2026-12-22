// ── OPEN HOUSE FEEDBACK SUMMARY ────────────────────────────────
// Visitors leave anonymous feedback on the open house page (openHouses/{id}/feedback/*).
// At the time the agent picked (2 hours after it ends, or 9 AM the next morning) this server:
//   1. reads the feedback, the hosting agent and the seller's contact,
//   2. has Claude write a short read of the patterns plus a lighter text for the seller,
//   3. emails the hosting agent (and whoever set it up) everything: every comment word for word, the
//      numbers, and the seller text with a one-tap "Text it" button. Nothing is texted automatically.
// Agents can also send it early from the Open House page (POST /api/openhouse/summary).
//
// Railway variables:
//   FIREBASE_SERVICE_ACCOUNT  the JSON key of a Firebase service account (required for this feature).
//                             Firebase console → Project settings → Service accounts → Generate new private key.
//                             Paste the whole file's contents as the value. Never commit it.
//   SMTP_USER, SMTP_PASS, SMTP_FROM_NAME   same mailbox as the client page codes
//   ANTHROPIC_API_KEY         already set
//   OPEN_HOUSE_CC             optional, extra emails (comma separated) copied on every summary
//   LIBRARY_URL               optional, default https://gmrglibrary.netlify.app

const crypto = require('crypto');
const nodemailer = require('nodemailer');
const Anthropic = require('@anthropic-ai/sdk');

const PROJECT = process.env.FIREBASE_PROJECT_ID || 'gmrg-tour-library';
const FS = 'https://firestore.googleapis.com/v1/projects/' + PROJECT + '/databases/(default)/documents';
const LIBRARY = (process.env.LIBRARY_URL || 'https://gmrglibrary.netlify.app').replace(/\/$/, '');
const OWNERS = (process.env.TEAM_OWNERS || 'matt@ginamullen.com,gina@ginamullen.com,shaylee@ginamullen.com').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);

// ── Service account → Google access token (no extra package) ──
let sa = null, tok = { value: '', until: 0 };
function serviceAccount() {
  if (sa) return sa;
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!raw) throw new Error('FIREBASE_SERVICE_ACCOUNT is not set');
  sa = JSON.parse(raw);
  if (!sa.client_email || !sa.private_key) throw new Error('FIREBASE_SERVICE_ACCOUNT is not a service account key');
  return sa;
}
const b64url = b => Buffer.from(b).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
async function accessToken() {
  if (tok.value && Date.now() < tok.until) return tok.value;
  const k = serviceAccount(), now = Math.floor(Date.now() / 1000);
  const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const body = b64url(JSON.stringify({ iss: k.client_email, scope: 'https://www.googleapis.com/auth/datastore', aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 }));
  const sig = b64url(crypto.createSign('RSA-SHA256').update(head + '.' + body).sign(k.private_key));
  const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=' + encodeURIComponent('urn:ietf:params:oauth:grant-type:jwt-bearer') + '&assertion=' + head + '.' + body + '.' + sig });
  const j = await r.json();
  if (!r.ok || !j.access_token) throw new Error('service account token: ' + (j.error_description || j.error || r.status));
  tok = { value: j.access_token, until: Date.now() + 50 * 60 * 1000 };
  return tok.value;
}
async function fs(path, opts = {}) {
  const r = await fetch(FS + path, Object.assign({}, opts, { headers: Object.assign({ Authorization: 'Bearer ' + await accessToken(), 'Content-Type': 'application/json' }, opts.headers || {}) }));
  if (r.status === 404) return null;
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('Firestore ' + r.status + ' ' + ((j.error && j.error.message) || ''));
  return j;
}
// Firestore value → plain JS
function plain(v) {
  if (!v) return null;
  if ('stringValue' in v) return v.stringValue;
  if ('integerValue' in v) return +v.integerValue;
  if ('doubleValue' in v) return v.doubleValue;
  if ('booleanValue' in v) return v.booleanValue;
  if ('timestampValue' in v) return v.timestampValue;
  if ('nullValue' in v) return null;
  if ('mapValue' in v) return fields((v.mapValue || {}).fields);
  if ('arrayValue' in v) return ((v.arrayValue || {}).values || []).map(plain);
  return null;
}
const fields = f => Object.fromEntries(Object.entries(f || {}).map(([k, v]) => [k, plain(v)]));
const getDoc = async path => { const d = await fs('/' + path); return d ? Object.assign({ _id: d.name.split('/').pop(), _created: d.createTime }, fields(d.fields)) : null; };
async function listDocs(path) {
  const out = []; let page = '';
  do {
    const j = await fs('/' + path + '?pageSize=300' + (page ? '&pageToken=' + page : ''));
    ((j && j.documents) || []).forEach(d => out.push(Object.assign({ _id: d.name.split('/').pop(), _created: d.createTime }, fields(d.fields))));
    page = (j && j.nextPageToken) || '';
  } while (page);
  return out;
}

// ── Email ──
let mailer = null;
function mail() {
  if (!process.env.SMTP_USER || !process.env.SMTP_PASS) throw new Error('SMTP_USER / SMTP_PASS are not set');
  if (!mailer) mailer = nodemailer.createTransport({ host: 'smtp.gmail.com', port: 465, secure: true, auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS } });
  return mailer;
}
const FROM = () => '"' + (process.env.SMTP_FROM_NAME || 'Gina Mullen Realty Group').replace(/"/g, '') + '" <' + process.env.SMTP_USER + '>';
const esc = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const emailOk = e => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e || '');

const LABEL = {
  rating: { 5: 'Loved it', 4: 'Liked it', 3: 'It’s OK', 2: 'Not for me', 1: 'Not at all' },
  price: { low: 'A good deal', right: 'About right', high: 'On the high side' },
  interest: { looking: 'Just looking', consider: 'Would consider an offer', second: 'Wants a second look' }
};
const t12 = t => { if (!/^\d{2}:\d{2}$/.test(t || '')) return ''; const h = +t.slice(0, 2), m = t.slice(3); return (h % 12 || 12) + (m === '00' ? '' : ':' + m) + (h >= 12 ? ' PM' : ' AM'); };
const whenOf = o => [o.day ? new Date(o.day + 'T12:00:00Z').toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', timeZone: 'UTC' }) : '', t12(o.start) ? t12(o.start) + (t12(o.end) ? '–' + t12(o.end) : '') : ''].filter(Boolean).join(', ');
// The six open house questions (ShowingTime's listing-agent set, worded for visitors). Older pages sent liked/concerns + ratings; both still read.
const QS = [['impression', 'Overall impression'], ['liked', 'Liked most'], ['least', 'Liked least'], ['priceFeel', 'The price'], ['compare', 'Compared to other homes'], ['offer', 'What would help them make an offer'], ['concerns', 'Gave them pause']];
const answers = f => QS.filter(q => f[q[0]]).map(q => [q[1], String(f[q[0]])]);
const CATS = { curb: 'Curb appeal', layout: 'Layout', presentation: 'Presentation', backyard: 'Backyard' };
const money = n => '$' + Math.round(n).toLocaleString('en-US');
// Average 1–5 score per category, e.g. "4.5 / 5"; "Not rated" when nobody rated it.
const catLine = (fb, k) => { const v = fb.map(f => +f[k]).filter(x => x >= 1 && x <= 5); return v.length ? (Math.round(v.reduce((a, b) => a + b, 0) / v.length * 10) / 10) + ' / 5' : 'Not rated'; };
const guessLine = fb => { const g = fb.map(f => +f.priceGuess).filter(x => x >= 10000 && x <= 100000000).sort((a, b) => a - b);
  if (!g.length) return ''; if (g.length === 1) return 'One guest put the value at ' + money(g[0]) + '.';
  return g[0] === g[g.length - 1] ? 'Guests put the value at ' + money(g[0]) + '.' : 'Guests\u2019 price opinions ranged from ' + money(g[0]) + ' to ' + money(g[g.length - 1]) + '.'; };
const count = (list, key) => list.reduce((m, f) => { if (f[key]) m[f[key]] = (m[f[key]] || 0) + 1; return m; }, {});

async function claudeRead(o, fb) {
  if (!process.env.ANTHROPIC_API_KEY) throw new Error('ANTHROPIC_API_KEY not configured');
  const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  const rows = fb.map((f, i) => {
    const r = { n: i + 1 }; answers(f).forEach(a => { r[a[0]] = a[1]; });
    if (f.price) r.priceChoice = LABEL.price[f.price] || ''; if (f.interest) r.interestChoice = LABEL.interest[f.interest] || '';
    Object.keys(CATS).forEach(k => { if (f[k]) r[CATS[k]] = f[k] + '/5'; });
    if (f.rating) r.overall = LABEL.rating[f.rating] || ''; if (f.priceGuess) r.priceGuess = money(f.priceGuess);
    return r;
  });
  const prompt = 'Open house at ' + o.title + ' (' + whenOf(o) + '). ' + fb.length + ' visitors left anonymous feedback:\n' + JSON.stringify(rows, null, 1) + '\n\n' +
    'Return ONLY JSON with these keys:\n' +
    '"patterns": 2 to 5 short sentences for the listing team: what came up more than once, how visitors saw the price, how many seem serious. Plain and specific, with counts.\n' +
    '"loved": what buyers loved (from "Liked most" and "Overall impression"), a short phrase list for a seller text (e.g. "the backyard patio and the open kitchen"). Only things visitors actually said.\n' +
    '"mentioned": the honest concerns (from "Liked least", "The price" and "Compared to other homes") in one or two short sentences, worded kindly for the seller. Soften rude or harsh wording but keep the substance (if a room needs work, say so gently). Drop dollar estimates of repair costs. "" if no concerns.\n' +
    '"price": one sentence on how guests saw the price (from "The price"), e.g. "Most guests felt the price was in line with the area" or "Both guests felt the price sits on the higher side".\n' +
    '"interest": one short sentence on interest level (from "What would help them make an offer" and "Compared to other homes"), e.g. "One group is interested in a second showing" or "Mostly neighbors and early-stage buyers today".\n' +
    'No emojis, no visitor names, never invent anything that is not in the feedback.';
  const r = await client.messages.create({ model: 'claude-sonnet-4-6', max_tokens: 900, messages: [{ role: 'user', content: prompt }] });
  const text = (r.content && r.content[0] && r.content[0].text) || '';
  const a = text.indexOf('{'), b = text.lastIndexOf('}');
  const j = JSON.parse(text.slice(a, b + 1));
  const str = (v, n) => String(v || '').replace(/\s+/g, ' ').trim().slice(0, n);
  return { patterns: (Array.isArray(j.patterns) ? j.patterns : []).map(String).slice(0, 6), loved: str(j.loved, 200), mentioned: str(j.mentioned, 320), price: str(j.price, 200), interest: str(j.interest, 200) };
}

// The team's standard seller text, filled in. Ratings and the price range are counted here, not by Claude.
function sellerText(o, fb, read, sellerFirst, hostName, senderName) {
  const street = String(o.title || '').split(',')[0].trim() || 'the home';
  const guess = guessLine(fb);
  const same = hostName && senderName && hostName.split(' ')[0] === senderName.split(' ')[0];
  return 'Hi ' + (sellerFirst || 'there') + '! Thank you for letting us host an open house at ' + street + ' today. Here\u2019s a quick recap:\n' +
    'Traffic: ' + fb.length + ' visitor' + (fb.length === 1 ? '' : 's') + '\n' +
    'What buyers loved: ' + (read.loved || '\u2014') + '\n' +
    'What buyers mentioned: ' + (read.mentioned || 'Nothing negative came up.') + '\n' +
    'Price feedback: ' + [read.price, guess].filter(Boolean).join(' ') + '\n' +
    'Interest level: ' + (read.interest || '\u2014') + '\n' +
    (same ? 'I\u2019m' : (hostName || 'Our host') + ' is') + ' following up with every guest this week. We\u2019ll let you know right away if anything comes from it. Thank you again!\n' +
    (senderName || hostName || 'Gina Mullen Realty Group') + ', Gina Mullen Realty Group';
}

const visitorBits = f => [LABEL.rating[f.rating], f.price && 'Price: ' + LABEL.price[f.price], f.priceGuess && 'Thinks it\u2019s worth ' + money(f.priceGuess), LABEL.interest[f.interest]]
  .concat(Object.keys(CATS).filter(k => f[k]).map(k => CATS[k] + ' ' + f[k] + '/5')).filter(Boolean);
function buildEmail(o, fb, read, priv, hostName) {
  const n = fb.length, scores = fb.flatMap(f => f.rating ? [f.rating] : Object.keys(CATS).map(k => +f[k]).filter(x => x >= 1 && x <= 5)), avg = scores.length ? (scores.reduce((a, b) => a + b, 0) / scores.length).toFixed(1) : '';
  const price = count(fb, 'price'), interest = count(fb, 'interest');
  const line = (obj, labels) => Object.keys(labels).filter(k => obj[k]).map(k => labels[k] + ': ' + obj[k]).join(' · ') || 'No answers';
  const phone = priv && priv.sellerPhone, sellerName = (priv && priv.sellerName) || 'the seller';
  const smsHref = phone ? 'sms:+1' + phone + '?&body=' + encodeURIComponent(read.sellerText) : '';
  const listUrl = LIBRARY + '/open_house.html#mine';
  const card = (f, i) => '<tr><td style="padding:14px 0;border-bottom:1px solid #E7E2DA;font:14px/1.5 Arial,sans-serif;color:#1E2F2E">' +
    '<div style="font-size:12px;color:#7A8A86;margin-bottom:4px">Visitor ' + (i + 1) + visitorBits(f).map(x => ' · ' + esc(x)).join('') + '</div>' +
    answers(f).map(a => '<div style="margin:2px 0"><b>' + esc(a[0]) + ':</b> ' + esc(a[1]) + '</div>').join('') + (!answers(f).length ? '<div style="color:#7A8A86">No comments</div>' : '') + '</td></tr>';
  const html = '<div style="max-width:620px;margin:0 auto;font:15px/1.5 Arial,sans-serif;color:#1E2F2E">' +
    '<p style="font-size:11px;letter-spacing:2px;text-transform:uppercase;color:#C4973A;margin:0">Open house feedback</p>' +
    '<h1 style="font:400 26px Georgia,serif;margin:6px 0 4px">' + esc(o.title) + '</h1><p style="color:#7A8A86;margin:0 0 18px">' + esc(whenOf(o)) + (hostName ? ' · hosted by ' + esc(hostName) : '') + '</p>' +
    '<table style="width:100%;border-collapse:collapse;margin-bottom:18px"><tr>' +
    '<td style="padding:12px;background:#F3F0EA;border-radius:8px"><div style="font:400 26px Georgia,serif">' + n + '</div><div style="font-size:12px;color:#7A8A86">left feedback</div></td><td style="width:8px"></td>' +
    '<td style="padding:12px;background:#F3F0EA;border-radius:8px"><div style="font:400 26px Georgia,serif">' + (avg || '–') + '</div><div style="font-size:12px;color:#7A8A86">average out of 5</div></td></tr></table>' +
    '<p style="margin:0 0 4px"><b>Price:</b> ' + esc(line(price, LABEL.price)) + '</p><p style="margin:0 0 18px"><b>Interest:</b> ' + esc(line(interest, LABEL.interest)) + '</p>' +
    (read.patterns.length ? '<h2 style="font:400 19px Georgia,serif;margin:22px 0 8px">What stood out</h2><ul style="padding-left:18px;margin:0">' + read.patterns.map(p => '<li style="margin-bottom:6px">' + esc(p) + '</li>').join('') + '</ul>' : '') +
    '<h2 style="font:400 19px Georgia,serif;margin:22px 0 8px">Text for ' + esc(sellerName) + '</h2>' +
    '<div style="padding:14px 16px;background:#F3F0EA;border-left:3px solid #C4973A;border-radius:6px;white-space:pre-wrap">' + esc(read.sellerText) + '</div>' +
    (smsHref ? '<p style="margin:14px 0"><a href="' + esc(smsHref) + '" style="display:inline-block;padding:12px 22px;background:#1E2F2E;color:#fff;text-decoration:none;border-radius:999px;font-weight:bold">Text it to ' + esc(sellerName) + '</a></p><p style="font-size:12px;color:#7A8A86;margin:0">Opens Messages on your phone with the text filled in. Read it over and edit before you send. Or copy it into the seller’s contact in Brivity.</p>'
      : '<p style="font-size:12px;color:#7A8A86">No seller mobile was saved on this open house, so copy the text above into Messages or Brivity.</p>') +
    '<h2 style="font:400 19px Georgia,serif;margin:26px 0 4px">Every comment</h2><p style="font-size:12px;color:#7A8A86;margin:0 0 6px">Word for word, as visitors wrote them. For the team only.</p>' +
    '<table style="width:100%;border-collapse:collapse">' + fb.map(card).join('') + '</table>' +
    '<p style="font-size:12px;color:#7A8A86;margin-top:22px">Visitor counts are people who left feedback, not everyone who signed in on Brivity. <a href="' + esc(listUrl) + '" style="color:#2A6B66">Your open houses</a></p></div>';
  const text = 'Open house feedback: ' + o.title + '\n' + whenOf(o) + '\n\n' + n + ' left feedback' + (avg ? ', average ' + avg + ' out of 5' : '') + '\nPrice: ' + line(price, LABEL.price) + '\nInterest: ' + line(interest, LABEL.interest) +
    '\n\nWhat stood out:\n' + read.patterns.map(p => '- ' + p).join('\n') + '\n\nText for ' + sellerName + ':\n' + read.sellerText + (smsHref ? '\n\nText it: ' + smsHref : '') +
    '\n\nEvery comment:\n' + fb.map((f, i) => 'Visitor ' + (i + 1) + ': ' + visitorBits(f).join(', ') + answers(f).map(a => '\n  ' + a[0] + ': ' + a[1]).join('')).join('\n');
  return { html, text };
}

const running = new Set();
async function sendSummary(id, { force = false } = {}) {
  if (running.has(id)) return { skipped: 'already running' };
  running.add(id);
  try {
    const o = await getDoc('openHouses/' + id);
    if (!o) throw new Error('No such open house');
    if (o.summarySentAt && !force) return { skipped: 'already sent' };
    const [fb, priv] = await Promise.all([listDocs('openHouses/' + id + '/feedback'), getDoc('openHousePrivate/' + id)]);
    fb.sort((a, b) => String(a._created).localeCompare(String(b._created)));
    const host = String(o.host || o.owner || '').toLowerCase();
    const prof = host ? await getDoc('profiles/' + encodeURIComponent(host)).catch(() => null) : null;
    const hostName = (prof && prof.name) || o.hostName || host.split('@')[0];
    const to = [host].concat(o.owner && o.owner !== host ? [o.owner] : []).filter(emailOk);
    const cc = String(process.env.OPEN_HOUSE_CC || '').split(',').map(s => s.trim()).filter(e => emailOk(e) && !to.includes(e));
    if (!to.length) throw new Error('No hosting agent email');
    let subject, msg;
    if (!fb.length) {
      subject = 'Open house: no feedback left · ' + o.title;
      msg = { text: 'Nobody left feedback on the open house page for ' + o.title + ' (' + whenOf(o) + ').', html: '<p style="font:15px Arial,sans-serif">Nobody left feedback on the open house page for <b>' + esc(o.title) + '</b> (' + esc(whenOf(o)) + ').</p>' };
    } else {
      const owner = String(o.owner || '').toLowerCase();
      const oprof = owner && owner !== host ? await getDoc('profiles/' + encodeURIComponent(owner)).catch(() => null) : prof;
      const senderName = (oprof && oprof.name) || owner.split('@')[0] || hostName;
      const read = await claudeRead(o, fb);
      read.sellerText = sellerText(o, fb, read, ((priv && priv.sellerName) || '').split(' ')[0], hostName, senderName);
      subject = 'Open house feedback · ' + o.title + ' · ' + fb.length + ' visitor' + (fb.length === 1 ? '' : 's');
      msg = buildEmail(o, fb, read, priv, hostName);
    }
    await mail().sendMail({ from: FROM(), to: to.join(', '), cc: cc.join(', ') || undefined, replyTo: host || undefined, subject, text: msg.text, html: msg.html });
    await fs('/openHouses/' + id + '?updateMask.fieldPaths=summarySentAt', { method: 'PATCH', body: JSON.stringify({ fields: { summarySentAt: { stringValue: new Date().toISOString() } } }) });
    console.log('[open house] summary sent', id, fb.length, 'to', to.join(','));
    return { sent: true, to: to.join(', '), feedback: fb.length };
  } finally { running.delete(id); }
}

// Every 10 minutes: send summaries that are due (and not older than 3 days, so nothing old fires by surprise).
const tries = new Map();
async function sweep() {
  if (!process.env.FIREBASE_SERVICE_ACCOUNT) return;
  const q = { structuredQuery: { from: [{ collectionId: 'openHouses' }], where: { fieldFilter: { field: { fieldPath: 'summaryWhen' }, op: 'IN', value: { arrayValue: { values: [{ stringValue: '2h' }, { stringValue: '9am' }] } } } }, limit: 500 } };
  const rows = await fs(':runQuery', { method: 'POST', body: JSON.stringify(q) });
  const now = Date.now();
  for (const r of rows || []) {
    if (!r.document) continue;
    const o = fields(r.document.fields), id = r.document.name.split('/').pop();
    const at = Date.parse(o.summaryAt || '');
    if (o.summarySentAt || !at || at > now || now - at > 3 * 86400000) continue;
    if ((tries.get(id) || 0) >= 3) continue;
    try { await sendSummary(id); } catch (e) { tries.set(id, (tries.get(id) || 0) + 1); console.warn('[open house] summary failed', id, e.message); }
  }
}

module.exports = function (app, { requireSignInAlways }) {
  setTimeout(() => sweep().catch(e => console.warn('[open house] sweep', e.message)), 30 * 1000).unref();
  setInterval(() => sweep().catch(e => console.warn('[open house] sweep', e.message)), 2 * 60 * 1000).unref();  // every 2 min, so a summary set for 10 min after close goes out by about 12 min

  // Send (or resend) now, from the Open House page. Only the hosting agent, whoever set it up, or an admin.
  app.post('/api/openhouse/summary', requireSignInAlways, async (req, res) => {
    const id = String((req.body && req.body.id) || '');
    if (!/^[A-Za-z0-9]{16,40}$/.test(id)) return res.status(400).json({ error: 'Bad open house id' });
    try {
      const o = await getDoc('openHouses/' + id);
      if (!o) return res.status(404).json({ error: 'No such open house' });
      const me = req.agent.email;
      let admin = OWNERS.includes(me);
      if (!admin) { const m = await getDoc('members/' + encodeURIComponent(me)).catch(() => null); admin = !!(m && m.role === 'admin'); }
      if (!admin && o.owner !== me && o.host !== me) return res.status(403).json({ error: 'Only the hosting agent can send this summary.' });
      const r = await sendSummary(id, { force: true });
      if (r.skipped) return res.status(409).json({ error: 'It’s already being sent.' });
      res.json(r);
    } catch (e) {
      console.warn('[open house] send now', e.message);
      res.status(500).json({ error: /FIREBASE_SERVICE_ACCOUNT/.test(e.message) ? 'The server isn’t set up for summaries yet (service account).' : e.message });
    }
  });
};

module.exports.buildEmail = buildEmail;
module.exports.sendSummary = sendSummary;
