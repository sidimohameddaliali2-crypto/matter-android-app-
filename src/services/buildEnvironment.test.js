import { assertStagingRequest, STAGING_API } from './buildEnvironment';
test.each([
  { baseURL: 'https://matterapp.online/api', url: '/deliveries' },
  { baseURL: STAGING_API, url: 'https://matterapp.online/api/deliveries' },
  { baseURL: STAGING_API, url: '//matterapp.online/api' },
  { baseURL: STAGING_API, url: '/../auth/login' },
  { baseURL: STAGING_API, url: '/\\matterapp.online' },
])('staging rejects a non-staging request %#', config => expect(() => assertStagingRequest(config)).toThrow());
test('staging accepts relative delivery requests on its fixed API', () => {
  expect(() => assertStagingRequest({ baseURL: STAGING_API, url: '/deliveries/a/complete' })).not.toThrow();
});
test('staging configuration has a separate identity, disables OTA and external credentials', () => {
  const configure = require('../../app.config');
  const base = require('../../app.json').expo;
    const staging = configure({ config: base }, { APP_ENV: 'staging', EXPO_PUBLIC_API_URL: STAGING_API });
    expect(staging.android.package).toBe('com.matterapp.online.staging.pr2pr4');
    expect(staging.extra.apiUrl).toBe(STAGING_API);
    expect(staging.android.config.googleMaps).toBeUndefined();
    expect(staging.updates.enabled).toBe(false);
    expect(staging.extra.eas).toBeUndefined();
    expect(() => configure({ config: base }, { APP_ENV: 'staging', EXPO_PUBLIC_API_URL: 'https://matterapp.online/api' })).toThrow();
    expect(configure({ config: base }, { APP_ENV: 'production' })).toBe(base);
});
