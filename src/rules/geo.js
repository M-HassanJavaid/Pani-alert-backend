const RADIUS_M = 6_371_000;
const rad = (deg) => (deg * Math.PI) / 180;

/** Distance in metres between two `[lng, lat]` pairs. */
export function distanceM([lng1, lat1], [lng2, lat2]) {
  const a =
    Math.sin(rad(lat2 - lat1) / 2) ** 2 +
    Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(rad(lng2 - lng1) / 2) ** 2;
  return 2 * RADIUS_M * Math.asin(Math.sqrt(a));
}

/**
 * Orders stops by always driving to the nearest one left (spec 11.5).
 * @template {{ coordinates: number[] }} T
 * @param {number[]} start `[lng, lat]`
 * @param {T[]} stops
 * @returns {(T & { distanceM: number })[]} each with the distance from the previous stop
 */
export function nearestNeighbourRoute(start, stops) {
  const left = [...stops];
  const route = [];
  let here = start;
  while (left.length) {
    let best = 0;
    for (let i = 1; i < left.length; i += 1) {
      if (distanceM(here, left[i].coordinates) < distanceM(here, left[best].coordinates)) best = i;
    }
    const [next] = left.splice(best, 1);
    route.push({ ...next, distanceM: Math.round(distanceM(here, next.coordinates)) });
    here = next.coordinates;
  }
  return route;
}

export const toPoint = ({ lat, lng }) => ({ type: 'Point', coordinates: [lng, lat] });
export const fromPoint = (p) => (p ? { lng: p.coordinates[0], lat: p.coordinates[1] } : null);
