import { AppError } from '../../lib/errors.js';
import { EmailTemplate } from '../../models/system.js';

/**
 * Version 1 of every message (spec 9.2, reworded for email). Admin edits are stored as newer
 * versions. Buttons are fixed in code, so an edit can never break a link.
 * A button has a `path` on the site, or an `action` that the recipient's private link performs.
 */
export const TEMPLATES = {
  otp: {
    subject: 'Your Paani Alert sign-in code',
    text: 'Paani Alert code: {code}. Valid for 5 minutes. Do not share it.',
  },
  order_received: {
    subject: 'We got your order',
    text: 'We got your order for {gal} gal, {window}. We will email you when the tanker owner accepts.',
    buttons: [{ label: 'View your request', path: '/c/request?order={orderId}' }],
  },
  order_accepted: {
    subject: 'Your tanker is booked',
    text: '{owner} accepted your order for {gal} gal ({window}).\nDelivery code: {code}. Give it to the driver when filling is finished.',
    buttons: [{ label: 'Track your tanker', path: '/c/track?order={orderId}' }],
  },
  price_dropped: {
    subject: 'Your price dropped to {amount}',
    text: 'A neighbour joined your trip on {window}. You now pay {amount} instead of {before}.',
    buttons: [{ label: 'View your request', path: '/c/request?order={orderId}' }],
  },
  order_declined: {
    subject: 'Your order could not be taken',
    text: 'The tanker owner could not take this trip. Nothing was charged.',
    buttons: [{ label: 'Order again', path: '/c/order' }],
  },
  delivered: {
    subject: 'Please confirm your delivery',
    text: '{gal} gal delivered to {home} by {owner}. Please confirm the gallons you received.',
    buttons: [{ label: 'Confirm delivery', path: '/c/confirm?order={orderId}' }],
  },
  neighbour_alert_pool: {
    subject: 'Your neighbour ordered a tanker',
    text: 'Your neighbour on {lane} ordered a tanker for {window}. {filled} of {cap} gal filled.\nJoin with 1,000 gal and share the delivery cost.',
    buttons: [{ label: 'Join this trip', action: 'join' }],
  },
  neighbour_alert_solo: {
    subject: 'A tanker is coming to your lane',
    text: 'A tanker is booked on {lane} for {window}. You can order for the same time.',
    buttons: [{ label: 'Order water', path: '/c/order' }],
  },
  join_booked: {
    subject: 'You joined the trip',
    text: 'You joined the trip: {gal} gal, {window}. You pay {amount} cash or less.\nDelivery code: {code}. Give it to the driver when filling is finished.',
    buttons: [{ label: 'View your request', path: '/c/request?order={orderId}' }],
  },
  refill_reminder: {
    subject: 'Your tank may run low by {day}',
    text: 'Salaam {name}, your tank may run low by {day} (last delivery {days} days ago).\n{owner} can bring {gal} gal on {window}.',
    buttons: [
      { label: 'Order now', action: 'order' },
      { label: 'Choose another time', path: '/c/order' },
    ],
  },
  reminder_booked: {
    subject: 'Your water is booked',
    text: 'Booked {gal} gal, {window}. Neighbours sharing the trip: {n}. You pay {amount} cash or less.\nDelivery code: {code}. Give it to the driver when filling is finished.',
    buttons: [{ label: 'View your request', path: '/c/request?order={orderId}' }],
  },
  slot_offer: {
    subject: '{owner} has a free tanker',
    text: '{owner} has a tanker free on {window}. Book {gal} gal with one tap.',
    buttons: [{ label: 'Book this slot', action: 'order' }],
  },
  stop_skipped: {
    subject: 'Your delivery did not happen',
    text: 'The driver could not deliver your order ({reason}). Nothing was charged.',
    buttons: [{ label: 'Order again', path: '/c/order' }],
  },
  trip_aborted: {
    subject: 'Your delivery was stopped',
    text: 'Your delivery was stopped ({reason}). Nothing was charged.',
    buttons: [{ label: 'Order again', path: '/c/order' }],
  },
  owner_new_request: {
    subject: 'New request: {gal} gal in {area}',
    text: 'New request. {area}, {gal} gal, {window}. Homes: {homes}.',
    buttons: [{ label: 'Review the request', path: '/o/requests' }],
  },
  owner_forecast: {
    subject: 'Homes likely to order tomorrow',
    text: 'Likely orders in the next 24 hours: {homes}.',
    buttons: [{ label: 'See the forecast', path: '/o/alerts' }],
  },
  owner_short_delivery: {
    subject: 'Short delivery reported',
    text: '{home} reported less water than ordered. Our team will follow up.',
    buttons: [{ label: 'Open the dashboard', path: '/o/dash' }],
  },
  owner_invite: {
    subject: 'Take tanker orders online',
    text: '{business}, you are invited to take tanker orders on Paani Alert. Sign in with this email address.',
    buttons: [{ label: 'Sign in', path: '/c/login' }],
  },
};

const NAMES = /\{(\w+)\}/g;
export const placeholders = ({ subject, text }) => [
  ...new Set(`${subject} ${text}`.match(NAMES) ?? []),
];

export async function currentTemplate(key) {
  const original = TEMPLATES[key];
  if (!original) throw new Error(`Unknown email template ${key}`);
  const edited = await EmailTemplate.findOne({ key }).sort({ version: -1 }).lean();
  const { subject, text, version } = edited ?? { ...original, version: 1 };
  return { key, version, subject, text };
}

/** Fills in a template. Values lose line breaks, so nobody's name can add lines of its own. */
export async function renderTemplate(key, vars, refs = {}) {
  const { subject, text, version } = await currentTemplate(key);
  const fill = (source) =>
    source.replace(NAMES, (_, name) => {
      if (vars[name] === undefined) throw new Error(`Email template ${key} needs "${name}"`);
      return String(vars[name]).replace(/\s+/g, ' ');
    });
  const buttons = (TEMPLATES[key].buttons ?? []).map(({ label, path, action }) => ({
    label,
    ...(action ? { action } : { path: path.replace('{orderId}', refs.orderId ?? '') }),
  }));
  return { subject: fill(subject), body: fill(text), buttons, version };
}

export const listTemplates = () => Promise.all(Object.keys(TEMPLATES).map(currentTemplate));

export async function editTemplate(key, { subject, text }, editedBy) {
  if (!Object.hasOwn(TEMPLATES, key))
    throw new AppError('NOT_FOUND', 'That template was not found.');
  const allowed = placeholders(TEMPLATES[key]);
  const used = placeholders({ subject, text });
  if (used.some((p) => !allowed.includes(p)) || allowed.some((p) => !used.includes(p))) {
    const message = `Use exactly these placeholders: ${allowed.join(' ') || 'none'}.`;
    throw new AppError('VALIDATION', message, { fields: { text: message } });
  }
  const { version } = await currentTemplate(key);
  await EmailTemplate.create({ key, version: version + 1, subject, text, editedBy });
  return currentTemplate(key);
}
