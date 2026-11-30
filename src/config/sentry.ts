import * as Sentry from '@sentry/react-native';
import Constants from 'expo-constants';

export function readSentryDsn(env: { EXPO_PUBLIC_SENTRY_DSN?: string } = readProcessEnv()): string {
  const fromEnv = env.EXPO_PUBLIC_SENTRY_DSN?.trim() ?? '';
  if (fromEnv) return fromEnv;
  const extra = Constants.expoConfig?.extra as { sentryDsn?: unknown } | undefined;
  return typeof extra?.sentryDsn === 'string' ? extra.sentryDsn.trim() : '';
}

function readProcessEnv(): { EXPO_PUBLIC_SENTRY_DSN?: string } {
  const proc = (globalThis as { process?: { env?: { EXPO_PUBLIC_SENTRY_DSN?: string } } }).process;
  return proc?.env ?? {};
}

export function initSentry(): boolean {
  const dsn = readSentryDsn();
  if (!dsn) return false;
  Sentry.init({
    dsn,
    tracesSampleRate: 0.1,
    enableNativeFramesTracking: true,
  });
  return true;
}
