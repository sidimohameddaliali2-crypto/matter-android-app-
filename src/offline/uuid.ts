const HEX = '0123456789abcdef';

function randomBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  const cryptoApi = (globalThis as { crypto?: { getRandomValues?: (array: Uint8Array) => Uint8Array } }).crypto;
  if (typeof cryptoApi?.getRandomValues === 'function') {
    cryptoApi.getRandomValues(bytes);
    return bytes;
  }
  for (let i = 0; i < length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  return bytes;
}

export function rfc4122v4(bytes: Uint8Array = randomBytes(16)): string {
  const value = new Uint8Array(bytes);
  value[6] = (value[6] & 0x0f) | 0x40;
  value[8] = (value[8] & 0x3f) | 0x80;
  let hex = '';
  for (let i = 0; i < 16; i += 1) {
    hex += HEX[value[i] >> 4];
    hex += HEX[value[i] & 0x0f];
  }
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function createClientId(randomUUID?: (() => string) | null): string {
  if (typeof randomUUID === 'function') return randomUUID();
  try {
    const Crypto = require('expo-crypto') as { randomUUID?: () => string };
    if (typeof Crypto.randomUUID === 'function') return Crypto.randomUUID();
  } catch {
    // expo-crypto is optional here. The helper still returns an id the server can ignore.
  }
  return rfc4122v4();
}
