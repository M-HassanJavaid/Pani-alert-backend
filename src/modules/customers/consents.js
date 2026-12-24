import { now } from '../../lib/clock.js';
import { publish } from '../../lib/live.js';
import { Consent, CustomerProfile, Home } from '../../models/people.js';
import { CONSENT_SCOPES, CONSENT_TEXT } from '../../shared/index.js';
import { cancelOptionalEmails } from '../email/outbox.js';

/**
 * Turns email reminders and neighbour alerts on or off, everywhere at once, and logs it.
 * @param {{ userId: any, optIn: boolean, source: string, ip?: string }} change
 */
export async function updateConsent({ userId, optIn, source, ip }) {
  const profile = await CustomerProfile.findOneAndUpdate(
    { userId },
    { remindersEnabled: optIn },
  ).lean();
  if (!profile) return;
  await Home.updateMany({ customerId: profile._id }, { emailConsent: optIn });
  await Consent.insertMany(
    CONSENT_SCOPES.map((scope) => ({
      userId,
      scope,
      action: optIn ? 'opt_in' : 'opt_out',
      source,
      text: source.startsWith('email_') ? 'Link in an email' : CONSENT_TEXT,
      at: now(),
      ip,
    })),
  );
  if (!optIn) {
    await cancelOptionalEmails(userId);
  }
  await publish(`user:${userId}`, 'consent');
}
