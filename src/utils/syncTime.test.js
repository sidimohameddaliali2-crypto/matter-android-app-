import { formatDeliveryRefresh } from './syncTime';

test.each([undefined, null, '', 'invalid', 0])('unknown refresh %p never invents a successful sync', value => {
  expect(formatDeliveryRefresh(value)).toBe('Not available');
});
test('a saved refresh remains the same while the phone is offline', () => {
  const saved = '2026-12-04T08:00:00.000Z';
  jest.useFakeTimers().setSystemTime(new Date('2026-12-04T08:10:00Z'));
  const before = formatDeliveryRefresh(saved);
  jest.advanceTimersByTime(60 * 60 * 1000);
  expect(formatDeliveryRefresh(saved)).toBe(before);
  expect(before).toBe(new Date(saved).toLocaleString());
  jest.useRealTimers();
});
