import { AxiosError } from 'axios';
import logger from './logger';

describe('safe driver diagnostics', () => {
  let originalDev;
  beforeEach(() => {
    originalDev = global.__DEV__;
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    global.__DEV__ = originalDev;
    jest.restoreAllMocks();
  });

  function requestFailure() {
    return new AxiosError('Request failed with status code 503', 'ERR_BAD_RESPONSE', {
      headers: { Authorization: 'Bearer fixture-auth-secret' },
      data: JSON.stringify({ password: 'fixture-password-secret' }),
      sessionToken: 'fixture-session-secret',
    }, { responseText: 'fixture-request-secret' }, {
      status: 503, data: { token: 'fixture-response-secret' },
    });
  }

  test.each([false, true])('release/dev error logging excludes transport secrets (__DEV__=%s)', dev => {
    global.__DEV__ = dev;
    logger.error('Could not restore the session:', requestFailure());
    expect(console.error).toHaveBeenCalledWith('Could not restore the session:', {
      name: 'AxiosError', message: 'Request failed with status code 503', code: 'ERR_BAD_RESPONSE', status: 503,
    });
    expect(JSON.stringify(console.error.mock.calls)).not.toContain('fixture-');
  });

  test.each(['log', 'warn', 'error'])('every console path sanitizes nested errors and credential objects (%s)', method => {
    global.__DEV__ = true;
    const details = { failure: requestFailure(), session_token: 'fixture-nested-secret', count: 2 };
    details.again = details;
    logger[method]('Queue update', details);
    expect(console[method]).toHaveBeenCalledWith('Queue update', {
      failure: { name: 'AxiosError', message: 'Request failed with status code 503', code: 'ERR_BAD_RESPONSE', status: 503 },
      session_token: '[REDACTED]', count: 2, again: '[Circular]',
    });
    expect(JSON.stringify(console[method].mock.calls)).not.toContain('fixture-');
  });

  test('release keeps plain error messages but emits no debug output', () => {
    global.__DEV__ = false;
    logger.log('debug', requestFailure());
    logger.warn('warning', requestFailure());
    logger.error('Could not open local storage', new Error('Database is unavailable'));
    expect(console.log).not.toHaveBeenCalled();
    expect(console.warn).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalledWith('Could not open local storage', {
      name: 'Error', message: 'Database is unavailable',
    });
  });
});
