/** Water cost for `gallons` at `pricePer1000`, in whole rupees. */
export const waterCost = (gallons, pricePer1000) => Math.round((gallons * pricePer1000) / 1000);

/**
 * Splits the delivery charge by gallons with the largest-remainder method: everyone gets the
 * rounded-down share, then the leftover rupees go to the largest fractions. Always sums exactly.
 * @param {number} deliveryCharge whole rupees
 * @param {number[]} gallons one entry per home
 * @returns {number[]}
 */
export function splitDelivery(deliveryCharge, gallons) {
  const total = gallons.reduce((a, b) => a + b, 0);
  if (total === 0) return gallons.map(() => 0);
  // Integer arithmetic only, so no floating-point drift.
  const shares = gallons.map((g) => Math.floor((deliveryCharge * g) / total));
  const remainders = gallons.map((g, i) => ({ i, rest: (deliveryCharge * g) % total, g }));
  remainders.sort((a, b) => b.rest - a.rest || b.g - a.g || a.i - b.i);
  const left = deliveryCharge - shares.reduce((a, b) => a + b, 0);
  for (const { i } of remainders.slice(0, left)) shares[i] += 1;
  return shares;
}

/**
 * Price for one home. `otherGallons` are the homes already on the trip (empty for solo).
 * @param {{ gallons: number, pricePer1000: number, deliveryCharge: number, officialRate1000: number, otherGallons?: number[] }} input
 */
export function quoteOrder(input) {
  const { gallons, pricePer1000, deliveryCharge, officialRate1000, otherGallons = [] } = input;
  const subtotal = waterCost(gallons, pricePer1000);
  const deliveryShare = splitDelivery(deliveryCharge, [...otherGallons, gallons]).at(-1);
  return {
    pricePer1000,
    deliveryCharge,
    poolGallonsAtQuote: otherGallons.reduce((a, b) => a + b, gallons),
    subtotal,
    deliveryShare,
    total: subtotal + deliveryShare,
    officialRef: waterCost(gallons, officialRate1000),
    savedVsSolo: deliveryCharge - deliveryShare,
  };
}

/**
 * New delivery shares after a pool changes. A share can go down but never up (spec 5.2), so
 * when someone leaves the owner absorbs the difference.
 * @param {number} deliveryCharge
 * @param {{ gallons: number, share: number }[]} members
 */
export function repriceShares(deliveryCharge, members) {
  const fresh = splitDelivery(
    deliveryCharge,
    members.map((m) => m.gallons),
  );
  return members.map((m, i) => Math.min(m.share, fresh[i]));
}
