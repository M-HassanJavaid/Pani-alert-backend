import {
  CONSENT_SCOPES,
  CONSENT_SOURCES,
  HOME_TYPES,
  LANGUAGES,
  ROLES,
  TANK_GALLONS,
  USER_STATUSES,
} from '../shared/index.js';
import { define, integer, need, oneOf, pointField, ref } from './define.js';

export const User = define(
  'User',
  'users',
  {
    /** Sign-in identity, always lower case. */
    email: need(String),
    /** Contact number for deliveries. Not verified, and households may share one. */
    phone: String,
    role: oneOf(ROLES),
    name: String,
    status: oneOf(USER_STATUSES, 'active'),
    language: oneOf(LANGUAGES, 'en'),
    lastLoginAt: Date,
    emailVerifiedAt: Date,
  },
  [[{ email: 1 }, { unique: true }], [{ phone: 1 }], [{ role: 1, status: 1 }]],
);

export const OtpCode = define(
  'OtpCode',
  'otp_codes',
  {
    email: need(String),
    codeHash: need(String),
    purpose: oneOf(['login', 'email_change']),
    attempts: { ...integer, default: 0 },
    expiresAt: need(Date),
    consumedAt: Date,
    lockedUntil: Date,
  },
  [[{ expiresAt: 1 }, { expireAfterSeconds: 3600 }], [{ email: 1, createdAt: -1 }]],
);

export const Session = define(
  'Session',
  'sessions',
  {
    userId: need(ref('User')),
    /** Shared by every token rotated from one sign-in, so reuse revokes them all. */
    familyId: need(String),
    tokenHash: need(String),
    userAgent: String,
    ip: String,
    expiresAt: need(Date),
    rotatedAt: Date,
    revokedAt: Date,
  },
  [
    [{ userId: 1 }],
    [{ tokenHash: 1 }, { unique: true }],
    [{ familyId: 1 }],
    [{ expiresAt: 1 }, { expireAfterSeconds: 0 }],
  ],
);

export const Consent = define(
  'Consent',
  'consents',
  {
    userId: need(ref('User')),
    channel: oneOf(['email'], 'email'),
    scope: oneOf(CONSENT_SCOPES),
    action: oneOf(['opt_in', 'opt_out']),
    source: oneOf(CONSENT_SOURCES),
    text: need(String),
    at: need(Date),
    ip: String,
  },
  [[{ userId: 1, at: -1 }]],
);

export const CustomerProfile = define(
  'CustomerProfile',
  'customer_profiles',
  {
    userId: need(ref('User')),
    defaultHomeId: ref('Home'),
    preferredOwnerId: ref('Owner'),
    remindersEnabled: { type: Boolean, required: true, default: false },
    inviteToken: String,
  },
  [[{ userId: 1 }, { unique: true }]],
);

export const Area = define(
  'Area',
  'areas',
  {
    name: need(String),
    city: need(String),
    polygon: {
      type: { type: String, enum: ['Polygon'], required: true },
      coordinates: { type: [[[Number]]], required: true },
    },
    active: { type: Boolean, required: true, default: true },
  },
  [[{ polygon: '2dsphere' }], [{ city: 1, name: 1 }, { unique: true }]],
);

export const Home = define(
  'Home',
  'homes',
  {
    customerId: need(ref('CustomerProfile')),
    areaId: need(ref('Area')),
    lane: need(String),
    houseNo: need(String),
    landmark: String,
    type: oneOf(HOME_TYPES),
    tankGallons: { type: Number, enum: TANK_GALLONS, required: true },
    location: need(pointField),
    ownerId: ref('Owner'),
    status: oneOf(['active', 'archived'], 'active'),
    emailConsent: { type: Boolean, required: true, default: false },
  },
  [
    [{ location: '2dsphere' }],
    [{ customerId: 1 }],
    [{ areaId: 1, ownerId: 1, status: 1, emailConsent: 1 }],
  ],
);

export const WaitlistEntry = define(
  'WaitlistEntry',
  'waitlist',
  { userId: need(ref('User')), areaName: need(String), location: need(pointField) },
  [[{ userId: 1 }, { unique: true }]],
);
