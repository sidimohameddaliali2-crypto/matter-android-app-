import * as Location from 'expo-location';
import { cameraEvidence, foregroundPosition } from './cameraProof';

jest.mock('expo-location', () => ({ getCurrentPositionAsync: jest.fn() }));
const actorId = 'a'.repeat(24);
const orderId = 'b'.repeat(24);
const at = Date.UTC(2024, 5, 15, 8, 30, 20, 125);
const exif = { DateTimeOriginal: '2024:06:15 10:30:20', OffsetTimeOriginal: '+02:00', SubSecTimeOriginal: '125' };
const position = { coords: { latitude: 10, longitude: -11, accuracy: 5.75 }, timestamp: at - 350 };
const args = { orderId, actorId, started: at - 5, finished: at + 50, exif, position };
const clock = new Date(at).toISOString();
const camera = { photoSource: 'camera', photoCapturedAt: clock, cameraBinding: { orderId, actorId, capturedAt: clock } };

test('uses the original camera clock, provider clock and horizontal accuracy', () => {
  expect(cameraEvidence(args)).toEqual({ ...camera, location: { lat: 10, lng: -11 },
    handsetFix: { version: 1, observedAt: new Date(position.timestamp).toISOString(), accuracyMetres: 5.75 } });
});

test('resolves unzoned Android EXIF using the capture interval and device zone', () => {
  const time = new Date(2024, 5, 15, 8, 30, 20, 123).getTime();
  const input = { ...args, started: time - 1, finished: time + 20, position: null,
    exif: { DateTimeOriginal: '2024:06:15 08:30:20' } };
  expect(cameraEvidence(input).photoCapturedAt).toBe(new Date(time - 123).toISOString());
  expect(cameraEvidence({ ...input, started: time + 1000, finished: time + 1500 })).toEqual({});
});

test.each([
  null, { ...position, mocked: true }, { ...position, timestamp: at - 60001 },
  { ...position, timestamp: Date.now() + 40000 }, { ...position, timestamp: undefined },
  { ...position, coords: { ...position.coords, accuracy: 0 } },
  { ...position, coords: { ...position.coords, accuracy: null } },
  { ...position, coords: { ...position.coords, latitude: 91 } },
  { ...position, coords: { ...position.coords, longitude: NaN } },
  { ...position, coords: { ...position.coords, latitude: 0, longitude: 0 } },
])('keeps the photo without certifying an unusable provider result %#', sample => {
  expect(cameraEvidence({ ...args, position: sample })).toEqual(camera);
});

test.each([{ exif: {} }, { exif: { DateTime: exif.DateTimeOriginal } }, { actorId: null }, { orderId: 'another' }])(
  'does not invent an original clock or binding %#', overrides => {
    expect(cameraEvidence({ ...args, ...overrides })).toEqual({});
  });

test('permission denied or provider failure leaves GPS optional', async () => {
  expect(await foregroundPosition(Promise.resolve({ status: 'denied' }), 4)).toBeNull();
  expect(Location.getCurrentPositionAsync).not.toHaveBeenCalled();
  Location.getCurrentPositionAsync.mockRejectedValueOnce(new Error('unavailable'));
  expect(await foregroundPosition(Promise.resolve({ status: 'granted' }), 4)).toBeNull();
});

test('bounds both permission and position waits and never acquires after permission timed out', async () => {
  jest.useFakeTimers();
  try {
    Location.getCurrentPositionAsync.mockClear();
    let grant;
    const permission = new Promise(resolve => { grant = resolve; });
    const waiting = foregroundPosition(permission, 4);
    await jest.advanceTimersByTimeAsync(8000);
    expect(await waiting).toBeNull();
    grant({ status: 'granted' });
    await Promise.resolve();
    expect(Location.getCurrentPositionAsync).not.toHaveBeenCalled();

    Location.getCurrentPositionAsync.mockReturnValueOnce(new Promise(() => {}));
    const stalled = foregroundPosition(Promise.resolve({ status: 'granted' }), 4);
    await jest.advanceTimersByTimeAsync(8000);
    expect(await stalled).toBeNull();
    expect(Location.getCurrentPositionAsync).toHaveBeenCalledTimes(1);
  } finally { jest.useRealTimers(); }
});
