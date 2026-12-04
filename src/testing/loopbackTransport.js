// Native networking is replaced only at the transport boundary. The integration
// suite still runs the real Axios interceptors, queue and Express/Mongo routes.
import http from 'node:http';
import { URL } from 'node:url';

export function loopbackUrl(value) {
  const url = new URL(value);
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || url.username || url.password) {
    throw new Error('Driver integration tests allow loopback HTTP only.');
  }
  return url;
}

export function requestLoopback(value, { method = 'GET', headers = {}, body } = {}) {
  const url = loopbackUrl(value);
  return new Promise((resolve, reject) => {
    const request = http.request(url, { method, headers }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('error', reject);
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers,
        text: Buffer.concat(chunks).toString('utf8') }));
    });
    request.setTimeout(15000, () => request.destroy(new Error('Loopback fixture timed out.')));
    request.on('error', reject);
    if (body !== undefined) request.write(body);
    request.end();
  });
}

export async function loopbackAxiosAdapter(config) {
  const url = loopbackUrl(config.baseURL.replace(/\/$/, '') + '/' + config.url.replace(/^\//, ''));
  for (const [key, value] of Object.entries(config.params || {})) url.searchParams.set(key, String(value));
  const headers = Object.fromEntries(Object.entries(config.headers || {}).filter(([, value]) => value != null));
  let result;
  try { result = await requestLoopback(url.href, { method: config.method.toUpperCase(), headers, body: config.data }); }
  catch (error) { error.config = config; throw error; }
  const response = { data: result.text, status: result.status, headers: result.headers, config, statusText: String(result.status) };
  if (config.validateStatus && !config.validateStatus(result.status)) {
    throw Object.assign(new Error(`HTTP ${result.status}`), { config, response });
  }
  return response;
}

export async function loopbackPhotoUpload(value, file, options) {
  loopbackUrl(value);
  // This replaces only the native FileSystemUploadTask.start boundary. The
  // production File / UploadTask wrappers, cancellation and response handling
  // still run. The actual APK journey verifies native file reading/streaming.
  if (file?.uri !== 'file://synthetic/proof.jpg' || options.uploadType !== 1
      || options.fieldName !== 'image' || options.mimeType !== 'image/jpeg') {
    throw new Error('Unexpected native photo fixture.');
  }
  const boundary = 'matter-synthetic-native-photo';
  const chunks = [];
  for (const [name, part] of Object.entries(options.parameters || {})) {
    if (!['clientId', 'orderId'].includes(name) || typeof part !== 'string' || /[\r\n"]/.test(part)) {
      throw new Error('Unexpected native photo parameter.');
    }
    chunks.push(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"`);
    chunks.push(`\r\n\r\n${part}\r\n`);
  }
  chunks.push(`--${boundary}\r\nContent-Disposition: form-data; name="image"; filename="proof.jpg"\r\nContent-Type: image/jpeg\r\n\r\nsynthetic-private-jpeg-bytes\r\n`);
  chunks.push(`--${boundary}--\r\n`);
  const body = chunks.join('');
  const response = await requestLoopback(value, { method: options.httpMethod,
    headers: { ...options.headers, 'Content-Type': `multipart/form-data; boundary=${boundary}`, 'Content-Length': Buffer.byteLength(body) }, body });
  return { status: response.status, body: response.text, headers: response.headers };
}
