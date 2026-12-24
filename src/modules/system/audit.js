import { now } from '../../lib/clock.js';
import { AuditLog, Notification } from '../../models/system.js';

/** Records an admin or owner action (spec 15.1). */
export const audit = (req, action, entity, entityId, before, after) =>
  AuditLog.create({
    actorId: req.user._id,
    actorRole: req.user.role,
    action,
    entity,
    entityId: String(entityId),
    before,
    after,
    ip: req.ip,
    at: now(),
  });

/** Adds a line to a user's in-app feed. */
export const notify = (userId, type, title, body = '', link = undefined) =>
  Notification.create({ userId, type, title, body, link });
