// Axios errors carry request headers and bodies. Only their diagnostic fields
// may reach console/Sentry breadcrumbs, in development as well as release.
const PRIVATE_KEYS = /^(authorization|proxyauthorization|cookie|setcookie|password|newpassword|oldpassword|confirmpassword|token|accesstoken|refreshtoken|sessiontoken|clientsecret|secret|config|request|headers)$/i;

function sanitize(value, seen = new WeakSet(), depth = 0) {
  if (!value || typeof value !== 'object') return value;
  if (seen.has(value)) return '[Circular]';
  if (depth >= 5) return '[Object]';
  seen.add(value);

  if (value instanceof Error || value.isAxiosError === true ||
      (typeof value.message === 'string' && typeof value.name === 'string' && value.name.endsWith('Error'))) {
    const diagnostic = {};
    for (const field of ['name', 'message', 'code']) {
      if (typeof value[field] === 'string') diagnostic[field] = value[field];
    }
    const status = value.response?.status ?? value.status;
    if (typeof status === 'number') diagnostic.status = status;
    return diagnostic;
  }

  if (Array.isArray(value)) return value.map(item => sanitize(item, seen, depth + 1));
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [
    key,
    PRIVATE_KEYS.test(key.replace(/[-_]/g, '')) ? '[REDACTED]' : sanitize(item, seen, depth + 1),
  ]));
}

const safeArgs = args => args.map(value => sanitize(value));

// Info/debug logs stay development-only; release errors keep useful diagnostics.
export const logger = {
  log: (...args) => {
    if (__DEV__) console.log(...safeArgs(args));
  },
  warn: (...args) => {
    if (__DEV__) console.warn(...safeArgs(args));
  },
  error: (...args) => {
    console.error(...safeArgs(args));
  },
};

export default logger;
