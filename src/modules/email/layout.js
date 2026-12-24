import { env } from '../../config/env.js';
import { linkToken } from '../../lib/crypto.js';

const escape = (s) =>
  s.replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );

/**
 * Links that act for the recipient open a page that asks first: mail scanners follow links, and
 * must not place an order. The token sits after `#`, so it never reaches a server log.
 */
const actionUrl = (id, scope, action) => `${env.APP_URL}/email/${action}#${linkToken(scope, id)}`;

const BUTTON =
  'display:inline-block;margin:0 8px 8px 0;padding:12px 20px;border-radius:10px;background:#0f6cbd;color:#ffffff;font-weight:600;text-decoration:none';

/** Turns a stored message into what the mail server gets: subject, text, HTML and headers. */
export function composeEmail(msg, { optional }) {
  const id = String(msg._id);
  const links = msg.buttons.map(({ label, path, action }) => ({
    label,
    url: action ? actionUrl(id, 'act', action) : `${env.APP_URL}${path}`,
  }));
  const stop = optional && actionUrl(id, 'stop', 'stop');
  const text = [
    msg.body,
    ...links.map((l) => `${l.label}: ${l.url}`),
    `Paani Alert. Help: ${env.SUPPORT_PHONE}`,
    ...(stop ? [`Stop these emails: ${stop}`] : []),
  ].join('\n\n');
  const paragraphs = msg.body
    .split('\n')
    .map((p) => `<p style="margin:0 0 16px">${escape(p)}</p>`)
    .join('');
  const buttons = links
    .map((l) => `<a href="${escape(l.url)}" style="${BUTTON}">${escape(l.label)}</a>`)
    .join('');
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${escape(msg.subject)}</title></head><body style="margin:0;padding:24px;background:#faf8f4;font-family:Arial,sans-serif;font-size:16px;line-height:24px;color:#0a1f3d"><div style="max-width:520px;margin:0 auto;padding:24px;background:#ffffff;border:1px solid #e3e8ef;border-radius:12px"><p style="margin:0 0 16px;font-size:20px;font-weight:700">Paani Alert</p>${paragraphs}<div>${buttons}</div><p style="margin:16px 0 0;font-size:13px;line-height:20px;color:#64748b">Help: ${escape(env.SUPPORT_PHONE)}${stop ? ` &middot; <a href="${escape(stop)}" style="color:#64748b">Stop these emails</a>` : ''}</p></div></body></html>`;
  const api = env.API_URL ?? env.APP_URL;
  return {
    subject: msg.subject,
    text,
    html,
    // Lets the mail app show its own unsubscribe button (RFC 8058).
    headers: stop
      ? {
          'List-Unsubscribe': `<${api}/api/v1/email/unsubscribe/${linkToken('stop', id)}>`,
          'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
        }
      : {},
  };
}
