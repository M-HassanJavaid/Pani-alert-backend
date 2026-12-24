/**
 * Owner reliability, 0 to 100 (spec 5.8). A part with no data yet counts as full marks, so new
 * owners are not punished for having no history.
 */
export function reliabilityScore({ onTimeRate, confirmedRate, averageStars }, weights) {
  const parts = [
    [weights.onTime, onTimeRate ?? 1],
    [weights.confirmed, confirmedRate ?? 1],
    [weights.rating, averageStars == null ? 1 : averageStars / 5],
  ];
  const total = parts.reduce((sum, [w]) => sum + w, 0);
  return Math.round((parts.reduce((sum, [w, v]) => sum + w * v, 0) / total) * 100);
}
