// A refresh time is a persisted server-fetch result, never the current clock
// or a tracking/storage acknowledgement.
export function formatDeliveryRefresh(savedAt) {
  if (typeof savedAt !== 'string' || !savedAt.trim()) return 'Not available';
  const date = new Date(savedAt);
  return Number.isFinite(date.getTime()) ? date.toLocaleString() : 'Not available';
}
