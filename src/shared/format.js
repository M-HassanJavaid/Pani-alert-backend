import { TZ_OFFSET_MS } from './constants.js';

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const LONG_DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS = 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ');

const thousands = (n) =>
  Math.round(n)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, ',');

/** `Rs 3,200` */
export const formatMoney = (rupees) => `Rs ${thousands(rupees)}`;

/** `1,000 gal` */
export const formatGallons = (gallons) => `${thousands(gallons)} gal`;

/** `1,000` with no unit, for templates that add their own. */
export const formatNumber = thousands;

const local = (value) => new Date(new Date(value).getTime() + TZ_OFFSET_MS);

/** `Thu 26 Dec` */
export function formatDate(value) {
  const d = local(value);
  return `${DAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
}

/** `Thursday` */
export const formatWeekday = (value) => LONG_DAYS[local(value).getUTCDay()];
/** `Thu` */
export const formatShortDay = (value) => DAYS[local(value).getUTCDay()];

function clock(d) {
  const h = d.getUTCHours();
  const m = d.getUTCMinutes();
  return {
    text: `${h % 12 || 12}${m ? `:${String(m).padStart(2, '0')}` : ''}`,
    half: h < 12 ? 'am' : 'pm',
  };
}

/** `6:30 pm` */
export function formatTime(value) {
  const { text, half } = clock(local(value));
  return `${text} ${half}`;
}

/** `6–8 pm`, or `10 am–12 pm` across noon. */
export function formatHours(start, end) {
  const a = clock(local(start));
  const b = clock(local(end));
  return a.half === b.half
    ? `${a.text}–${b.text} ${b.half}`
    : `${a.text} ${a.half}–${b.text} ${b.half}`;
}

/** `Thu 26 Dec, 6–8 pm` */
export const formatWindow = (start, end) => `${formatDate(start)}, ${formatHours(start, end)}`;

/** `House 12, Lane 4` or `Flat 3B, Lane 4`. */
export function formatHome({ type, houseNo, lane }) {
  const prefix = type === 'apartment' ? 'Flat' : 'House';
  const named = /^(house|flat|apartment|plot|apt)\b/i.test(houseNo);
  return `${named ? houseNo : `${prefix} ${houseNo}`}, ${lane}`;
}

/**
 * Normalises a Pakistani mobile number to E.164.
 * @returns {string|null} `+923XXXXXXXXX`, or null when it is not a valid mobile number
 */
export function normalisePhone(input) {
  const digits = String(input ?? '').replace(/[\s()-]/g, '');
  const match = /^(?:\+92|0092|92|0)?(3\d{9})$/.exec(digits);
  return match ? `+92${match[1]}` : null;
}

/** `0300-1234567` */
export const formatPhone = (e164) => e164.replace(/^\+92(\d{3})(\d{7})$/, '0$1-$2');

/** `0300-****567` */
export const maskPhone = (e164) => e164.replace(/^\+92(\d{3})\d{4}(\d{3})$/, '0$1-****$2');
