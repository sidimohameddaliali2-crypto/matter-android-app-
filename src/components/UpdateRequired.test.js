import { openStore } from './UpdateRequired';

jest.mock('../services/api', () => ({ __esModule: true, default: { get: jest.fn() } }));
jest.mock('expo-application', () => ({ nativeBuildVersion: '1' }));

describe('openStore', () => {
  it('opens the Play Store app when available', async () => {
    const linking = { canOpenURL: jest.fn(async () => true), openURL: jest.fn(async () => true) };
    await openStore(linking);
    expect(linking.openURL).toHaveBeenCalledWith('market://details?id=com.matterapp.online');
  });

  it('opens the configured download page first', async () => {
    const linking = { canOpenURL: jest.fn(async () => true), openURL: jest.fn(async () => true) };
    await openStore(linking, 'https://example.invalid/driver.apk');
    expect(linking.openURL).toHaveBeenCalledWith('https://example.invalid/driver.apk');
    expect(linking.canOpenURL).not.toHaveBeenCalled();
  });

  it('falls back to the Play Store web page', async () => {
    const linking = { canOpenURL: jest.fn(async () => false), openURL: jest.fn(async () => true) };
    await openStore(linking);
    expect(linking.openURL).toHaveBeenCalledWith('https://play.google.com/store/apps/details?id=com.matterapp.online');
  });
});
