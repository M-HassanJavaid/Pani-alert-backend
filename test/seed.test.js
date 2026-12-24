import { describe, expect, it } from 'vitest';
import { HomeStats, Order, Pool } from '../src/models/orders.js';
import { EmailMessage } from '../src/models/system.js';
import { buildDemo } from '../src/seed/demo.js';
import { signIn } from './helpers.js';
import { useDatabase } from './setup.js';

useDatabase();

describe('demo data', () => {
  it('gives every role something to look at', async () => {
    const demo = await buildDemo();
    expect(demo.homes).toBe(13);
    expect(await HomeStats.countDocuments()).toBe(13);
    expect(await Pool.countDocuments({ status: 'open' })).toBe(2);

    const pools = await Pool.find({ status: 'accepted' }).lean();
    const orders = await Order.find().lean();
    for (const p of pools) {
      const shares = orders.filter((o) => p._id.equals(o.poolId)).map((o) => o.deliveryShare);
      expect(shares.reduce((a, b) => a + b, 0)).toBe(p.deliveryCharge);
    }

    const owner = await signIn('owner@example.com');
    const [dash, requests, due] = await Promise.all(
      ['/owner/dashboard', '/owner/requests', '/owner/due'].map((p) => owner.get(p).expect(200)),
    );
    expect(dash.body.data.likely.length).toBeGreaterThan(0);
    expect(dash.body.data.flags).toHaveLength(1);
    expect(requests.body.data).toHaveLength(3);
    expect(due.body.data.homes.length).toBeGreaterThan(3);

    const ahmed = await signIn('ahmed@example.com');
    const mine = await ahmed.get('/orders').expect(200);
    expect(mine.body.data.length).toBeGreaterThan(5);
    // Ahmed lives next to the open pool, so he has an alert to answer.
    expect(
      await EmailMessage.countDocuments({ to: 'ahmed@example.com', purpose: 'neighbour_alert' }),
    ).toBeGreaterThan(0);
  });
});
