import NativeFormData from 'react-native/Libraries/Network/FormData';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { File, UploadType } from 'expo-file-system';
import NativeFileSystem from '../../node_modules/expo-file-system/build/ExpoFileSystem';
import { installFormDataPatch } from '../../node_modules/expo/src/winter/FormData';
import { convertFormDataAsync } from '../../node_modules/expo/src/winter/fetch/convertFormData';
import api from './api';
import { deliveryService } from './deliveryService';
import { isRetryableError, offlineSyncService as sync } from './offlineSyncService';

const uri = 'file:///data/user/0/com.matterapp.online.qa/files/delivery-photos/original-proof.jpg';
const originalPhoto = Object.freeze({ uri, clientId: 'original-photo-id', orderId: 'original-order',
  capture: Object.freeze({ actorId: 'original-driver', orderId: 'original-order', capturedAt: '2026-12-04T03:00:00.000Z' }) });
const successful = { status: 201, body: '{"url":"https://photos.example.invalid/original.jpg"}', headers: {} };
let nativeStart;
let nativeRelease;

beforeEach(async () => {
  await sync.configureAccount(null);
  await sync.adoptStorageAdapter(null);
  await AsyncStorage.clear();
  await sync.configureAccount('original-driver');
  api.defaults.baseURL = 'http://127.0.0.1:4011/api';
  nativeStart = jest.spyOn(NativeFileSystem.FileSystemUploadTask.prototype, 'start').mockResolvedValue(successful);
  nativeRelease = jest.spyOn(NativeFileSystem.FileSystemUploadTask.prototype, 'release');
});

afterEach(() => { jest.useRealTimers(); jest.restoreAllMocks(); });

test('the installed Expo multipart converter rejects the former React Native URI-only part', async () => {
  // Use the SDK implementation that is installed as global fetch on-device.
  // Replacing fetch in the HTTP bridge previously bypassed this incompatibility.
  const ExpoFormData = installFormDataPatch(NativeFormData);
  const body = new ExpoFormData();
  body.append('image', { uri: 'file:///private/original-proof.jpg', name: 'original-proof.jpg', type: 'image/jpeg' });
  body.append('clientId', 'original-client-id');
  await expect(convertFormDataAsync(body)).rejects.toThrow('Unsupported FormDataPart implementation');
});

test('the public SDK upload task sends the original private file and owner-scoped fields without JS byte copies', async () => {
  await AsyncStorage.setItem('token', 'newer-unrelated-session-token');
  const fetch = jest.spyOn(global, 'fetch').mockRejectedValue(new Error('Global fetch must not upload a URI part'));
  const bytes = jest.spyOn(File.prototype, 'bytes');
  const arrayBuffer = jest.spyOn(File.prototype, 'arrayBuffer');
  const remove = jest.spyOn(File.prototype, 'delete');
  const copy = jest.spyOn(File.prototype, 'copy');
  const before = JSON.stringify(originalPhoto);
  await expect(deliveryService.uploadPhoto(originalPhoto, 'captured-original-token')).resolves.toBe('https://photos.example.invalid/original.jpg');
  expect(nativeStart).toHaveBeenCalledTimes(1);
  const [url, file, options] = nativeStart.mock.calls[0];
  expect(file).toBeInstanceOf(File);
  expect(file.uri).toBe(uri);
  expect(url).toBe('http://127.0.0.1:4011/api/upload/delivery-photo');
  expect(options).toEqual({ httpMethod: 'POST', uploadType: UploadType.MULTIPART, fieldName: 'image', mimeType: 'image/jpeg',
    parameters: { clientId: originalPhoto.clientId, orderId: originalPhoto.orderId },
    headers: { Authorization: 'Bearer captured-original-token', Accept: 'application/json' }, sessionType: 'foreground' });
  expect(nativeRelease).toHaveBeenCalledTimes(1);
  for (const call of [fetch, bytes, arrayBuffer, remove, copy]) expect(call).not.toHaveBeenCalled();
  expect(JSON.stringify(originalPhoto)).toBe(before);
});

test.each([uri, 'content://synthetic-provider/original-proof.jpg'])('native upload retains an existing file URI: %s', async originalUri => {
  await deliveryService.uploadPhoto(originalUri, null);
  expect(nativeStart.mock.calls[0][1].uri).toBe(originalUri);
  expect(nativeStart.mock.calls[0][2].headers.Authorization).toBeUndefined();
  if (originalUri === uri) expect(nativeStart.mock.calls[0][2].parameters.clientId).toBe('legacy-proof:original-proof.jpg');
});

test('a legacy saved capture retains its original order and stable private filename identity', async () => {
  await deliveryService.uploadPhoto({ uri, capture: originalPhoto.capture }, 'captured-token');
  expect(nativeStart.mock.calls[0][2].parameters).toEqual({ clientId: 'legacy-proof:original-proof.jpg', orderId: 'original-order' });
});

test.each([400, 401, 403, 409, 429, 503])('native HTTP %s retains status, message and retry headers', async status => {
  nativeStart.mockResolvedValue({ status, body: '{"message":"Original evidence not yet confirmed"}', headers: { 'Retry-After': '17' } });
  const failure = await deliveryService.uploadPhoto(originalPhoto, 'token').catch(error => error);
  expect(failure).toMatchObject({ status, message: 'Original evidence not yet confirmed',
    response: { status, data: { message: 'Original evidence not yet confirmed' }, headers: { 'retry-after': '17' } } });
  expect(isRetryableError(failure)).toBe([429, 503].includes(status));
  expect(nativeRelease).toHaveBeenCalledTimes(1);
});

test.each(['', '{broken', '{"success":true}', '{"url":"  "}'])('a malformed success never acknowledges the photo: %s', async body => {
  nativeStart.mockResolvedValue({ status: 200, body, headers: {} });
  await expect(deliveryService.uploadPhoto(originalPhoto, 'token')).rejects.toMatchObject({ retryable: false });
  expect(nativeRelease).toHaveBeenCalledTimes(1);
});

test('native timeout cancels the actual SDK task and releases its native handle', async () => {
  jest.useFakeTimers();
  let rejectNative;
  nativeStart.mockImplementation(() => new Promise((_resolve, reject) => { rejectNative = reject; }));
  const cancel = jest.spyOn(NativeFileSystem.FileSystemUploadTask.prototype, 'cancel').mockImplementation(() => rejectNative(new Error('Native cancelled')));
  const result = deliveryService.uploadPhoto(originalPhoto, 'token');
  const rejected = expect(result).rejects.toThrow('Photo upload timed out');
  await jest.advanceTimersByTimeAsync(30_000);
  await rejected;
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(nativeRelease).toHaveBeenCalledTimes(1);
  expect(jest.getTimerCount()).toBe(0);
});

test.each(['File does not exist', 'Connection dropped'])('native failure "%s" preserves the queued proof and never completes the stop', async message => {
  await AsyncStorage.setItem('token', 'original-token');
  nativeStart.mockRejectedValue(new Error(message));
  const post = jest.spyOn(api, 'post');
  const queued = await sync.addToSyncQueue('original-order', 'completeDeliveryWithPhoto', {
    photo: originalPhoto, proof: { timestamp: originalPhoto.capture.capturedAt }, stopType: 'Delivery',
  });
  await sync.processSyncQueue();
  expect(await sync.getSyncQueue()).toEqual([expect.objectContaining({ id: queued.id, operationId: queued.operationId,
    timestamp: queued.timestamp, data: queued.data, status: 'failed', retryable: true, retries: 1 })]);
  expect(post).not.toHaveBeenCalled();
  expect(nativeRelease).toHaveBeenCalledTimes(1);
});

test('an account change during the actual SDK upload cannot complete another driver\'s stop or replace the original proof', async () => {
  await AsyncStorage.setItem('token', 'first-driver-token');
  let finishUpload;
  let uploadStarted;
  const started = new Promise(resolve => { uploadStarted = resolve; });
  nativeStart.mockImplementationOnce(() => new Promise(resolve => { finishUpload = resolve; uploadStarted(); }));
  const post = jest.spyOn(api, 'post').mockResolvedValue({ data: { success: true } });
  const queued = await sync.addToSyncQueue('original-order', 'completeDeliveryWithPhoto', {
    photo: originalPhoto, proof: { timestamp: originalPhoto.capture.capturedAt }, stopType: 'Delivery',
  });
  const processing = sync.processSyncQueue();
  await started;
  await sync.configureAccount('different-driver');
  await AsyncStorage.setItem('token', 'different-driver-token');
  finishUpload(successful);
  await processing;
  expect(await sync.getSyncQueue()).toEqual([]);
  expect(post).not.toHaveBeenCalled();
  await sync.configureAccount('original-driver');
  await AsyncStorage.setItem('token', 'original-driver-returned-token');
  expect(await sync.getSyncQueue()).toEqual([expect.objectContaining({ id: queued.id, operationId: queued.operationId,
    timestamp: queued.timestamp, data: queued.data, status: 'syncing' })]);
  await sync.processSyncQueue();
  expect(nativeStart.mock.calls.map(([, file, options]) => ({ uri: file.uri, clientId: options.parameters.clientId, orderId: options.parameters.orderId })))
    .toEqual(Array(2).fill({ uri, clientId: originalPhoto.clientId, orderId: originalPhoto.orderId }));
  expect(nativeStart.mock.calls.map(([, , options]) => options.headers.Authorization))
    .toEqual(['Bearer first-driver-token', 'Bearer original-driver-returned-token']);
  expect(post).toHaveBeenCalledTimes(1);
  expect(post.mock.calls[0][2].headers.Authorization).toBe('Bearer original-driver-returned-token');
  expect((await sync.getSyncQueue())[0]).toMatchObject({ id: queued.id, operationId: queued.operationId,
    timestamp: queued.timestamp, status: 'synced', data: { photo: originalPhoto, proof: queued.data.proof } });
  expect(nativeRelease).toHaveBeenCalledTimes(2);
});
