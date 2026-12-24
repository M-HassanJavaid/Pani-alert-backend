import { hashToken } from '../../lib/crypto.js';
import { AppError } from '../../lib/errors.js';
import { IdempotencyKey } from '../../models/system.js';

/**
 * Runs `work` once per `Idempotency-Key`. A repeat with the same body gets the first answer back.
 * Without the header it simply runs.
 */
export async function once(req, work) {
  const key = req.get('idempotency-key');
  if (!key) return work();
  if (key.length > 128) throw new AppError('VALIDATION', 'That Idempotency-Key is too long.');
  const _id = hashToken(`${req.user._id}:${req.method}:${req.originalUrl}:${key}`);
  const requestHash = hashToken(JSON.stringify(req.body ?? {}));
  try {
    await IdempotencyKey.create({ _id, requestHash });
  } catch (err) {
    if (err.code !== 11000) throw err;
    const earlier = await IdempotencyKey.findById(_id).lean();
    if (earlier?.requestHash !== requestHash)
      throw new AppError(
        'IDEMPOTENCY_MISMATCH',
        'That Idempotency-Key was used for a different request.',
      );
    if (earlier.response === undefined)
      throw new AppError(
        'IN_PROGRESS',
        'That request is still being processed. Please wait a moment.',
      );
    return earlier.response;
  }
  try {
    const response = JSON.parse(JSON.stringify(await work()));
    await IdempotencyKey.updateOne({ _id }, { response });
    return response;
  } catch (err) {
    // Failed requests may be tried again with the same key.
    await IdempotencyKey.deleteOne({ _id });
    throw err;
  }
}
