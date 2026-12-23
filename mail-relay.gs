// GMRG mail relay: paste into a new Apps Script project (script.google.com) while signed in
// as the mailbox that should send the codes and summaries. Deploy → New deployment → Web app,
// Execute as: Me, Who has access: Anyone. Put the /exec URL in Railway as MAIL_RELAY_URL.
// Project Settings → Script Properties: add RELAY_SECRET (same value as Railway's MAIL_RELAY_SECRET).
function doPost(e) {
  var out = function (o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); };
  try {
    var b = JSON.parse(e.postData.contents);
    var secret = PropertiesService.getScriptProperties().getProperty('RELAY_SECRET');
    if (!secret || b.secret !== secret) return out({ ok: false, error: 'secret' });
    if (!b.to || !b.subject) return out({ ok: false, error: 'missing' });
    var opts = { name: b.name || 'Gina Mullen Realty Group' };
    if (b.html) opts.htmlBody = b.html;
    if (b.cc) opts.cc = b.cc;
    if (b.replyTo) opts.replyTo = b.replyTo;
    GmailApp.sendEmail(b.to, b.subject, b.text || '', opts);
    return out({ ok: true });
  } catch (err) {
    return out({ ok: false, error: String(err) });
  }
}

// Run this once from the editor to grant Gmail permission (it sends a test to you).
function authorize() {
  GmailApp.sendEmail(Session.getActiveUser().getEmail(), 'GMRG mail relay is set up', 'Railway can now send codes and summaries through this mailbox.');
}
