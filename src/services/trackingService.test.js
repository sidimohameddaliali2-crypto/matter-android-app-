import Constants from 'expo-constants';
import { requireOptionalNativeModule } from 'expo-modules-core';
import { trackingService } from './trackingService';
jest.mock('expo-constants', () => ({ __esModule: true, default: { expoConfig: { extra: {} } } }));
jest.mock('expo-modules-core', () => ({ requireOptionalNativeModule: jest.fn() }));
beforeEach(() => { jest.clearAllMocks(); Constants.expoConfig.extra = {}; });
test('production does not silently activate the staging collector', async () => {
  await trackingService.configureAccount('account-a');
  expect(await trackingService.getCaptureContext()).toBeNull();
  expect(requireOptionalNativeModule).not.toHaveBeenCalled();
});
test('missing native module in staging fails visibly rather than simulating capture', async () => {
  Constants.expoConfig.extra.environment = 'staging';
  requireOptionalNativeModule.mockReturnValue(null);
  await expect(trackingService.startShift()).rejects.toThrow('Install the staging APK');
});
test('native unavailable fix remains unavailable', async () => {
  Constants.expoConfig.extra.environment = 'staging';
  requireOptionalNativeModule.mockReturnValue({ getCaptureContext: jest.fn().mockResolvedValue({ available: false, reason: 'stale' }) });
  await expect(trackingService.getCaptureContext()).resolves.toEqual({ available: false, reason: 'stale' });
});
test('photo registration preserves metadata while native owns serialization and persistence', async () => {
  Constants.expoConfig.extra.environment = 'staging';
  const recordPhoto = jest.fn().mockResolvedValue({ savedLocally: true, uploaded: false });
  requireOptionalNativeModule.mockReturnValue({ recordPhoto });
  const photo = { photoId: 'p', accountId: 'a', deliveryId: 'd', capturedAt: '2026-11-10T01:00:00Z' };
  expect(await trackingService.recordPhoto(photo)).toEqual({ savedLocally: true, uploaded: false });
  expect(JSON.parse(recordPhoto.mock.calls[0][0])).toEqual(photo);
});
test('actions are bound to the configured native account and original resource before commit', async () => {
  Constants.expoConfig.extra.environment = 'staging';
  const recordAction = jest.fn().mockResolvedValue({ eventId: 'stable-action', savedLocally: true });
  requireOptionalNativeModule.mockReturnValue({ configureAccount: jest.fn().mockResolvedValue({}), getStatus: jest.fn().mockResolvedValue({}), configureTransport: jest.fn().mockResolvedValue({}), recordAction });
  await trackingService.configureAccount('driver-a');
  await trackingService.recordAction({ eventType: 'delivery.completion_requested', resourceId: 'stop-a', actionAt: '2026-11-10T01:00:00Z' });
  expect(JSON.parse(recordAction.mock.calls[0][0])).toMatchObject({ accountId: 'driver-a', deliveryId: 'stop-a', actionAt: '2026-11-10T01:00:00Z' });
  await trackingService.configureAccount(null);
  await expect(trackingService.recordAction({ resourceId: 'stop-a' })).rejects.toThrow('Sign in');
});
test('staging transport receives the selected account, runtime token and exact configured API without persisting them in JS build settings', async () => {
  Constants.expoConfig.extra = { environment: 'staging', apiUrl: 'https://staging.matterapp.online/api' };
  const configureTransport = jest.fn().mockResolvedValue({});
  requireOptionalNativeModule.mockReturnValue({ configureAccount: jest.fn().mockResolvedValue({}), getStatus: jest.fn().mockResolvedValue({}), configureTransport });
  await trackingService.configureAccount('driver-a', 'synthetic-runtime-token');
  expect(configureTransport).toHaveBeenLastCalledWith('driver-a', 'synthetic-runtime-token', 'https://staging.matterapp.online/api');
  await trackingService.configureAccount(null);
  expect(configureTransport).toHaveBeenLastCalledWith(null, null, 'https://staging.matterapp.online/api');
});

test('account changes serialize native transport so late configuration cannot overwrite the new session', async () => {
  Constants.expoConfig.extra = { environment: 'staging', apiUrl: 'https://staging.matterapp.online/api' };
  let release;
  const firstTransport = new Promise(resolve => { release = resolve; });
  const configureTransport = jest.fn().mockImplementationOnce(() => firstTransport).mockResolvedValue({});
  const configureAccount = jest.fn().mockResolvedValue({});
  requireOptionalNativeModule.mockReturnValue({ configureAccount, configureTransport, getStatus: jest.fn().mockResolvedValue({}) });
  const first = trackingService.configureAccount('driver-old', 'old-runtime-token');
  while (!configureTransport.mock.calls.length) await Promise.resolve();
  const next = trackingService.configureAccount('driver-new', 'new-runtime-token');
  expect(configureAccount).toHaveBeenCalledTimes(1);
  release();
  await Promise.all([first, next]);
  expect(configureAccount.mock.calls).toEqual([['driver-old'], ['driver-new']]);
  expect(configureTransport).toHaveBeenLastCalledWith('driver-new', 'new-runtime-token', 'https://staging.matterapp.online/api');
});
