// Sends team email.
// Railway's Hobby plan blocks outbound SMTP (ports 25/465/587), so a Gmail SMTP connection just hangs.
// When MAIL_RELAY_URL is set, mail goes over HTTPS to a Google Apps Script web app
// (deployed from the sending Workspace mailbox) that sends it with GmailApp. No extra cost.
//   MAIL_RELAY_URL     the Apps Script web app URL (ends in /exec)
//   MAIL_RELAY_SECRET  the same long random string saved in the Apps Script's Script Properties as RELAY_SECRET
// Without MAIL_RELAY_URL it falls back to Gmail SMTP (SMTP_USER / SMTP_PASS), with short timeouts so it never hangs.
const nodemailer = require('nodemailer');

const list = v => (Array.isArray(v) ? v.join(', ') : String(v || '')).trim();
const nameOf = from => { const m = /^\s*"?([^"<]*?)"?\s*</.exec(String(from || '')); return m ? m[1].trim() : ''; };

const relay = {
  async sendMail(o) {
    const body = {
      secret: process.env.MAIL_RELAY_SECRET || '',
      to: list(o.to), cc: list(o.cc), replyTo: list(o.replyTo),
      name: nameOf(o.from) || process.env.SMTP_FROM_NAME || 'Gina Mullen Realty Group',
      subject: String(o.subject || ''), text: String(o.text || ''), html: String(o.html || '')
    };
    let r;
    try {
      r = await fetch(process.env.MAIL_RELAY_URL, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), redirect: 'follow', signal: AbortSignal.timeout(25000) });
    } catch (e) { throw new Error('mail relay unreachable: ' + e.message); }
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.ok) throw new Error('mail relay failed: HTTP ' + r.status + ' ' + (j.error || ''));
    return j;
  }
};

let smtp = null;
module.exports = function mail() {
  if (process.env.MAIL_RELAY_URL) return relay;
  if (!process.env.SMTP_USER || !process.env.SMTP_PASS) throw new Error('No mail set up: add MAIL_RELAY_URL / MAIL_RELAY_SECRET');
  if (!smtp) smtp = nodemailer.createTransport({ host: 'smtp.gmail.com', port: 465, secure: true, connectionTimeout: 10000, greetingTimeout: 10000, socketTimeout: 15000, auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS } });
  return smtp;
};
