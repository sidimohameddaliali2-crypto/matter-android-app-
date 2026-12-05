import { checkForRequiredUpdate, readPolicy, updateDecision } from './updatePolicy';

jest.mock('./api', () => ({ __esModule: true, default: { get: jest.fn() } }));
jest.mock('expo-application', () => ({ nativeBuildVersion: '12' }));
jest.mock('../utils/logger', () => ({ __esModule: true, default: { log: jest.fn(), warn: jest.fn(), error: jest.fn() } }));

const memoryStorage = () => {
  const values = new Map();
  return { getItem: async (key) => values.get(key) ?? null, setItem: async (key, value) => { values.set(key, value); } };
};
const policy = (minimumBuild, message) => ({ data: { success: true, data: { android: { minimumBuild, message } } } });

describe('update policy', () => {
  it('reads the server policy shape', () => {
    expect(readPolicy({ success: true, data: { android: { minimumBuild: 30, message: ' Please update ' } } }))
      .toEqual({ minimumBuild: 30, message: 'Please update', updateUrl: null });
    expect(readPolicy({ android: { minimumBuild: 2, updateUrl: 'https://example.invalid/driver.apk' } }).updateUrl).toBe('https://example.invalid/driver.apk');
    expect(readPolicy({ android: { minimumBuild: 2, updateUrl: 'javascript:alert(1)' } }).updateUrl).toBeNull();
    expect(readPolicy({ android: { minimumBuild: 'x' } })).toEqual({ minimumBuild: 0, message: 'Update Delivery Driver to continue.', updateUrl: null });
    expect(readPolicy({})).toBeNull();
  });

  it('requires an update only when the installed build is below a configured minimum', () => {
    const configured = { minimumBuild: 30, message: 'Update', updateUrl: null };
    expect(updateDecision(configured, '29')).toEqual({ required: true, message: 'Update', updateUrl: null, installedBuild: 29, minimumBuild: 30 });
    expect(updateDecision(configured, '30')).toEqual({ required: false });
    expect(updateDecision({ minimumBuild: 0, message: 'Update' }, '1')).toEqual({ required: false });
    expect(updateDecision(configured, null)).toEqual({ required: false });
    expect(updateDecision(null, '1')).toEqual({ required: false });
  });

  it('blocks an old build and remembers the policy for offline starts', async () => {
    const storage = memoryStorage();
    const online = await checkForRequiredUpdate({ get: async () => policy(20, 'New release'), storage, installedBuild: '12' });
    expect(online).toMatchObject({ required: true, message: 'New release', minimumBuild: 20 });
    const offline = await checkForRequiredUpdate({ get: async () => { throw new Error('Network Error'); }, storage, installedBuild: '12' });
    expect(offline).toMatchObject({ required: true, minimumBuild: 20 });
  });

  it('never blocks when the policy has never been loaded', async () => {
    const result = await checkForRequiredUpdate({ get: async () => { throw new Error('Network Error'); }, storage: memoryStorage(), installedBuild: '1' });
    expect(result).toEqual({ required: false });
  });

  it('uses the installed native build number by default', async () => {
    const result = await checkForRequiredUpdate({ get: async () => policy(13), storage: memoryStorage() });
    expect(result).toMatchObject({ required: true, installedBuild: 12 });
  });
});
