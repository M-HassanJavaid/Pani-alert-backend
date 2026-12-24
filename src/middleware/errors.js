import { AppError } from '../lib/errors.js';

export function notFoundHandler(_req, _res, next) {
  next(new AppError('NOT_FOUND', 'That address does not exist.'));
}

/** @type {import('express').ErrorRequestHandler} */
export function errorHandler(err, req, res, next) {
  if (res.headersSent) return next(err);
  let known = err instanceof AppError ? err : null;
  if (!known && err.type === 'entity.parse.failed')
    known = new AppError('VALIDATION', 'The request was not valid JSON.');
  if (!known && err.type === 'entity.too.large')
    known = new AppError('VALIDATION', 'The request was too large.');
  if (known) {
    return res
      .status(known.status)
      .json({ error: { code: known.code, message: known.message, details: known.details } });
  }
  req.log?.error({ err }, 'unexpected error');
  return res.status(500).json({
    error: {
      code: 'INTERNAL',
      message: 'Something went wrong on our side. Please try again.',
      details: { reference: req.id },
    },
  });
}
