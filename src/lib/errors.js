const STATUS = {
  VALIDATION: 422,
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  RATE_LIMITED: 429,
  AUTH_OTP_INVALID: 400,
  AUTH_OTP_LOCKED: 429,
  AUTH_BLOCKED: 403,
  HOME_OUTSIDE_AREA: 422,
  HOME_AREA_MISMATCH: 422,
  TRIP_CODE_MISMATCH: 400,
  TRIP_STOP_LOCKED: 423,
  EMAIL_NO_CONSENT: 422,
  LINK_INVALID: 404,
  OFFER_EXPIRED: 410,
};

/** An expected failure with a stable code and a message that is safe to show people. */
export class AppError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {object} [details]
   */
  constructor(code, message, details = {}) {
    super(message);
    this.code = code;
    this.status = STATUS[code] ?? 409;
    this.details = details;
  }
}

export const notFound = (what = 'That page or record') =>
  new AppError('NOT_FOUND', `${what} was not found.`);
export const forbidden = () => new AppError('FORBIDDEN', 'You do not have access to this.');
