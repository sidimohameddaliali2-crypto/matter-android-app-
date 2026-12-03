import AsyncStorage from '@react-native-async-storage/async-storage';
import api from '../src/services/api';
let mockRequest, mockBaseURL;
jest.mock('axios', () => ({ create: options => {
  mockBaseURL = options.baseURL;
  return { defaults: options, interceptors: { request: { use: fn => { mockRequest = fn; } }, response: { use: () => {} } } };
} }));
jest.mock('expo-constants', () => ({ __esModule: true, default: { expoConfig: { extra: { environment: 'staging', apiUrl: 'https://matterapp.online/api' } } } }));
jest.mock('../src/utils/logger', () => ({ __esModule: true, default: { log: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
test('staging config overrides a production URL and rejects production before reading a token', async () => {
  expect(api.defaults.baseURL).toBe('https://staging.matterapp.online/api');
  AsyncStorage.getItem.mockClear();
  await expect(mockRequest({ baseURL: 'https://matterapp.online/api', url: '/auth/login', headers: {} })).rejects.toThrow('staging');
  expect(AsyncStorage.getItem).not.toHaveBeenCalled();
});
test('an absolute production request cannot bypass the staging base URL', async () => {
  await expect(mockRequest({ baseURL: mockBaseURL, url: 'https://matterapp.online/api/deliveries', headers: {} })).rejects.toThrow('staging');
});
