/** @jest-environment node */
const path = require('node:path');
const vm = require('node:vm');
const { transformFileSync } = require('@babel/core');

function loadAndroidReleaseModule(name) {
  const filename = path.join(__dirname, name);
  const { code } = transformFileSync(filename, {
    caller: { name: 'metro', bundler: 'metro', platform: 'android', isDev: false },
  });
  // The phone has no access to the build machine's process.env.
  const exports = {};
  vm.runInNewContext(code, { exports, require }, { filename });
  return exports;
}

jest.mock('expo-constants', () => ({}));
jest.mock('@sentry/react-native', () => ({ init: jest.fn() }));

test('the Android release embeds the configured SQLite flag and Sentry DSN', () => {
  const dsn = 'https://example.invalid/123';
  const env = jest.replaceProperty(process, 'env', {
    ...process.env, EXPO_PUBLIC_OFFLINE_SQLITE: 'true', EXPO_PUBLIC_SENTRY_DSN: dsn,
  });
  try {
    expect(loadAndroidReleaseModule('featureFlags.ts').OFFLINE_SQLITE).toBe(true);
    expect(loadAndroidReleaseModule('sentry.ts').readSentryDsn()).toBe(dsn);
  } finally {
    env.restore();
  }
});

test('the Android release keeps the first-install SQLite rollout disabled when unset or explicitly false', () => {
  for (const value of [undefined, 'false', '0']) {
    const buildEnv = {...process.env};
    if (value === undefined) delete buildEnv.EXPO_PUBLIC_OFFLINE_SQLITE;
    else buildEnv.EXPO_PUBLIC_OFFLINE_SQLITE = value;
    const env = jest.replaceProperty(process, 'env', buildEnv);
    try {
      expect(loadAndroidReleaseModule('featureFlags.ts').OFFLINE_SQLITE).toBe(false);
    } finally { env.restore(); }
  }
});
