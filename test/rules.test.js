import { describe, expect, it } from 'vitest';
import { cutoffFor, isJoinable } from '../src/rules/pool.js';
import { quoteOrder, repriceShares, splitDelivery } from '../src/rules/pricing.js';
import { amountAfterDelivery } from '../src/shared/index.js';
import { orderProbability, probabilityReason, regularity } from '../src/rules/probability.js';
import { isQuiet, nextAllowed } from '../src/rules/quietHours.js';
import { nextRefillAt, summariseDeliveries, tankLevel } from '../src/rules/refill.js';
import { reliabilityScore } from '../src/rules/reliability.js';
import { distanceM, nearestNeighbourRoute } from '../src/rules/geo.js';

const DAY = 24 * 3600 * 1000;
const at = (iso) => new Date(iso);
const sum = (list) => list.reduce((a, b) => a + b, 0);

describe('pricing', () => {
  const price = { gallons: 1000, pricePer1000: 3200, deliveryCharge: 600, officialRate1000: 1560 };

  it('matches the worked example: Rs 3,440 pooled, Rs 3,800 solo', () => {
    const pooled = quoteOrder({ ...price, otherGallons: [1500] });
    expect(pooled).toMatchObject({
      deliveryShare: 240,
      total: 3440,
      savedVsSolo: 360,
      officialRef: 1560,
    });
    expect(quoteOrder(price)).toMatchObject({ deliveryShare: 600, total: 3800, savedVsSolo: 0 });
  });

  it('always splits the delivery charge exactly (AC 4)', () => {
    expect(splitDelivery(100, [500, 500, 500])).toEqual([34, 33, 33]);
    const sizes = [500, 1000, 1500];
    for (let charge = 0; charge <= 1200; charge += 7) {
      for (let n = 1; n <= 10; n += 1) {
        const gallons = Array.from({ length: n }, (_, i) => sizes[(i * 7 + charge) % 3]);
        const shares = splitDelivery(charge, gallons);
        expect(sum(shares)).toBe(charge);
        expect(shares.every((s) => Number.isInteger(s) && s >= 0)).toBe(true);
      }
    }
  });

  it('lowers shares when a pool grows and never raises them when it shrinks', () => {
    const grown = repriceShares(600, [
      { gallons: 1000, share: 600 },
      { gallons: 1000, share: 300 },
    ]);
    expect(grown).toEqual([300, 300]);
    expect(repriceShares(600, [{ gallons: 1000, share: 300 }])).toEqual([300]);
  });

  it('charges only for the water that arrived', () => {
    const order = { total: 3440, gallons: 1000 };
    expect(amountAfterDelivery({ ...order, received: 'all' })).toBe(3440);
    expect(amountAfterDelivery({ ...order, received: 'less', receivedGallons: 750 })).toBe(2580);
    expect(amountAfterDelivery({ ...order, received: 'none' })).toBe(0);
  });
});

describe('pool capacity', () => {
  const pool = {
    status: 'open',
    private: false,
    filledGallons: 2000,
    capacityGallons: 3000,
    cutoffAt: at('2027-01-06T10:00:00Z'),
  };
  const time = at('2027-01-06T09:00:00Z');
  it('takes orders that fit before the cutoff', () => {
    expect(isJoinable(pool, 1000, time)).toBe(true);
    expect(isJoinable(pool, 1500, time)).toBe(false);
    expect(isJoinable({ ...pool, filledGallons: 0 }, 2000, time)).toBe(false);
    expect(isJoinable({ ...pool, private: true }, 500, time)).toBe(false);
    expect(isJoinable({ ...pool, status: 'locked' }, 500, time)).toBe(false);
    expect(isJoinable(pool, 500, pool.cutoffAt)).toBe(false);
  });
  it('closes two hours before the window', () => {
    expect(cutoffFor(at('2027-01-06T13:00:00Z'), 120)).toEqual(at('2027-01-06T11:00:00Z'));
  });
});

describe('quiet hours', () => {
  const quiet = { start: 1290, end: 480 };
  it.each([
    ['21:29 is allowed', '2027-01-06T16:29:00Z', false],
    ['21:30 is quiet', '2027-01-06T16:30:00Z', true],
    ['02:00 is quiet', '2027-01-06T21:00:00Z', true],
    ['08:00 is allowed', '2027-01-07T03:00:00Z', false],
  ])('%s', (_name, iso, expected) => expect(isQuiet(at(iso), quiet)).toBe(expected));

  it('moves evening and early-morning messages to 08:00', () => {
    const eight = at('2027-01-07T03:00:00Z');
    expect(nextAllowed(at('2027-01-06T17:00:00Z'), quiet)).toEqual(eight);
    expect(nextAllowed(at('2027-01-06T21:00:00Z'), quiet)).toEqual(eight);
    expect(nextAllowed(eight, quiet)).toEqual(eight);
  });
});

describe('refill cycle', () => {
  const start = at('2027-01-01T05:00:00Z');
  const after = (days, gallons = 1000) => ({ at: new Date(start.getTime() + days * DAY), gallons });

  it('uses medians, so one odd order does not move the estimate', () => {
    const stats = summariseDeliveries(
      [after(0), after(9), after(18), after(40), after(49, 2000)],
      110,
    );
    expect(stats).toMatchObject({ cycleDays: 9, usualGallons: 1000, deliveries: 5, rough: false });
    expect(nextRefillAt(stats)).toEqual(after(58).at);
  });
  it('is rough below three deliveries and guesses from size with only one', () => {
    expect(summariseDeliveries([after(0), after(8)], 110)).toMatchObject({
      cycleDays: 8,
      rough: true,
    });
    expect(summariseDeliveries([after(0)], 110)).toMatchObject({ cycleDays: 9.1, rough: true });
    expect(summariseDeliveries([], 110)).toBeNull();
  });
  it('keeps the last six deliveries and never makes a zero-day cycle', () => {
    expect(
      summariseDeliveries(
        [0, 1, 2, 3, 4, 5, 6, 7].map((d) => after(d)),
        110,
      ).history,
    ).toHaveLength(6);
    expect(summariseDeliveries([after(0), after(0)], 110).cycleDays).toBe(1);
  });
  it('estimates the tank level between 0 and 1', () => {
    const stats = summariseDeliveries([after(0), after(10)], 110);
    expect(tankLevel(stats, after(15).at)).toBeCloseTo(0.5);
    expect(tankLevel(stats, after(60).at)).toBe(0);
  });
});

describe('order probability', () => {
  const steady = { cycleDays: 9, gallons: [1000, 1000, 1000], orderedToday: false };
  it('follows the formula', () => {
    expect(orderProbability({ ...steady, daysSinceLast: 8 })).toBe(83);
    expect(orderProbability({ ...steady, daysSinceLast: 0 })).toBe(28);
    expect(orderProbability({ ...steady, daysSinceLast: 12 })).toBe(94);
    expect(orderProbability({ ...steady, daysSinceLast: 8, orderedToday: true })).toBe(6);
  });
  it('never claims certainty', () => {
    for (let d = 0; d < 100; d += 1)
      expect(orderProbability({ ...steady, daysSinceLast: d })).toBeLessThanOrEqual(96);
  });
  it('scores regularity from order sizes', () => {
    expect(regularity([1000, 1000])).toBe(1);
    expect(regularity([500, 1500])).toBe(0.5);
  });
  it('explains itself in plain words', () => {
    const lastDeliveryAt = at('2027-01-01T05:00:00Z');
    const stats = { lastDeliveryAt, cycleDays: 9, usualGallons: 1000, deliveries: 6 };
    expect(probabilityReason(stats, new Date(lastDeliveryAt.getTime() + 8 * DAY), false)).toBe(
      'Orders every ~9 days, last delivery 8 days ago, usually 1,000 gal (6 orders on record)',
    );
  });
});

describe('route and reliability', () => {
  it('visits the nearest home first', () => {
    const stops = [3, 1, 2].map((n) => ({ n, coordinates: [67, 24.9 + n / 1000] }));
    const route = nearestNeighbourRoute([67, 24.9], stops);
    expect(route.map((s) => s.n)).toEqual([1, 2, 3]);
    expect(route[0].distanceM).toBe(Math.round(distanceM([67, 24.9], [67, 24.901])));
  });
  it('blends on-time, confirmed and rating 40/40/20', () => {
    const weights = { onTime: 40, confirmed: 40, rating: 20 };
    expect(reliabilityScore({ onTimeRate: 0.5, confirmedRate: 1, averageStars: 4 }, weights)).toBe(
      76,
    );
    expect(reliabilityScore({}, weights)).toBe(100);
  });
});
