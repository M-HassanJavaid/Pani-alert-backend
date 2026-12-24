import { describe, expect, it } from 'vitest';
import {
  bookableWindow,
  confirmSchema,
  formatGallons,
  formatHome,
  formatHours,
  formatMoney,
  formatPhone,
  formatWindow,
  maskPhone,
  normalisePhone,
  otpVerifySchema,
  upcomingWindows,
} from '../src/shared/index.js';

const at = (iso) => new Date(iso);
const LEAD = 150 * 60_000;

describe('formatters', () => {
  it('writes money, gallons and windows in the brand style', () => {
    expect(formatMoney(3200)).toBe('Rs 3,200');
    expect(formatGallons(1000)).toBe('1,000 gal');
    const [start, end] = [at('2024-12-26T13:00:00Z'), at('2024-12-26T15:00:00Z')];
    expect(formatWindow(start, end)).toBe('Thu 26 Dec, 6–8 pm');
    expect(formatHours(at('2024-12-26T05:00:00Z'), at('2024-12-26T07:00:00Z'))).toBe('10 am–12 pm');
  });
  it('names homes', () => {
    expect(formatHome({ type: 'house', houseNo: '12', lane: 'Lane 4' })).toBe('House 12, Lane 4');
    expect(formatHome({ type: 'apartment', houseNo: '3B', lane: 'Lane 4' })).toBe(
      'Flat 3B, Lane 4',
    );
    expect(formatHome({ type: 'house', houseNo: 'House 9', lane: 'Lane 4' })).toBe(
      'House 9, Lane 4',
    );
  });
  it('normalises Pakistani mobile numbers', () => {
    for (const input of [
      '0300-1234567',
      '03001234567',
      '+92 300 1234567',
      '923001234567',
      '3001234567',
    ])
      expect(normalisePhone(input)).toBe('+923001234567');
    for (const bad of ['0213456789', '12345', '030012345678', null])
      expect(normalisePhone(bad)).toBeNull();
    expect(formatPhone('+923001234567')).toBe('0300-1234567');
    expect(maskPhone('+923001234567')).toBe('0300-****567');
  });
});

describe('delivery windows', () => {
  it('offers the next three that leave time for the cutoff and the owner', () => {
    const starts = upcomingWindows(at('2027-01-06T06:00:00Z'), LEAD).map((w) =>
      w.start.toISOString(),
    );
    expect(starts).toEqual([
      '2027-01-06T09:00:00.000Z',
      '2027-01-06T11:00:00.000Z',
      '2027-01-06T13:00:00.000Z',
    ]);
  });
  it('rolls over to the next day', () => {
    const [first] = upcomingWindows(at('2027-01-06T17:00:00Z'), LEAD);
    expect(first.start).toEqual(at('2027-01-07T03:00:00Z'));
  });
  it('refuses times that are not real slots', () => {
    const now = at('2027-01-06T06:00:00Z');
    expect(bookableWindow(at('2027-01-06T13:00:00Z'), now, LEAD)?.end).toEqual(
      at('2027-01-06T15:00:00Z'),
    );
    for (const bad of [
      '2027-01-06T08:00:00Z',
      '2027-01-06T12:00:00Z',
      '2027-01-06T13:30:00Z',
      '2027-03-01T13:00:00Z',
    ])
      expect(bookableWindow(at(bad), now, LEAD)).toBeNull();
  });
});

describe('schemas', () => {
  it('turns email addresses into one format', () => {
    expect(otpVerifySchema.parse({ email: ' Ahmed@Example.COM ', code: '123456' })).toEqual({
      email: 'ahmed@example.com',
      code: '123456',
      emailReminders: true,
    });
  });
  it('asks for the right details in a confirmation', () => {
    const paths = (v) => confirmSchema.safeParse(v).error?.issues.map((i) => i.path[0]) ?? [];
    expect(paths({ received: 'all' })).toEqual(['stars']);
    expect(paths({ received: 'less' })).toEqual(['receivedGallons']);
    expect(paths({ received: 'none' })).toEqual(['note']);
    expect(paths({ received: 'all', stars: 5 })).toEqual([]);
  });
});
