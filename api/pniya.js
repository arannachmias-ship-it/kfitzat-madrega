/**
 * POST /api/pniya
 * טופס "איך מתחילים" בעמוד הארגונים. שולח את הפנייה לתיבה של העסק.
 *
 * למה טופס ולא קישור mailto: קישור mailto נפתח רק אם למחשב יש תוכנת מייל
 * מוגדרת כברירת מחדל. למי שקורא מייל בדפדפן בלבד הדפדפן פשוט לא עושה כלום —
 * בלי שגיאה ובלי הודעה — והפנייה אובדת בשקט. טופס עובד אצל כולם.
 *
 * הפנייה נשלחת מהדומיין המאומת, עם reply_to של הפונה, כדי שתשובה במייל
 * תחזור ישירות אליו.
 *
 * הגנות (ראו lib/api-guard.js): רק מהאתר עצמו, הגבלת קצב לכל כתובת IP,
 * וניקוי תווי בקרה כדי ששורה חדשה בשם לא תגיע לכותרת המייל.
 */
import {
  apiHeaders, isSameSite, clientIp, rateLimited, readJson, clean, EMAIL_RE, logEvent,
} from '../lib/api-guard.js';

const RESEND_API = 'https://api.resend.com';
const TO = 'nexadapt+contact@gmail.com';

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

const SOURCE_KEYS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'ref', 'landing'];

/** מאיפה הפונה הגיע: רק שדות מוכרים, רק טקסט קצר, ושורה אחת קריאה למייל. */
function sourceLine(source, page) {
  const src = source && typeof source === 'object' && !Array.isArray(source) ? source : {};
  const s = {};
  for (const k of SOURCE_KEYS) {
    if (typeof src[k] === 'string') { const v = clean(src[k], 80); if (v) s[k] = v; }
  }
  const parts = [];
  const tags = [s.utm_source, s.utm_medium, s.utm_campaign, s.utm_content].filter(Boolean).join(' / ');
  if (tags) parts.push(`קישור מסומן: ${tags}`);
  if (s.ref) parts.push(`הגיע מהאתר: ${s.ref}`);
  if (!tags && !s.ref) parts.push('כניסה ישירה או מקור לא ידוע');
  if (s.landing) parts.push(`עמוד ראשון: ${s.landing}`);
  const p = typeof page === 'string' ? clean(page, 80) : '';
  if (p) parts.push(`הטופס מולא בעמוד: ${p}`);
  return parts.join(' · ');
}

export default async function handler(req, res) {
  apiHeaders(res);
  const apiKey = process.env.RESEND_API_KEY;
  const from = process.env.MAIL_FROM;

  if (req.method === 'GET') {
    return res.status(200).json({ ok: true, sending: Boolean(apiKey && from) });
  }
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'GET, POST');
    return res.status(405).json({ error: 'method_not_allowed' });
  }

  if (!isSameSite(req)) {
    logEvent('pniya', 'foreign_origin');
    return res.status(403).json({ error: 'forbidden', message: 'הטופס עובד רק מתוך האתר' });
  }

  if (rateLimited(`pniya:ip:${clientIp(req)}`, 5, 10 * 60_000)) {
    logEvent('pniya', 'rate_limited_ip');
    return res.status(429).json({ error: 'too_many', message: 'יותר מדי ניסיונות. נסו שוב בעוד כמה דקות' });
  }

  let body;
  try {
    body = await readJson(req);
  } catch (err) {
    return res.status(err.status || 400).json({ error: 'bad_request', message: 'הבקשה לא תקינה' });
  }

  // מלכודת בוטים: שדה מוסתר שאדם לא רואה ולכן לא ממלא
  if (body.website) return res.status(200).json({ ok: true });

  const name = clean(body.name, 120);
  const email = clean(body.email, 254).toLowerCase();
  // בהודעה עצמה שורות חדשות לגיטימיות — מסירים רק תווי בקרה אחרים
  const message = String(body.message ?? '').replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, ' ').trim().slice(0, 4000);

  if (!name) {
    return res.status(400).json({ error: 'name_required', message: 'צריך שם כדי שנדע למי לחזור' });
  }
  if (!EMAIL_RE.test(email)) {
    return res.status(400).json({ error: 'invalid_email', message: 'כתובת המייל לא נראית תקינה' });
  }
  if (message.length < 10) {
    return res.status(400).json({ error: 'message_required', message: 'כתבו שורה או שתיים על מה שאתם צריכים' });
  }
  if (!apiKey || !from) {
    return res.status(503).json({ error: 'not_configured', message: 'הטופס לא פעיל כרגע. אפשר לכתוב לנו ישירות למייל' });
  }

  const html = `<!doctype html>
<html lang="he" dir="rtl"><head><meta charset="utf-8"></head>
<body style="font-family:Arial,sans-serif;color:#12313A;line-height:1.7">
  <p><strong>פנייה חדשה מעמוד הארגונים</strong></p>
  <p>שם: ${esc(name)}<br>מייל: <a href="mailto:${esc(email)}" dir="ltr">${esc(email)}</a></p>
  <hr>
  <p style="white-space:pre-wrap">${esc(message)}</p>
  <hr>
  <p style="font-size:13px;color:#5B6B70">מאיפה הגיע: <span dir="auto">${esc(sourceLine(body.source, body.page))}</span></p>
</body></html>`;

  try {
    const sent = await fetch(`${RESEND_API}/emails`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from,
        to: TO,
        reply_to: email,
        subject: `פנייה מהאתר — ${name}`,
        html,
      }),
    });

    if (!sent.ok) {
      logEvent('pniya', 'resend_send_failed', { status: sent.status });
      return res.status(502).json({ error: 'send_failed', message: 'לא הצלחנו לשלוח. אפשר לכתוב לנו ישירות למייל' });
    }
  } catch (err) {
    logEvent('pniya', 'resend_error', { message: String(err?.message || err) });
    return res.status(502).json({ error: 'send_failed', message: 'לא הצלחנו לשלוח. אפשר לכתוב לנו ישירות למייל' });
  }

  return res.status(200).json({ ok: true });
}
