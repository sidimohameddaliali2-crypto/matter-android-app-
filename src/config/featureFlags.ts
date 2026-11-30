function readEnv(name: string): string | undefined {
  const proc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
  const value = proc?.env?.[name];
  return typeof value === 'string' ? value : undefined;
}

export function resolveFlag(raw: string | undefined, isDev: boolean, devDefault: boolean): boolean {
  if (raw === '1' || raw === 'true') return true;
  if (raw === '0' || raw === 'false') return false;
  return isDev ? devDefault : false;
}

function isDevBuild(): boolean {
  const dev = (globalThis as { __DEV__?: boolean }).__DEV__;
  return dev === true;
}

/** Legacy AsyncStorage queue moves into the SQLite outbox when this is on. */
export const OFFLINE_SQLITE = resolveFlag(readEnv('EXPO_PUBLIC_OFFLINE_SQLITE'), isDevBuild(), true);
