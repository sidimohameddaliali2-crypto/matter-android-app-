// A CI APK must never silently point at live driver data or replace the installed app.
module.exports = ({ config }) => {
  if (process.env.MATTER_TEST_BUILD !== '1') return config;
  const apiUrl = process.env.EXPO_PUBLIC_API_URL;
  let parsed;
  try { parsed = new URL(apiUrl); } catch { throw new Error('A dedicated test API URL is required.'); }
  if (parsed.hostname === 'matterapp.online' || parsed.hostname.endsWith('.matterapp.online')) {
    throw new Error('Test builds cannot connect to the live Matter API.');
  }
  return {
    ...config, name: 'Matter QA',
    android: { ...config.android, package: 'com.matterapp.online.qa' },
    plugins: config.plugins?.map(plugin => Array.isArray(plugin) && plugin[0] === 'expo-build-properties'
      ? [plugin[0], { ...plugin[1], android: { ...plugin[1]?.android, usesCleartextTraffic: parsed.protocol === 'http:' } }]
      : plugin),
    extra: { ...config.extra, apiUrl, testBuild: true },
  };
};
