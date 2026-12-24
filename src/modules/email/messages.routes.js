import { z } from 'zod';
import { now } from '../../lib/clock.js';
import { hitLimit } from '../../lib/rateLimit.js';
import { createRoutes } from '../../lib/route.js';
import { EmailMessage } from '../../models/system.js';
import {
  HOUR_MS,
  idParams,
  linkConsentSchema,
  linkTokenSchema,
  messageActionSchema,
  orderLinkSchema,
} from '../../shared/index.js';
import { acceptFromLink, acceptFromSite, consentFromLink, previewLink } from './actions.js';

const THREAD_LENGTH = 100;

/** Emails sent to this person, newest first. Sign-in codes are left out. */
export async function messagesFor(user) {
  const messages = await EmailMessage.find({
    userId: user._id,
    status: 'sent',
    purpose: { $ne: 'otp' },
    redactedAt: null,
  })
    .sort({ sentAt: -1, _id: -1 })
    .limit(THREAD_LENGTH)
    .lean();
  const time = now();
  return messages.map((m) => ({
    id: m._id,
    subject: m.subject,
    body: m.body,
    at: m.sentAt,
    orderId: m.refs?.orderId ?? null,
    // Buttons that act disappear once used or expired.
    buttons: m.buttons.filter((b) => !b.action || (!m.promptUsedAt && m.expectsReplyUntil > time)),
  }));
}

export const messageRoutes = createRoutes('/messages', { tag: 'Messages', roles: ['customer'] });
messageRoutes.get('', { summary: 'Emails sent to me' }, ({ user }) => messagesFor(user));
messageRoutes.post(
  '/:id/act',
  { params: idParams, body: messageActionSchema, summary: 'Use a button from a message' },
  ({ user, params, body }) => acceptFromSite(user, params.id, body.action),
);

/** Links in emails work without signing in; the signed token stands in for it. */
export const emailLinkRoutes = createRoutes('/email', { tag: 'Email links', roles: 'public' });
const limited = async (req) => hitLimit(`email-link:${req.ip}`, 60, HOUR_MS);

emailLinkRoutes.post(
  '/preview',
  { body: linkTokenSchema, summary: 'What an email button would do' },
  async ({ body, req }) => {
    await limited(req);
    return previewLink(body.token);
  },
);
emailLinkRoutes.post(
  '/order',
  { body: orderLinkSchema, summary: 'Book the offer in an email' },
  async ({ body, req }) => {
    await limited(req);
    return acceptFromLink(body);
  },
);
emailLinkRoutes.post(
  '/consent',
  { body: linkConsentSchema, summary: 'Turn reminder emails off, or on again' },
  async ({ body, req }) => {
    await limited(req);
    return consentFromLink(body.token, body.emailReminders);
  },
);
emailLinkRoutes.post(
  '/unsubscribe/:token',
  {
    params: z.object({ token: z.string().max(200) }),
    summary: 'One-click unsubscribe used by mail apps (RFC 8058)',
  },
  ({ params }) => consentFromLink(params.token, false),
);
