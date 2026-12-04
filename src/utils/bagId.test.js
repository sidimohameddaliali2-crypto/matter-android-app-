import { bagAcquisition, returnEvidence, returnClockForReplay } from './bagId';

const capturedAt = '2026-12-04T08:01:02.000Z';
const queuedAt = '2026-12-04T08:02:03.000Z';
const reconnectedAt = '2026-12-04T09:12:34.000Z';

afterEach(() => jest.useRealTimers());

test('a new manual record has its own entry clock and no invented camera scan', () => {
  jest.useFakeTimers().setSystemTime(new Date(capturedAt));
  const evidence = returnEvidence(bagAcquisition('manual'));
  expect(evidence).toMatchObject({ eventId: expect.any(String), acquisition: { method: 'manual' },
    occurredAt: capturedAt, occurredAtSource: 'manual_entry' });
  expect(evidence.acquisition.scannedAt).toBeUndefined();
  jest.setSystemTime(new Date(reconnectedAt));
  expect(returnClockForReplay(evidence, queuedAt)).toEqual({ occurredAt: capturedAt, occurredAtSource: 'manual_entry' });
});

test('a new QR record preserves its acquisition clock even if evidence is wrapped later', () => {
  jest.useFakeTimers().setSystemTime(new Date(capturedAt));
  const acquisition = bagAcquisition('qr');
  jest.setSystemTime(new Date(queuedAt));
  expect(returnEvidence(acquisition)).toMatchObject({ acquisition, occurredAt: capturedAt, occurredAtSource: 'qr_scan' });
});

test('an older QR event replays only its actual stored scan time without editing the draft', () => {
  const original = { eventId: 'old-event', acquisition: { method: 'qr', scannedAt: capturedAt } };
  const before = JSON.stringify(original);
  expect(returnClockForReplay(original, queuedAt)).toEqual({ occurredAt: capturedAt, occurredAtSource: 'qr_scan' });
  expect(JSON.stringify(original)).toBe(before);
});

test('older manual evidence uses its immutable submission clock without claiming collection or scan time', () => {
  jest.useFakeTimers().setSystemTime(new Date(reconnectedAt));
  const original = { eventId: 'old-manual-event', acquisition: { method: 'manual' } };
  expect(returnClockForReplay(original, queuedAt)).toEqual({ occurredAt: queuedAt, occurredAtSource: 'queue_submission' });
  expect(original).toEqual({ eventId: 'old-manual-event', acquisition: { method: 'manual' } });
});

test('a malformed legacy scan cannot masquerade as an observed clock', () => {
  expect(returnClockForReplay({ acquisition: { method: 'qr', scannedAt: 'invalid' } }, queuedAt))
    .toEqual({ occurredAt: queuedAt, occurredAtSource: 'queue_submission' });
  expect(returnClockForReplay({ acquisition: { method: 'manual', scannedAt: capturedAt } }, queuedAt))
    .toEqual({ occurredAt: queuedAt, occurredAtSource: 'queue_submission' });
  expect(returnClockForReplay({}, 'invalid')).toEqual({});
});

test('an explicit old reported clock keeps its value without inventing an acquisition source', () => {
  expect(returnClockForReplay({ occurredAt: capturedAt }, queuedAt)).toEqual({ occurredAt: capturedAt });
});

test('an explicit malformed occurrence clock reaches validation unchanged instead of being replaced', () => {
  for (const occurredAt of ['invalid', 0, false, { unexpected: 'clock' }]) {
    const original = { occurredAt, occurredAtSource: 'manual_entry', acquisition: { method: 'manual' } };
    const before = JSON.stringify(original);
    expect(returnClockForReplay(original, queuedAt)).toEqual({ occurredAt, occurredAtSource: 'manual_entry' });
    expect(JSON.stringify(original)).toBe(before);
  }
});
