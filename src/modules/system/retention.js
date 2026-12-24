import { AuditLog, EmailMessage } from '../../models/system.js';
import { startOfLocalDay } from '../../shared/index.js';

/**
 * Job: applies the retention rules (spec 10.4). Codes, sessions and forecasts expire through TTL
 * indexes. Orders, trips and payments are kept for 7 years, so nothing here touches them.
 */
export async function applyRetention(time) {
  const yearAgo = startOfLocalDay(time);
  yearAgo.setUTCFullYear(yearAgo.getUTCFullYear() - 1);
  const emails = await EmailMessage.updateMany(
    { createdAt: { $lt: yearAgo }, redactedAt: null },
    { body: '', redactedAt: time },
  );
  const audits = await AuditLog.deleteMany({ at: { $lt: yearAgo } });
  return { emailsRedacted: emails.modifiedCount, auditsDeleted: audits.deletedCount };
}
