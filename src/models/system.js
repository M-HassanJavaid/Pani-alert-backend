import mongoose from 'mongoose';
import { PROMPT_KINDS, EMAIL_PURPOSES, EMAIL_STATUSES } from '../shared/index.js';
import { define, integer, need, oneOf, ref } from './define.js';

const { Mixed } = mongoose.Schema.Types;

/** Every email, and also the outbox the worker sends from. */
export const EmailMessage = define(
  'EmailMessage',
  'email_messages',
  {
    to: need(String),
    userId: ref('User'),
    purpose: oneOf(EMAIL_PURPOSES),
    templateKey: String,
    templateVersion: Number,
    subject: need(String),
    body: { type: String, default: '' },
    /** `path` opens the site; `action` is done by the recipient's private link. */
    buttons: [{ _id: false, label: String, path: String, action: String }],
    status: oneOf(EMAIL_STATUSES),
    providerId: String,
    error: String,
    dedupeKey: String,
    expectsReplyUntil: Date,
    promptKind: { type: String, enum: PROMPT_KINDS },
    /** Slot and gallons the prompt offered. */
    promptData: Mixed,
    promptUsedAt: Date,
    refs: { orderId: ref('Order'), poolId: ref('Pool'), homeId: ref('Home') },
    sendAfter: Date,
    sentAt: Date,
    attempts: { ...integer, default: 0 },
    leaseUntil: Date,
    /** Set when support sends it again, so mail apps do not hide it as a copy. */
    resentAt: Date,
    redactedAt: Date,
  },
  [
    [{ to: 1, createdAt: -1 }],
    [{ userId: 1, sentAt: -1 }],
    [{ dedupeKey: 1 }, { unique: true, sparse: true }],
    [{ status: 1, createdAt: 1 }],
    [{ status: 1, sendAfter: 1 }],
    [{ 'refs.poolId': 1, purpose: 1 }],
  ],
);

export const EmailTemplate = define(
  'EmailTemplate',
  'email_templates',
  {
    key: need(String),
    version: need(integer),
    subject: need(String),
    text: need(String),
    editedBy: ref('User'),
  },
  [[{ key: 1, version: -1 }, { unique: true }]],
);

export const Notification = define(
  'Notification',
  'notifications',
  {
    userId: need(ref('User')),
    type: need(String),
    title: need(String),
    body: { type: String, default: '' },
    link: String,
    readAt: Date,
  },
  [[{ userId: 1, readAt: 1, createdAt: -1 }]],
);

export const AuditLog = define(
  'AuditLog',
  'audit_logs',
  {
    actorId: ref('User'),
    actorRole: String,
    action: need(String),
    entity: need(String),
    entityId: String,
    before: Mixed,
    after: Mixed,
    ip: String,
    at: need(Date),
  },
  [[{ at: 1 }], [{ entity: 1, entityId: 1, at: -1 }]],
);

export const ConfigEntry = define('ConfigEntry', 'config', { _id: String, value: Mixed });
export const Counter = define('Counter', 'counters', { _id: String, value: Number });

export const RateCounter = define(
  'RateCounter',
  'rate_counters',
  { _id: String, count: Number, expiresAt: Date },
  [[{ expiresAt: 1 }, { expireAfterSeconds: 60 }]],
  { timestamps: false },
);

export const LiveEvent = define(
  'LiveEvent',
  'live_events',
  { channel: need(String), type: need(String) },
  [[{ createdAt: 1 }, { expireAfterSeconds: 300 }]],
);

/** One document per scheduled run; the unique id stops two workers running the same slot. */
export const JobRun = define(
  'JobRun',
  'job_runs',
  { _id: String, job: String, status: String, tries: Number, leaseUntil: Date, error: String },
  [[{ createdAt: 1 }, { expireAfterSeconds: 14 * 24 * 3600 }]],
);

export const IdempotencyKey = define(
  'IdempotencyKey',
  'idempotency_keys',
  { _id: String, requestHash: String, response: Mixed },
  [[{ createdAt: 1 }, { expireAfterSeconds: 24 * 3600 }]],
);
