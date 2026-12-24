/** What the customer owes once they have told us what arrived. */
export function amountAfterDelivery({ total, gallons, received, receivedGallons }) {
  if (received === 'none') return 0;
  if (received === 'less') return Math.round((total * receivedGallons) / gallons);
  return total;
}
