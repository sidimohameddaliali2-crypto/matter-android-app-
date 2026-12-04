const STAGING_API = 'https://staging.matterapp.online/api';
module.exports = ({ config }, env = process.env) => {
  if (env.APP_ENV !== 'staging') return config;
  const apiUrlOverride = env.EXPO_PUBLIC_API_URL;
  if (apiUrlOverride && apiUrlOverride !== STAGING_API) {
    throw new Error('Staging builds require the exact staging API.');
  }
  const androidConfig = { ...config.android?.config };
  delete androidConfig.googleMaps;
  return {
    ...config,
    name: 'MATTER STAGING PR2+4',
    slug: 'matter-driver-pr2-pr4-staging',
    version: '1.0.9-staging.recovery.1',
    android: { ...config.android, package: 'com.matterapp.online.staging.pr2pr4', versionCode: 1002009, config: androidConfig },
    updates: { enabled: false },
    plugins: (config.plugins || []).filter(plugin => (Array.isArray(plugin) ? plugin[0] : plugin) !== '@sentry/react-native/expo'),
    extra: { apiUrl: STAGING_API, environment: 'staging', buildLabel: 'PR2 4e75417 / PR4 efea826 / GPS recovery + QR feedback 1' },
  };
};
