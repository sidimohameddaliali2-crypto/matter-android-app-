const { getSentryExpoConfig } = require('@sentry/react-native/metro');

// getSentryExpoConfig wraps expo/metro-config's getDefaultConfig and adds
// the annotation plugin Sentry needs to map a crash's minified stack frames
// back to real source lines.
const config = getSentryExpoConfig(__dirname);
// Keep local staging builds within the memory available on the test workstation.
if (process.env.APP_ENV === 'staging') config.maxWorkers = 2;

module.exports = config;
