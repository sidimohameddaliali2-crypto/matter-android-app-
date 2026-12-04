import React from 'react';
import { Provider } from 'react-redux';
import { configureStore } from '@reduxjs/toolkit';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react-native';
import { Alert } from 'react-native';
import api from '../src/services/api';
import * as Location from 'expo-location';
import * as FileSystem from 'expo-file-system/legacy';
import * as ImageManipulator from 'expo-image-manipulator';
import AsyncStorage from '@react-native-async-storage/async-storage';
import DeliveriesScreen from '../src/screens/DeliveriesScreen';
import DeliveryDetailsScreen from '../src/screens/DeliveryDetailsScreen';
import BagReturnScreen from '../src/screens/BagReturnScreen';
import QRScannerScreen from '../src/screens/QRScannerScreen';
import PendingHandovers from '../src/components/PendingHandovers';
import CameraScreen from '../src/screens/CameraScreen';
import LoginScreen from '../src/screens/LoginScreen';
import deliveriesReducer, { fetchDriverDeliveries } from '../src/store/deliveriesSlice';
import { driverService } from '../src/services/driverService';
import { deliveryService } from '../src/services/deliveryService';
import { bagService } from '../src/services/bagService';
import { offlineSyncService } from '../src/services/offlineSyncService';
import { createActionSyncScheduler } from '../src/services/actionSyncScheduler';
import { acceptProofPhoto, restoreProofPhoto } from '../src/services/photoStorage';
import { loadBagDraft } from '../src/services/bagReturnDraft';
import { createDeliveryStackNavigation } from './navigation-fixture';
jest.mock('@react-native-community/netinfo', () => ({ __esModule: true, default: { addEventListener: jest.fn(() => () => {}) } }));

jest.mock('@expo/vector-icons', () => ({ Ionicons: 'Ionicons' }));
jest.mock('@react-navigation/native', () => ({ useIsFocused: () => mockFocused, useFocusEffect: callback => require('react').useEffect(callback, []) }));
jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
jest.mock('../src/contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 'driver' }, driverProfile: { id: 'driver' }, login: mockLogin }) }));
jest.mock('../src/services/driverService', () => ({ driverService: { getTodayDeliveries: jest.fn() } }));
jest.mock('../src/services/deliveryService', () => ({ deliveryService: { getDelivery: jest.fn(), uploadPhoto: jest.fn(), completeDelivery: jest.fn(), updateDeliveryStatus: jest.fn() } }));
jest.mock('../src/services/bagService', () => ({ bagService: { returnBag: jest.fn(), pendingHandovers: jest.fn(), acceptHandover: jest.fn() } }));
jest.mock('../src/services/notificationService', () => ({ notificationService: { requestPermissions: jest.fn(), notifyNewDeliveries: jest.fn() } }));
jest.mock('../src/utils/logger', () => ({ __esModule: true, default: { log: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.mock('expo-camera', () => ({
  CameraView: require('react').forwardRef((props, ref) => {
    require('react').useImperativeHandle(ref, () => ({ takePictureAsync: mockTakePicture }));
    return require('react').createElement('CameraView', { ...props, testID: 'camera-preview' });
  }),
  useCameraPermissions: () => [mockPermission, mockRequestCameraPermission],
}));
jest.mock('expo-file-system/legacy', () => ({
  documentDirectory: 'file://documents/', makeDirectoryAsync: jest.fn(), copyAsync: jest.fn(),
  getInfoAsync: jest.fn(), deleteAsync: jest.fn().mockResolvedValue(),
}));
jest.mock('expo-location', () => ({ Accuracy: { Balanced: 3 }, getCurrentPositionAsync: jest.fn(), requestForegroundPermissionsAsync: jest.fn().mockResolvedValue({ status: 'denied' }) }));
jest.mock('expo-clipboard', () => ({ setStringAsync: jest.fn() }));
jest.mock('expo-media-library', () => ({ requestPermissionsAsync: jest.fn(), saveToLibraryAsync: jest.fn() }));
jest.mock('expo-image-manipulator', () => ({ manipulateAsync: jest.fn(), SaveFormat: { JPEG: 'jpeg' } }));

let mockFocused = true;
let mockPermission = { granted: true };
const mockRequestCameraPermission = jest.fn();
const mockLogin = jest.fn();
const mockTakePicture = jest.fn();
const today = new Date().toISOString();
const delivery = { _id: 'a', customer: { name: 'Test Customer', address: 'Test Street', phone: '12345' }, status: 'assigned', displayStatus: 'pending', scheduledTime: today };
let schedulers = [];
let mockAutoSyncEnabled = true;
function makeStore(options) {
  for (const scheduler of schedulers) scheduler.dispose();
  schedulers = [];
  const store = configureStore(options);
  if (!mockAutoSyncEnabled) return store;
  const scheduler = createActionSyncScheduler({
    appState: { currentState: 'active', addEventListener: () => ({ remove() {} }) },
    network: { addEventListener: () => () => {} },
    publish: payload => store.dispatch({ type: 'deliveries/queueReconciled', payload }),
  });
  schedulers.push(scheduler);
  return store;
}
const nav = () => ({ popTo: jest.fn(), navigate: jest.fn(), setParams: jest.fn(), goBack: jest.fn(), isFocused: () => true });
async function setup(component, data = [delivery]) {
  const initial = deliveriesReducer(undefined, { type: 'init' });
  const store = makeStore({ reducer: { deliveries: deliveriesReducer }, preloadedState: { deliveries: { ...initial, deliveries: data } } });
  await render(<Provider store={store}>{component}</Provider>);
  return store;
}
// New pickup submissions carry their draft action ID to the real v2 receipt.
const acceptedPickup = (_id, body) => Promise.resolve({ success: true, data: { delivery: {
  _id, status: 'collected', collectionDetails: { completionReceipt: { eventId: body.operationId, noBagsAvailable:false } },
} } });
const heldPickup = bagExceptions => (_id, body) => Promise.reject({ response: { status: 409, data: {
  collectionOpen: true, bagExceptions, data: { delivery: { _id, collectionDetails: { syncReview: { eventId: body.operationId } } } },
} } });
const submitPickup = async view => {
  const button = await view.findByText('Submit pickup');
  await fireEvent.press(button);
  const confirmation = Alert.alert.mock.calls.at(-1);
  expect(confirmation[0]).toBe('Confirm pickup?');
  const confirm = confirmation[2].find(action=>action.text==='Confirm pickup');
  await act(async()=>{await Promise.all([confirm.onPress(),confirm.onPress()]);});
};
beforeEach(async () => {
  mockFocused = true;
  mockAutoSyncEnabled = true;
  jest.clearAllMocks();
  for (const mock of [...Object.values(deliveryService), ...Object.values(bagService), ...Object.values(driverService)]) if (mock?.mockReset) mock.mockReset();
  await offlineSyncService.configureAccount(null);
  await AsyncStorage.clear();
  await offlineSyncService.configureAccount('driver');
  jest.spyOn(api, 'post').mockImplementation(async (url, body) => ({ data: await deliveryService.completeDelivery(url.split('/')[2], body) }));
  jest.spyOn(api, 'put').mockImplementation(async (url, body) => ({ data: await deliveryService.updateDeliveryStatus(url.split('/')[2], body.status, body.proof) }));
  jest.spyOn(api, 'patch').mockImplementation(async (url, body) => ({ data: url.endsWith('/status')
    ? await deliveryService.updateDeliveryStatus(url.split('/')[2], body.status, body.proof)
    : await bagService.returnBag(body.bagId, body.notes, body.photoUrl || null, { eventId: body.eventId, acquisition: body.acquisition }) }));
  driverService.getTodayDeliveries.mockResolvedValue([delivery]);
  deliveryService.getDelivery.mockResolvedValue(delivery);
  deliveryService.completeDelivery.mockResolvedValue({ success: true });
  deliveryService.updateDeliveryStatus.mockResolvedValue({ success: true });
  deliveryService.uploadPhoto.mockResolvedValue('https://test.invalid/photo.jpg');
  bagService.returnBag.mockResolvedValue({ success: true });
  mockPermission = { granted: true };
  mockRequestCameraPermission.mockReset().mockResolvedValue({ granted: false, canAskAgain: true });
  jest.spyOn(Alert, 'alert').mockImplementation(() => {});
});
afterEach(() => { for (const scheduler of schedulers) scheduler.dispose(); schedulers = []; jest.restoreAllMocks(); jest.useRealTimers(); });

test('delivery list loads and opens details', async () => {
  const n = nav();
  await setup(<DeliveriesScreen navigation={n} route={{ params: {} }} />);
  await waitFor(() => expect(driverService.getTodayDeliveries).toHaveBeenCalled());
  await fireEvent.press(screen.getByText('Test Customer'));
  expect(n.navigate).toHaveBeenCalledWith('DeliveryDetails', expect.objectContaining({ deliveryId: 'a' }));
});
test('search matches visible nested customer name', async () => {
  await setup(<DeliveriesScreen navigation={nav()} route={{ params: {} }} />);
  await waitFor(() => expect(driverService.getTodayDeliveries).toHaveBeenCalled());
  expect(screen.getByText('Test Customer')).toBeTruthy();
  await fireEvent.changeText(screen.getByPlaceholderText(/Search by name/), 'Test Customer');
  expect(screen.getByText('Test Customer')).toBeTruthy();
});
test('completed collection is removed from active collections', async () => {
  const task = { ...delivery, type: 'Collection', status: 'completed', displayStatus: 'delivered' };
  driverService.getTodayDeliveries.mockResolvedValue([task]);
  await setup(<DeliveriesScreen navigation={nav()} route={{ params: {} }} />, [task]);
  await waitFor(() => expect(driverService.getTodayDeliveries).toHaveBeenCalled());
  await fireEvent.press(screen.getByText(/^Collection/));
  expect(screen.queryByText('Test Customer')).toBeNull();
});
test('tomorrow is visible alongside today after UAE 14:00', async () => {
  jest.useFakeTimers().setSystemTime(new Date('2026-10-13T10:05:00Z'));
  const currentDelivery = { ...delivery, scheduledTime: new Date().toISOString() };
  const tomorrow = { ...delivery, _id: 'b', customer: { name: 'Tomorrow Customer' }, scheduledTime: new Date(Date.now() + 86400000).toISOString() };
  driverService.getTodayDeliveries.mockResolvedValue([currentDelivery, tomorrow]);
  await setup(<DeliveriesScreen navigation={nav()} route={{ params: {} }} />, [delivery, tomorrow]);
  await waitFor(() => expect(driverService.getTodayDeliveries).toHaveBeenCalled());
  expect(screen.getByText('Tomorrow Customer')).toBeTruthy();
});
test('replay updates local delivery status', async () => {
  await offlineSyncService.addToSyncQueue('a', 'completeDeliveryWithPhoto', { photo: { uri: 'file://a.jpg' }, proof: {} });
  // Replay uses api directly; spy only its operation to avoid external traffic.
  jest.spyOn(offlineSyncService, 'syncItem').mockImplementation(async item => offlineSyncService.updateSyncItemStatus(item.id, 'synced', null, { confirmedStatus: 'delivered' }));
  const s = await setup(<DeliveriesScreen navigation={nav()} route={{ params: {} }} />);
  await waitFor(() => expect(s.getState().deliveries.deliveries[0]?.displayStatus).toBe('delivered'));
  expect(s.getState().deliveries.deliveries[0].displayStatus).toBe('delivered');
  expect(screen.queryByText('Test Customer')).toBeNull();
});
test('delivery details start camera then QR scanner on photo return', async () => {
  const n = nav();
  const route = { params: { deliveryId: 'a', delivery } };
  const s = makeStore({ reducer: { deliveries: deliveriesReducer } });
  const { rerender } = await render(<Provider store={s}><DeliveryDetailsScreen navigation={n} route={route} /></Provider>);
  await waitFor(() => expect(deliveryService.getDelivery).toHaveBeenCalled());
  await fireEvent.press(screen.getAllByText('Complete Delivery').at(-1));
  expect(n.navigate).toHaveBeenCalledWith('Camera', { deliveryId: 'a', source: 'complete-delivery' });
  await rerender(<Provider store={s}><DeliveryDetailsScreen navigation={n} route={{ params: { ...route.params, capturedPhoto: { uri: 'file://a.jpg' }, photoSource: 'complete-delivery' } }} /></Provider>);
  expect(n.navigate).toHaveBeenCalledWith('QRScanner', { deliveryId: 'a', mode: 'delivery' });
});
test('scanned bag completes delivery with remote photo without reupload', async () => {
  await setup(<DeliveryDetailsScreen navigation={nav()} route={{ params: { deliveryId: 'a', delivery: { ...delivery, deliveryPhoto: 'https://test.invalid/photo.jpg' }, scannedBagId: 'BAG_0042' } }} />);
  await waitFor(() => expect(deliveryService.completeDelivery).toHaveBeenCalled());
  expect(deliveryService.uploadPhoto).not.toHaveBeenCalled();
  expect(deliveryService.completeDelivery).toHaveBeenCalledWith('a', expect.objectContaining({ bagId: 'BAG_0042', proof: expect.objectContaining({ images: ['https://test.invalid/photo.jpg'] }) }));
  expect(deliveryService.completeDelivery.mock.calls[0][1].proof).not.toHaveProperty('cameraBinding');
  expect(screen.getByText('Synced to ops')).toBeTruthy();
});
test('HTTP 400 displays rejection without claiming offline success', async () => {
  deliveryService.completeDelivery.mockRejectedValue({ response: { status: 400, data: { message: 'Invalid bag' } } });
  await setup(<DeliveryDetailsScreen navigation={nav()} route={{ params: { deliveryId: 'a', delivery: { ...delivery, deliveryPhoto: 'https://test.invalid/photo.jpg' }, scannedBagId: 'BAG_0042' } }} />);
  await waitFor(() => expect(screen.getByText('Needs attention')).toBeTruthy());
  expect(screen.getByText('Invalid bag')).toBeTruthy();
  expect(screen.queryByText('Saved on this phone. Waiting for server confirmation.')).toBeNull();
  expect((await offlineSyncService.getSyncQueue())[0]).toMatchObject({ status: 'failed', retryable: false });
});
test('storage failure displays error and does not claim offline success', async () => {
  deliveryService.uploadPhoto.mockRejectedValue(new Error('offline'));
  jest.spyOn(offlineSyncService, 'addToSyncQueue').mockRejectedValue(new Error('disk full'));
  await setup(<DeliveryDetailsScreen navigation={nav()} route={{ params: { deliveryId: 'a', delivery: { ...delivery, deliveryPhoto: { uri: 'file://a.jpg' } }, scannedBagId: 'BAG_0042' } }} />);
  await waitFor(() => expect(Alert.alert).toHaveBeenCalledWith('Delivery not saved', 'disk full'));
  expect(screen.queryByText('Saved on this phone. Waiting for server confirmation.')).toBeNull();
  expect(await offlineSyncService.getSyncQueue()).toHaveLength(0);
});
test('return bags: manual entry deduplicates and calls return API', async () => {
  await setup(<BagReturnScreen />);
  await act(async () => { await loadBagDraft(offlineSyncService.getAccountId()); });
  await waitFor(() => expect(screen.queryByText('Loading saved scans…')).toBeNull());
  await fireEvent.press(screen.getByText('Scan Bag QR Code'));
  await fireEvent.changeText(screen.getByPlaceholderText('Printed bag ID'), 'BAG_0042');
  await fireEvent.press(screen.getByText('Add Bag ID'));
  await waitFor(() => expect(screen.getByText('Bags to collect (1)')).toBeTruthy());
  await fireEvent.press(screen.getByText('Add Bag ID'));
  expect(Alert.alert).toHaveBeenCalledWith('Already Scanned', expect.any(String));
  await fireEvent.press(screen.getByText('Done Scanning'));
  await fireEvent.press(screen.getByText('Done - Return 1 Bag'));
  await waitFor(() => expect(bagService.returnBag).toHaveBeenCalledWith('BAG-0042', '', null, { eventId: expect.any(String), acquisition: { method: 'manual' } }));
});
test.each([
  ['denied', { granted: false, canAskAgain: false }],
  ['unavailable', null],
])('manual batch entry survives restart and server review with camera permission %s', async (_state, permission) => {
  mockPermission = permission;
  mockAutoSyncEnabled = false;
  await setup(<BagReturnScreen />);
  await act(async () => { await loadBagDraft(offlineSyncService.getAccountId()); });
  await waitFor(() => expect(screen.queryByText('Loading saved scans…')).toBeNull());
  await fireEvent.press(screen.getByText('Scan Bag QR Code'));
  expect(screen.queryByTestId('camera-preview')).toBeNull();
  await fireEvent.changeText(screen.getByPlaceholderText('Printed bag ID'), 'BAG_00523');
  await fireEvent.press(screen.getByText('Add Bag ID'));
  await waitFor(() => expect(screen.getByText('Bags to collect (1)')).toBeTruthy());
  const [entry] = await loadBagDraft(offlineSyncService.getAccountId());
  expect(entry).toMatchObject({ id: 'BAG-00523', eventId: expect.any(String), occurredAt: expect.any(String), occurredAtSource: 'manual_entry' });
  expect(entry.acquisition).toEqual({ method: 'manual' });
  expect(await offlineSyncService.getSyncQueue()).toEqual([]);
  await screen.unmount();

  const store = await setup(<BagReturnScreen />);
  await act(async () => { await loadBagDraft(offlineSyncService.getAccountId()); });
  await waitFor(() => expect(screen.getByText('Bags to collect (1)')).toBeTruthy());
  expect(await loadBagDraft(offlineSyncService.getAccountId())).toEqual([entry]);
  expect(screen.queryByTestId('camera-preview')).toBeNull();
  await act(async () => { await fireEvent.press(screen.getByText('Done - Return 1 Bag')); });
  const [queued] = await offlineSyncService.getSyncQueue();
  expect(queued).toMatchObject({ action: 'returnBag', deliveryId: 'BAG-00523', status: 'pending', data: {
    bagId: 'BAG-00523', eventId: entry.eventId, occurredAt: entry.occurredAt, occurredAtSource: 'manual_entry', acquisition: { method: 'manual' },
  } });
  expect(bagService.returnBag).not.toHaveBeenCalled();
  expect(await loadBagDraft(offlineSyncService.getAccountId())).toEqual([]);

  bagService.returnBag.mockRejectedValue({ response: { status: 409, data: { bagExceptions: [{ subjectKey: 'return:manual-label' }] } } });
  await act(async () => { await store.dispatch(require('../src/store/deliveriesSlice').processSyncQueue()).unwrap(); });
  await waitFor(() => expect(screen.getByText('Some bags need review. Their evidence is saved.')).toBeTruthy());
  expect((await offlineSyncService.getSyncQueue())[0]).toMatchObject({
    status: 'needs_review', collectionOpen: false, data: queued.data,
  });
});

test('batch scanner releases the camera on blur and ignores late camera callbacks', async () => {
  mockAutoSyncEnabled = false;
  const store = await setup(<BagReturnScreen />);
  expect(screen.queryByTestId('camera-preview')).toBeNull();
  await act(async () => { await loadBagDraft(offlineSyncService.getAccountId()); });
  await waitFor(() => expect(screen.queryByText('Loading saved scans…')).toBeNull());
  await fireEvent.press(screen.getByText('Scan Bag QR Code'));
  const lateScan = screen.getByTestId('camera-preview').props.onBarcodeScanned;
  await fireEvent.changeText(screen.getByPlaceholderText('Printed bag ID'), 'BAG_0042');
  await fireEvent.press(screen.getByText('Add Bag ID'));
  await waitFor(() => expect(screen.getByText('Bags to collect (1)')).toBeTruthy());
  const draft = await loadBagDraft(offlineSyncService.getAccountId());
  mockFocused = false;
  await screen.rerender(<Provider store={store}><BagReturnScreen /></Provider>);
  expect(screen.queryByTestId('camera-preview')).toBeNull();
  await act(async () => { lateScan({ data: 'BAG_00523' }); });
  expect(await loadBagDraft(offlineSyncService.getAccountId())).toEqual(draft);
});

test.each(['batch', 'delivery'])('native camera failure keeps manual entry available in the %s scanner', async mode => {
  mockAutoSyncEnabled = false;
  if (mode === 'batch') {
    await setup(<BagReturnScreen />);
    await act(async () => { await loadBagDraft(offlineSyncService.getAccountId()); });
    await waitFor(() => expect(screen.queryByText('Loading saved scans…')).toBeNull());
    await fireEvent.press(screen.getByText('Scan Bag QR Code'));
  } else {
    await setup(<QRScannerScreen navigation={nav()} route={{ params: { mode: 'delivery', deliveryId: 'a' } }} />);
  }
  await fireEvent(screen.getByTestId('camera-preview'), 'mountError', { message: 'Camera unavailable' });
  expect(screen.queryByTestId('camera-preview')).toBeNull();
  expect(screen.getByText('Camera unavailable. You can enter the printed bag ID below.')).toBeTruthy();
  expect(screen.getByPlaceholderText('Printed bag ID').props.editable).not.toBe(false);
});

test.each(['batch', 'delivery'])('the %s scanner asks once automatically after permission is denied and allows explicit retry', async mode => {
  mockPermission = { granted: false, canAskAgain: true, status: 'undetermined' };
  mockAutoSyncEnabled = false;
  const navigation = nav();
  const component = () => mode === 'batch' ? <BagReturnScreen />
    : <QRScannerScreen navigation={navigation} route={{ params: { mode: 'delivery', deliveryId: 'a' } }} />;
  const store = await setup(component());
  if (mode === 'batch') {
    await act(async () => { await loadBagDraft(offlineSyncService.getAccountId()); });
    await fireEvent.press(screen.getByText('Scan Bag QR Code'));
  }
  await act(async () => {});
  expect(mockRequestCameraPermission).toHaveBeenCalledTimes(1);
  mockPermission = { granted: false, canAskAgain: true, status: 'denied' };
  await screen.rerender(<Provider store={store}>{component()}</Provider>);
  expect(mockRequestCameraPermission).toHaveBeenCalledTimes(1);
  expect(screen.queryByTestId('camera-preview')).toBeNull();
  expect(screen.getByPlaceholderText('Printed bag ID')).toBeTruthy();
  await act(async () => { await fireEvent.press(screen.getByText('Grant Permission')); });
  expect(mockRequestCameraPermission).toHaveBeenCalledTimes(2);
});

test('a queued manual return releases the camera while its confirmation alert waits for acknowledgement', async () => {
  mockAutoSyncEnabled = false;
  jest.useFakeTimers();
  await setup(<QRScannerScreen navigation={nav()} route={{ params: { mode: 'return' } }} />);
  expect(screen.queryByTestId('camera-preview')).toBeTruthy();
  await fireEvent.changeText(screen.getByPlaceholderText('Printed bag ID'), 'BAG-00523');
  await fireEvent.press(screen.getByText('Submit Code'));
  await waitFor(() => expect(screen.getByText('Bag collection saved on this phone. Waiting for server confirmation.')).toBeTruthy());
  expect(screen.queryByTestId('camera-preview')).toBeNull();
  await act(() => jest.advanceTimersByTime(1500));
  expect(Alert.alert).toHaveBeenCalledWith('Bag collection', 'Bag collection saved on this phone. Waiting for server confirmation.', expect.any(Array));
  await act(() => jest.advanceTimersByTime(60000));
  expect(screen.queryByTestId('camera-preview')).toBeNull();
  expect(bagService.returnBag).not.toHaveBeenCalled();
  expect((await offlineSyncService.getSyncQueue())[0]).toMatchObject({ action: 'returnBag', status: 'pending', data: { acquisition: { method: 'manual' } } });
});

test('return bags: a QR held in view adds one bag silently and scanning can continue', async () => {
  jest.useFakeTimers().setSystemTime(new Date(today));
  await setup(<BagReturnScreen />);
  await act(async () => { await loadBagDraft(offlineSyncService.getAccountId()); });
  await waitFor(() => expect(screen.queryByText('Loading saved scans…')).toBeNull());
  await fireEvent.press(screen.getByText('Scan Bag QR Code'));
  const scan = async data => await fireEvent(screen.getByTestId('camera-preview'), 'barcodeScanned', { type: 'qr', data });

  await scan('BAG_0042');
  await waitFor(() => expect(screen.getByText('Bags to collect (1)')).toBeTruthy());
  for (const read of ['BAG_0042', 'BAG-0042', 'BAG_0042']) {
    await act(() => jest.advanceTimersByTime(1000));
    await scan(read);
  }
  expect(Alert.alert).not.toHaveBeenCalled();
  await act(() => jest.advanceTimersByTime(1000));
  await scan('BAG_0043');
  await waitFor(() => expect(screen.getByText('Bags to collect (2)')).toBeTruthy());
  await fireEvent.press(screen.getByText('Done Scanning'));
  expect(screen.getByText('Bags to collect (2)')).toBeTruthy();
  expect(screen.getAllByText('BAG-0042')).toHaveLength(1);
  expect(screen.getAllByText('BAG-0043')).toHaveLength(1);
});
test('scanner confirms scan without claiming completion', async () => {
  jest.useFakeTimers();
  const n = nav();
  await setup(<QRScannerScreen navigation={n} route={{ params: { mode: 'delivery', deliveryId: 'a' } }} />);
  await fireEvent.changeText(screen.getByPlaceholderText('Printed bag ID'), 'BAG-0042');
  await fireEvent.press(screen.getByText('Submit Code'));
  expect(screen.queryByText('Delivery completed successfully')).toBeNull();
  expect(screen.getByText('Bag ID entered manually. Submitting delivery proof next.')).toBeTruthy();
  expect(deliveryService.completeDelivery).not.toHaveBeenCalled();
  await act(() => jest.advanceTimersByTime(1500));
  expect(n.popTo).toHaveBeenCalledWith('DeliveryDetails', { deliveryId: 'a', scannedBagId: 'BAG_0042', acquisition: { method: 'manual' }, qrSkipped: false }, { merge: true });
});
test('camera handles denied permission', async () => {
  mockPermission = { granted: false, canAskAgain: false };
  await setup(<CameraScreen navigation={nav()} route={{ params: {} }} />);
  expect(screen.getByText('We need your permission to use the camera')).toBeTruthy();
});
test('login prevents empty credentials', async () => {
  await setup(<LoginScreen />);
  await fireEvent.press(screen.getByText('Sign in'));
  expect(Alert.alert).toHaveBeenCalledWith('Error', 'Please enter both email and password');
  expect(mockLogin).not.toHaveBeenCalled();
});
test('photo upload failure saves full completion for replay', async () => {
  deliveryService.uploadPhoto.mockRejectedValue(new Error('offline'));
  await setup(<DeliveryDetailsScreen navigation={nav()} route={{ params: { deliveryId: 'a', delivery: { ...delivery, deliveryPhoto: { uri: 'file://a.jpg' } }, scannedBagId: 'BAG_0042' } }} />);
  await waitFor(() => expect(screen.getByText('Saved on this phone. Waiting for server confirmation.')).toBeTruthy());
  expect((await offlineSyncService.getSyncQueue())[0]).toEqual(expect.objectContaining({ deliveryId: 'a', action: 'completeDeliveryWithPhoto', data: expect.objectContaining({ photo: { uri: 'file://a.jpg' }, bagId: 'BAG_0042' }) }));
});
test('report failed stop sends reason and displays confirmation', async () => {
  await setup(<DeliveryDetailsScreen navigation={nav()} route={{ params: { deliveryId: 'a', delivery } }} />);
  await waitFor(() => expect(deliveryService.getDelivery).toHaveBeenCalled());
  await waitFor(() => expect(screen.getByText("Can't deliver? Report an issue")).toBeTruthy());
  await fireEvent.press(screen.getByText("Can't deliver? Report an issue"));
  await fireEvent.press(screen.getByText('Wrong location'));
  await fireEvent.changeText(screen.getByPlaceholderText('Anything ops should know'), 'incorrect address');
  await fireEvent.press(screen.getByText('Report failed stop'));
  await waitFor(() => expect(screen.getByText('Reported failed')).toBeTruthy());
  expect(deliveryService.updateDeliveryStatus).toHaveBeenCalledWith('a', 'cancelled', expect.objectContaining({ failReason: 'location', note: 'incorrect address' }));
});
test('failed stop retry changes status to pending', async () => {
  const failed = { ...delivery, status: 'cancelled', displayStatus: 'cancelled' };
  deliveryService.getDelivery.mockResolvedValue(failed);
  await setup(<DeliveryDetailsScreen navigation={nav()} route={{ params: { deliveryId: 'a', delivery: failed } }} />);
  await waitFor(() => expect(deliveryService.getDelivery).toHaveBeenCalled());
  await fireEvent.press(screen.getByText('Retry this stop'));
  await waitFor(() => expect(deliveryService.updateDeliveryStatus).toHaveBeenCalledWith('a', 'pending', undefined));
  expect(screen.getAllByText('Complete Delivery').length).toBeGreaterThan(0);
});
test('offline bag return removes saved item and does not offer duplicate retry', async () => {
  bagService.returnBag.mockRejectedValue(new Error('offline'));
  await setup(<BagReturnScreen />);
  await act(async () => { await loadBagDraft(offlineSyncService.getAccountId()); });
  await waitFor(() => expect(screen.queryByText('Loading saved scans…')).toBeNull());
  await fireEvent.press(screen.getByText('Scan Bag QR Code'));
  await fireEvent.changeText(screen.getByPlaceholderText('Printed bag ID'), 'BAG_0042');
  await fireEvent.press(screen.getByText('Add Bag ID'));
  await waitFor(() => expect(screen.getByText('Bags to collect (1)')).toBeTruthy());
  await fireEvent.press(screen.getByText('Done Scanning'));
  await fireEvent.press(screen.getByText('Done - Return 1 Bag'));
  await waitFor(() => expect(Alert.alert).toHaveBeenCalledWith('Saved on this phone', expect.any(String)));
  expect(screen.queryByText('BAG-0042')).toBeNull();
  expect(await offlineSyncService.getSyncQueue()).toHaveLength(1);
});

test('failed list fetch still attempts saved delivery replay', async () => {
  driverService.getTodayDeliveries.mockRejectedValue(new Error('list unavailable'));
  await offlineSyncService.addToSyncQueue('a', 'completeDelivery', {});
  const replay = jest.spyOn(offlineSyncService, 'syncItem').mockImplementation(async item => offlineSyncService.updateSyncItemStatus(item.id, 'synced', null, { confirmedStatus: 'delivered' }));
  await setup(<DeliveriesScreen navigation={nav()} route={{ params: {} }} />);
  await waitFor(() => expect(replay).toHaveBeenCalled());
});
test('rejected failed-stop report does not show a success confirmation', async () => {
  deliveryService.updateDeliveryStatus.mockRejectedValue({ response: { status: 400, data: { message: 'Report rejected' } } });
  await setup(<DeliveryDetailsScreen navigation={nav()} route={{ params: { deliveryId: 'a', delivery } }} />);
  await waitFor(() => expect(screen.getByText("Can't deliver? Report an issue")).toBeTruthy());
  await fireEvent.press(screen.getByText("Can't deliver? Report an issue"));
  await fireEvent.press(screen.getByText('Wrong location'));
  await fireEvent.press(screen.getByText('Report failed stop'));
  await waitFor(() => expect(screen.getByText('Needs attention')).toBeTruthy());
  expect(screen.getByText('Report rejected')).toBeTruthy();
  expect(screen.queryByText('Reported failed')).toBeNull();
});
test('rejected retry leaves the delivery failed', async () => {
  const failed = { ...delivery, status: 'cancelled', displayStatus: 'cancelled' };
  deliveryService.getDelivery.mockResolvedValue(failed);
  deliveryService.updateDeliveryStatus.mockRejectedValue({ response: { status: 400, data: { message: 'Retry rejected' } } });
  await setup(<DeliveryDetailsScreen navigation={nav()} route={{ params: { deliveryId: 'a', delivery: failed } }} />);
  await fireEvent.press(screen.getByText('Retry this stop'));
  await waitFor(() => expect(deliveryService.updateDeliveryStatus).toHaveBeenCalled());
  await waitFor(() => expect(screen.getByText('Retry this stop')).toBeTruthy());
  expect((await offlineSyncService.getSyncQueue())[0]).toMatchObject({ status: 'failed', retryable: false });
  expect(screen.getByText('Retry this stop')).toBeTruthy();
});


test('scanner releases camera and cancels pending navigation on blur', async () => {
  jest.useFakeTimers();
  const n = nav();
  const store = makeStore({ reducer: { deliveries: deliveriesReducer } });
  const component = () => <Provider store={store}><QRScannerScreen navigation={n} route={{ params: { mode: 'delivery', deliveryId: 'a' } }} /></Provider>;
  const view = await render(component());
  await fireEvent.changeText(view.getByPlaceholderText('Printed bag ID'), 'BAG-0042');
  await fireEvent.press(view.getByText('Submit Code'));
  mockFocused = false;
  await view.rerender(component());
  expect(view.queryByTestId('camera-preview')).toBeNull();
  await act(() => jest.advanceTimersByTime(1500));
  expect(n.navigate).not.toHaveBeenCalled();
});

const exampleActor = 'a'.repeat(24);
const exampleOrder = 'b'.repeat(24);

test.each([
  ['completeDelivery', 'pending', { scannedBagId: 'BAG_0042' }],
  ['completeDeliveryWithPhoto', 'pending', { qrSkipped: true }],
  ['completeDelivery', 'syncing', { qrSkipped: true }],
  ['completeDeliveryWithPhoto', 'failed', { scannedBagId: 'BAG_0042' }],
])('a stale detail refresh and returned scanner cannot replace %s in %s state', async (action, status, returned) => {
  mockAutoSyncEnabled = false;
  await offlineSyncService.configureAccount(exampleActor);
  const cached = { ...delivery, _id: exampleOrder, status: 'delivered', displayStatus: 'delivered' };
  const item = await offlineSyncService.addToSyncQueue(exampleOrder, action, { photo: { uri: 'file://documents/saved.jpg' }, proof: {} });
  await offlineSyncService.updateSyncItemStatus(item.id, status, null, { retryable: true });
  deliveryService.getDelivery.mockResolvedValue({ ...cached, status: 'assigned', displayStatus: 'pending' });
  const n = nav();
  await setup(<DeliveryDetailsScreen navigation={n} route={{ params: { deliveryId: exampleOrder, delivery: cached, ...returned } }} />);
  await waitFor(() => expect(screen.getByText('Saved on this phone. Waiting for server confirmation.')).toBeTruthy());
  expect(screen.queryByText('Complete Delivery')).toBeNull();
  expect(n.navigate).not.toHaveBeenCalled();
  expect(deliveryService.completeDelivery).not.toHaveBeenCalled();
});

test('a permanently rejected completion leaves the assigned stop open for correction', async () => {
  await offlineSyncService.configureAccount(exampleActor);
  const cached = { ...delivery, _id: exampleOrder };
  const item = await offlineSyncService.addToSyncQueue(exampleOrder, 'completeDelivery', { proof: {} });
  await offlineSyncService.updateSyncItemStatus(item.id, 'failed', 'Invalid bag', { retryable: false });
  deliveryService.getDelivery.mockResolvedValue(cached);
  const n = nav();
  await setup(<DeliveryDetailsScreen navigation={n} route={{ params: { deliveryId: exampleOrder, delivery: cached } }} />);
  await waitFor(() => expect(screen.getByText('Take photo first, then QR scanner opens automatically')).toBeTruthy());
  await fireEvent.press(screen.getAllByText('Complete Delivery').at(-1));
  expect(n.navigate).toHaveBeenCalledWith('Camera', { deliveryId: exampleOrder, source: 'complete-delivery' });
});

test.each(['cached', 'fetched'])('a restored QR uses the %s server proof even when the detail refresh is slow', async source => {
  await offlineSyncService.configureAccount(exampleActor);
  const remote = 'https://example.invalid/earlier.jpg';
  const proof = { photoUrl: remote, images: [remote] };
  const cached = { ...delivery, _id: exampleOrder, ...(source === 'cached' && { proof }) };
  let finish;
  deliveryService.getDelivery.mockReturnValue(new Promise(resolve => { finish = resolve; }));
  const n = nav();
  await setup(<DeliveryDetailsScreen navigation={n} route={{ params: { deliveryId: exampleOrder, delivery: cached, scannedBagId: 'BAG_0042' } }} />);
  await waitFor(() => expect(screen.queryByText('Checking for a saved photo')).toBeNull());
  if (source === 'fetched') expect(n.setParams).not.toHaveBeenCalledWith({ scannedBagId: undefined });
  await act(async () => finish({ ...cached, proof }));
  await waitFor(() => expect(deliveryService.completeDelivery).toHaveBeenCalledWith(exampleOrder, expect.objectContaining({ photoUrl: remote })));
  expect(n.navigate).not.toHaveBeenCalled();
  expect(deliveryService.uploadPhoto).not.toHaveBeenCalled();
});

test('Use Photo survives leaving QR and restarting, and the original driver can finish with the same evidence', async () => {
  const shutter = Date.parse('2026-11-29T08:30:22Z');
  const wallClock = jest.spyOn(Date, 'now').mockReturnValue(shutter);
  const files = new Set(['file://raw.jpg', 'file://resized.jpg']);
  FileSystem.copyAsync.mockImplementation(async ({ to }) => { files.add(to); });
  FileSystem.getInfoAsync.mockImplementation(async uri => ({ exists: files.has(uri), size: files.has(uri) ? 1000 : 0 }));
  FileSystem.deleteAsync.mockImplementation(async uri => { files.delete(uri); });
  mockTakePicture.mockResolvedValue({ uri: 'file://raw.jpg', width: 800, exif: {
    DateTimeOriginal: '2026:11:29 08:30:22', OffsetTimeOriginal: '+00:00',
  } });
  ImageManipulator.manipulateAsync.mockResolvedValue({ uri: 'file://resized.jpg' });
  Location.requestForegroundPermissionsAsync.mockResolvedValueOnce({ status: 'granted' });
  Location.getCurrentPositionAsync.mockResolvedValueOnce({ timestamp: shutter, coords: { latitude: 10, longitude: -11, accuracy: 5 } });
  await offlineSyncService.configureAccount(exampleActor);
  const cameraNav = nav();
  const camera = await render(<CameraScreen navigation={cameraNav} route={{ params: { deliveryId: exampleOrder, source: 'complete-delivery' } }} />);
  await fireEvent(camera.getByTestId('camera-preview'), 'cameraReady');
  await fireEvent.press(camera.getByLabelText('Take delivery photo'));
  await waitFor(() => expect(camera.getByText('Use Photo')).toBeTruthy());
  await act(async () => await fireEvent.press(camera.getByText('Use Photo')));
  const accepted = cameraNav.popTo.mock.calls[0][1];
  expect(files.has(accepted.capturedPhoto.uri)).toBe(true);
  await camera.unmount();
  wallClock.mockRestore();

  const order = { ...delivery, _id: exampleOrder };
  deliveryService.getDelivery.mockResolvedValue(order);
  const open = async (navigation, extra = {}) => {
    const store = makeStore({ reducer: { deliveries: deliveriesReducer } });
    const detail = params => <Provider store={store}><DeliveryDetailsScreen navigation={navigation}
      route={{ params: { deliveryId: exampleOrder, delivery: order, ...params } }} /></Provider>;
    const view = await render(detail(extra));
    return { ...view, scan: async () => await view.rerender(detail({ scannedBagId: 'BAG_0042' })) };
  };
  const initialNav = nav();
  const initial = await open(initialNav, accepted);
  await waitFor(() => expect(initialNav.navigate).toHaveBeenCalledWith('QRScanner', expect.anything()));
  await initial.unmount();
  expect(deliveryService.uploadPhoto).not.toHaveBeenCalled();

  // Restart with fresh navigation, component and Redux state. Only native storage survives.
  await offlineSyncService.configureAccount('c'.repeat(24));
  const otherNav = nav();
  const other = await open(otherNav);
  await waitFor(() => expect(other.getByText('Take photo first, then QR scanner opens automatically')).toBeTruthy());
  await fireEvent.press(other.getAllByText('Complete Delivery').at(-1));
  expect(otherNav.navigate).toHaveBeenCalledWith('Camera', expect.anything());
  await other.unmount();

  await offlineSyncService.configureAccount(exampleActor);
  const reopenedNav = nav();
  const reopened = await open(reopenedNav);
  await waitFor(() => expect(reopened.getByText('Continue to QR scan and submit delivery proof')).toBeTruthy());
  await fireEvent.press(reopened.getAllByText('Complete Delivery').at(-1));
  expect(reopenedNav.navigate).toHaveBeenCalledWith('QRScanner', { deliveryId: exampleOrder, mode: 'delivery' });
  await reopened.scan();
  await waitFor(() => expect(reopened.getByText('Synced to ops')).toBeTruthy());
  expect(deliveryService.uploadPhoto).toHaveBeenCalledWith(expect.objectContaining({ uri: accepted.capturedPhoto.uri, clientId: accepted.capturedPhoto.clientId, orderId: exampleOrder }), null);
  expect(deliveryService.completeDelivery.mock.calls[0][1].proof).toMatchObject(accepted.capturedPhoto.capture.evidence);
  expect(Location.getCurrentPositionAsync).toHaveBeenCalledTimes(1);
  expect(files.has(accepted.capturedPhoto.uri)).toBe(false);
});
async function confirmCameraPhoto(failure, includeFix = true, scannerResult = { scannedBagId: 'BAG_0042' }) {
  await offlineSyncService.configureAccount(exampleActor);
  const capturedAt = new Date(Date.now() - 10000).toISOString();
  const evidence = { cameraBinding: { orderId: exampleOrder, actorId: exampleActor, capturedAt },
    photoSource: 'camera', photoCapturedAt: capturedAt, location: { lat: 10, lng: -11 },
    handsetFix: { version: 1, observedAt: capturedAt, accuracyMetres: 7.5 } };
  if (!includeFix) { delete evidence.handsetFix; delete evidence.location; }
  const asset = { uri: 'file://documents/synthetic.jpg', capture: { orderId: exampleOrder, actorId: exampleActor,
    session: offlineSyncService.getSessionGeneration(), evidence } };
  const cached = { ...delivery, _id: exampleOrder };
  // A background detail request can finish after the selected local photo.
  let finish;
  deliveryService.getDelivery.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  if (failure === 'upload') deliveryService.uploadPhoto.mockRejectedValueOnce(new Error('offline'));
  if (failure === 'post') deliveryService.completeDelivery.mockRejectedValueOnce(new Error('offline'));
  const n = nav();
  const params = { deliveryId: exampleOrder, delivery: cached };
  const store = makeStore({ reducer: { deliveries: deliveriesReducer } });
  const detail = extra => <Provider store={store}><DeliveryDetailsScreen navigation={n} route={{ params: { ...params, ...extra } }} /></Provider>;
  const view = await render(detail({}));
  await view.rerender(detail({ capturedPhoto: asset, photoSource: 'complete-delivery' }));
  await waitFor(() => expect(n.navigate).toHaveBeenCalledWith('QRScanner', expect.anything()));
  await act(async () => finish({ ...cached, deliveryPhoto: 'https://example.invalid/older.jpg' }));
  await view.rerender(detail(scannerResult));
  await waitFor(() => expect(deliveryService.uploadPhoto).toHaveBeenCalled());
  return { evidence, asset, view, detail, store, n };
}

test('fresh camera completion sends the selected photo and provider fix through the live thunk', async () => {
  const { evidence, asset } = await confirmCameraPhoto();
  await waitFor(() => expect(deliveryService.completeDelivery).toHaveBeenCalled());
  const [order, request] = deliveryService.completeDelivery.mock.calls[0];
  expect(order).toBe(exampleOrder);
  expect(deliveryService.uploadPhoto.mock.calls[0][0].uri).toBe(asset.uri);
  expect(request.proof).toMatchObject({ ...evidence, images: [request.photoUrl], photoUrl: request.photoUrl });
  expect(request.location).toEqual(evidence.location);
  expect(Location.requestForegroundPermissionsAsync).not.toHaveBeenCalled();
});

test.each(['upload', 'post'])('offline %s retry preserves the durable proof, original clocks and selected image', async failure => {
  const { evidence, asset } = await confirmCameraPhoto(failure);
  await waitFor(() => expect(screen.getByText('Saved on this phone. Waiting for server confirmation.')).toBeTruthy());
  const [queued] = await offlineSyncService.getSyncQueue();
  expect(queued.action).toBe('completeDeliveryWithPhoto');
  expect(queued.data.photo.uri).toBe(asset.uri);
  if (failure === 'post') expect(queued.data.photoUrl).toBe('https://test.invalid/photo.jpg');
  expect(queued.data.proof).toMatchObject(evidence);
  expect(queued.data.location).toEqual(evidence.location);
  const originalSubmission = queued.data.proof.timestamp;
  await offlineSyncService.configureAccount('c'.repeat(24));
  expect(await offlineSyncService.getSyncQueue()).toEqual([]);
  await offlineSyncService.configureAccount(exampleActor);
  for (const scheduler of schedulers) scheduler.dispose(); schedulers = [];
  const post = jest.spyOn(api, 'post').mockReset().mockRejectedValueOnce(new Error('still offline')).mockResolvedValue({ data: {} });
  await offlineSyncService.processSyncQueue();
  await offlineSyncService.processSyncQueue();
  expect(post).toHaveBeenCalledTimes(2);
  const [route, payload] = post.mock.calls[0];
  expect(route).toBe('/deliveries/' + exampleOrder + '/complete');
  expect(payload.proof).toMatchObject({ ...evidence, timestamp: originalSubmission, photoUrl: payload.photoUrl, images: [payload.photoUrl] });
  expect(payload.location).toEqual(evidence.location);
  expect(post.mock.calls[1][1]).toEqual(payload);
  expect(deliveryService.uploadPhoto).toHaveBeenCalledTimes(failure === 'upload' ? 2 : 1);
  expect((await offlineSyncService.getSyncQueue())[0].status).toBe('synced');
  expect(Location.requestForegroundPermissionsAsync).not.toHaveBeenCalled();
});

test('skipping an unreadable food label preserves the original camera time when only completion GPS is available', async () => {
  Location.requestForegroundPermissionsAsync.mockResolvedValueOnce({ status: 'granted' });
  Location.getCurrentPositionAsync.mockResolvedValueOnce({ coords: { latitude: 13, longitude: -14 }, timestamp: Date.now() });
  const { evidence } = await confirmCameraPhoto(undefined, false, { qrSkipped: true });
  await waitFor(() => expect(deliveryService.completeDelivery).toHaveBeenCalled());
  const payload = deliveryService.completeDelivery.mock.calls[0][1];
  expect(payload).toMatchObject({ location: { lat: 13, lng: -14 }, proof: {
    photoCapturedAt: evidence.photoCapturedAt, qrSkipped: true, verified: false, bagId: null,
  } });
  for (const field of ['handsetFix', 'location', 'cameraBinding', 'photoSource', 'bagAcquisitions']) {
    expect(payload.proof).not.toHaveProperty(field);
  }
  expect(payload).not.toHaveProperty('bagId');
});

test.each(['online', 'upload', 'post'])('a later point and the original photo clock survive %s submission without a camera GPS receipt', async mode => {
  Location.requestForegroundPermissionsAsync.mockResolvedValueOnce({ status: 'granted' });
  Location.getCurrentPositionAsync.mockResolvedValueOnce({ coords: { latitude: 13, longitude: -14, accuracy: 6 }, timestamp: Date.now() });
  const { evidence } = await confirmCameraPhoto(mode, false);
  let payload;
  if (mode === 'online') {
    await waitFor(() => expect(deliveryService.completeDelivery).toHaveBeenCalled());
    payload = deliveryService.completeDelivery.mock.calls[0][1];
  } else {
    await waitFor(() => expect(screen.getByText('Saved on this phone. Waiting for server confirmation.')).toBeTruthy());
    const [queued] = await offlineSyncService.getSyncQueue();
    expect(queued.data.proof.cameraBinding).toEqual(evidence.cameraBinding);
    const post = jest.spyOn(api, 'post').mockResolvedValue({ data: {} });
    await offlineSyncService.processSyncQueue();
    expect((await offlineSyncService.getSyncQueue())[0].status).toBe('synced');
    payload = post.mock.calls[0][1];
    expect(payload.proof.timestamp).toBe(queued.data.proof.timestamp);
  }
  expect(payload.location).toEqual({ lat: 13, lng: -14 });
  expect(payload.proof.photoCapturedAt).toBe(evidence.photoCapturedAt);
  expect(payload.proof.notes).toContain('GPS was unavailable at capture.');
  expect(payload.proof.notes).toContain('The location was recorded at delivery completion.');
  for (const field of ['handsetFix', 'location', 'cameraBinding', 'photoSource']) {
    expect(payload.proof).not.toHaveProperty(field);
  }
  expect(Location.getCurrentPositionAsync).toHaveBeenCalledTimes(1);
});

test.each(['actorId', 'orderId'])('clock-only replay checks the saved %s before sharing the proof', async mismatch => {
  await offlineSyncService.configureAccount(exampleActor);
  const capturedAt = new Date().toISOString();
  const cameraBinding = { actorId: exampleActor, orderId: exampleOrder, capturedAt, [mismatch]: 'c'.repeat(24) };
  await offlineSyncService.addToSyncQueue(exampleOrder, 'completeDelivery', {
    proof: { cameraBinding, photoCapturedAt: capturedAt, photoSource: 'camera' },
    location: { lat: 13, lng: -14 },
  });
  const post = jest.spyOn(api, 'post');
  await offlineSyncService.processSyncQueue();
  expect(post).not.toHaveBeenCalled();
  expect((await offlineSyncService.getSyncQueue())[0]).toMatchObject({ status: 'failed', retryable: false });
});

test('a confirmed shutter without either location still completes with camera-only proof', async () => {
  const { evidence } = await confirmCameraPhoto(undefined, false);
  await waitFor(() => expect(deliveryService.completeDelivery).toHaveBeenCalled());
  const payload = deliveryService.completeDelivery.mock.calls[0][1];
  expect(payload).not.toHaveProperty('location');
  expect(payload.proof).toMatchObject(evidence);
  expect(payload.proof.notes).toContain('GPS was unavailable at capture.');
  expect(payload.proof).not.toHaveProperty('handsetFix');
});

test('switching account during upload keeps the original queue private and requests new proof', async () => {
  let finishUpload;
  deliveryService.uploadPhoto.mockReturnValueOnce(new Promise(resolve => { finishUpload = resolve; }));
  const { n, store, view, detail } = await confirmCameraPhoto();
  await act(async () => {
    await offlineSyncService.configureAccount('c'.repeat(24));
    store.dispatch({ type: 'session/reset' });
  });
  await view.rerender(detail({}));
  await act(async () => finishUpload('https://example.invalid/abandoned.jpg'));
  expect(deliveryService.completeDelivery).not.toHaveBeenCalled();
  expect(await offlineSyncService.getSyncQueue()).toEqual([]);
  await waitFor(() => expect(screen.getByText('Complete Delivery', { exact: false })).toBeTruthy());
  await fireEvent.press(screen.getByText('Complete Delivery', { exact: false }));
  expect(n.navigate).toHaveBeenLastCalledWith('Camera', { deliveryId: exampleOrder, source: 'complete-delivery' });
});

test('switching orders preserves the durable original submission and leaves the new order untouched', async () => {
  let finishUpload;
  deliveryService.uploadPhoto.mockReturnValueOnce(new Promise(resolve => { finishUpload = resolve; }));
  const { view, store, n } = await confirmCameraPhoto();
  const next = { ...delivery, _id: 'd'.repeat(24) };
  deliveryService.getDelivery.mockResolvedValue(next);
  await view.rerender(<Provider store={store}><DeliveryDetailsScreen navigation={n} route={{ params: { deliveryId: next._id, delivery: next } }} /></Provider>);
  await act(async () => finishUpload('https://example.invalid/abandoned.jpg'));
  await waitFor(() => expect(deliveryService.completeDelivery).toHaveBeenCalledTimes(1));
  expect(deliveryService.completeDelivery.mock.calls[0][0]).toBe(exampleOrder);
  expect(deliveryService.completeDelivery.mock.calls[0][1].photoUrl).toBe('https://example.invalid/abandoned.jpg');
  await waitFor(() => expect(screen.getByText('Complete Delivery', { exact: false })).toBeTruthy());
  await fireEvent.press(screen.getByText('Complete Delivery', { exact: false }));
  expect(n.navigate).toHaveBeenLastCalledWith('Camera', { deliveryId: next._id, source: 'complete-delivery' });
});

test('returning to a queued stop cannot replace its original photo or create another submission', async () => {
  let finishUpload;
  deliveryService.uploadPhoto.mockReturnValueOnce(new Promise(resolve => { finishUpload = resolve; }));
  const { view, store, n, detail, asset } = await confirmCameraPhoto();
  const other = { ...delivery, _id: 'd'.repeat(24) };
  await view.rerender(<Provider store={store}><DeliveryDetailsScreen navigation={n} route={{ params: { delivery: other } }} /></Provider>);
  await view.rerender(detail({ capturedPhoto: { ...asset, uri: 'file://replacement.jpg' }, photoSource: 'complete-delivery' }));
  await act(async () => finishUpload('https://example.invalid/previous-visit.jpg'));
  await waitFor(() => expect(deliveryService.completeDelivery).toHaveBeenCalledTimes(1));
  expect(deliveryService.completeDelivery.mock.calls[0][1].photoUrl).toBe('https://example.invalid/previous-visit.jpg');
  expect(deliveryService.uploadPhoto).toHaveBeenCalledTimes(1);
  expect(deliveryService.uploadPhoto.mock.calls[0][0].uri).toBe(asset.uri);
  expect(Alert.alert).not.toHaveBeenCalledWith('Delivery not saved', expect.anything());
});

test.each(['delivery', 'collection'])('camera callback returns timed %s evidence to the original route once', async mode => {
  jest.useFakeTimers().setSystemTime(new Date('2026-10-13T05:11:22Z'));
  const photo = { uri: 'file://documents/proof.jpg', clientId: 'accepted-proof', capture: {
    orderId: 'a', actorId: 'driver', evidence: { photoCapturedAt: '2026-10-13T05:10:00.000Z' },
  } };
  const n = createDeliveryStackNavigation([
    { key: 'original-list', name: 'DeliveriesList' },
    { key: 'original-details', name: 'DeliveryDetails', params: { deliveryId: 'a', delivery, capturedPhoto: photo } },
    { key: 'active-scanner', name: 'QRScanner', params: { mode, deliveryId: 'a' } },
  ]);
  await setup(<QRScannerScreen navigation={n} route={{ params: { mode, deliveryId: 'a' } }} />);
  const camera = screen.getByTestId('camera-preview');
  await act(() => {
    camera.props.onBarcodeScanned({ data: 'BAG-0042' });
    camera.props.onBarcodeScanned({ data: 'BAG-0043' });
  });
  await act(() => jest.advanceTimersByTime(1500));
  expect(n.popTo).toHaveBeenCalledTimes(1);
  expect(n.popTo.mock.calls[0][1]).toEqual({
    deliveryId: 'a', scannedBagId: 'BAG_0042', acquisition: { method: 'qr', scannedAt: '2026-10-13T05:11:22.000Z' }, qrSkipped: false,
  });
  const state = n.getState();
  expect(state.routes.map(({ key }) => key)).toEqual(['original-list', 'original-details']);
  expect(state.index).toBe(1);
  expect(state.routes[1].params).toMatchObject({ deliveryId: 'a', scannedBagId: 'BAG_0042',
    acquisition: { method: 'qr', scannedAt: '2026-10-13T05:11:22.000Z' } });
  expect(state.routes[1].params.delivery).toBe(delivery);
  expect(state.routes[1].params.capturedPhoto).toBe(photo);
  expect(n.navigate).not.toHaveBeenCalled();
  expect(deliveryService.completeDelivery).not.toHaveBeenCalled();
});

test('placeholder is never submitted; driver can finish with a photo when QR is unavailable', async () => {
  const photo = { uri: 'file://documents/original.jpg', clientId: 'original-photo' };
  const n = createDeliveryStackNavigation([
    { key: 'original-list', name: 'DeliveriesList' },
    { key: 'original-details', name: 'DeliveryDetails', params: { deliveryId: 'a', delivery, capturedPhoto: photo,
      scannedBagId: 'BAG_0099', acquisition: { method: 'qr', scannedAt: '2026-10-13T04:00:00.000Z' } } },
    { key: 'active-scanner', name: 'QRScanner', params: { mode: 'delivery', deliveryId: 'a' } },
  ]);
  await setup(<QRScannerScreen navigation={n} route={{ params: { mode: 'delivery', deliveryId: 'a' } }} />);
  const input = screen.getByPlaceholderText('Printed bag ID');
  expect(input.props.value).toBe('');
  await fireEvent.changeText(input, 'BAG-0');
  await fireEvent.press(screen.getByText('Submit Code'));
  expect(n.navigate).not.toHaveBeenCalled();
  expect(n.popTo).not.toHaveBeenCalled();
  expect(Alert.alert).toHaveBeenCalledWith('Invalid QR Code', expect.any(String), expect.any(Array));
  expect(screen.queryByTestId('camera-preview')).toBeNull();
  await act(() => Alert.alert.mock.calls.at(-1)[2][0].onPress());
  expect(screen.queryByTestId('camera-preview')).toBeTruthy();
  await fireEvent.press(screen.getByText('Continue with photo only'));
  expect(n.popTo.mock.calls[0][1]).toEqual(expect.objectContaining({ qrSkipped: true, scannedBagId: undefined }));
  const state = n.getState();
  expect(state.routes.map(({ key }) => key)).toEqual(['original-list', 'original-details']);
  expect(state.routes[1].params).toMatchObject({ deliveryId: 'a', qrSkipped: true });
  expect(state.routes[1].params.scannedBagId).toBeUndefined();
  expect(state.routes[1].params.acquisition).toBeUndefined();
  expect(state.routes[1].params.capturedPhoto).toBe(photo);
  expect(n.navigate).not.toHaveBeenCalled();
});

test('photo-only delivery can continue after the camera permission is denied', async () => {
  mockPermission = { granted: false, canAskAgain: false };
  const n = nav();
  await setup(<QRScannerScreen navigation={n} route={{ params: { mode: 'delivery', deliveryId: 'a' } }} />);
  await fireEvent.press(screen.getByText('Continue with photo only'));
  expect(n.popTo.mock.calls[0][1].qrSkipped).toBe(true);
});

test.each([
  ['denied', { granted: false, canAskAgain: false }],
  ['unavailable', null],
])('manual collection label reaches held review with camera permission %s', async (_state, permission) => {
  mockPermission = permission;
  mockAutoSyncEnabled = false;
  jest.useFakeTimers();
  const navigation = nav();
  await setup(<QRScannerScreen navigation={navigation} route={{ params: { mode: 'assigned_collection', deliveryId: 'a' } }} />);
  expect(screen.queryByTestId('camera-preview')).toBeNull();
  expect(screen.queryByText('Auto-scanning enabled')).toBeNull();
  await fireEvent.changeText(screen.getByPlaceholderText('Printed bag ID'), 'BAG-00523');
  await fireEvent.press(screen.getByText('Submit Code'));
  expect(screen.getByText('Label added to this pickup.')).toBeTruthy();
  await act(() => jest.advanceTimersByTime(1500));
  const returned = navigation.popTo.mock.calls[0][1];
  expect(returned).toEqual({ deliveryId: 'a', scannedBagId: 'BAG_00523', acquisition: { method: 'manual', enteredAt: expect.any(String) }, qrSkipped: false });
  await screen.unmount();
  jest.useRealTimers();

  const collection = { ...delivery, type: 'Collection', deliveryPhoto: 'https://test.invalid/accepted-collection.jpg' };
  deliveryService.getDelivery.mockResolvedValue(collection);
  const store = await setup(<DeliveryDetailsScreen navigation={nav()} route={{ params: { ...returned, delivery: collection } }} />, [collection]);
  expect(deliveryService.completeDelivery).not.toHaveBeenCalled();
  await submitPickup(screen);
  await waitFor(() => expect(screen.getByText('Collection pending sync')).toBeTruthy());
  const [queued] = await offlineSyncService.getSyncQueue();
  expect(queued.data.proof).toMatchObject({ type: 'bag_collection', scannedBags: ['BAG_00523'], verified: false,
    bagAcquisitions: [{ orderId: 'a', bagId: 'BAG_00523', method: 'manual', enteredAt: returned.acquisition.enteredAt }] });
  expect(deliveryService.completeDelivery).not.toHaveBeenCalled();
  deliveryService.completeDelivery.mockImplementation(heldPickup([{ subjectKey: 'collection:manual-label' }]));
  await act(async () => { await store.dispatch(require('../src/store/deliveriesSlice').processSyncQueue()).unwrap(); });
  await waitFor(() => expect(screen.getByText('Scan corrected bag label')).toBeTruthy());
  expect((await offlineSyncService.getSyncQueue())[0]).toMatchObject({ status: 'needs_review', collectionOpen: true, data: queued.data });
  expect(screen.queryByText('Collection recorded')).toBeNull();
  expect(screen.queryByText('Synced to ops')).toBeNull();
});

test.each([
  [{ method: 'qr', scannedAt: '2026-10-13T05:11:22.000Z' }, true],
  [{ method: 'manual' }, false],
  [undefined, false],
])('delivery persists explicit bag acquisition and verification for %j', async (acquisition, verified) => {
  const bagId = 'BAG_0042';
  deliveryService.completeDelivery.mockResolvedValue({ success: true, bagExceptions: [{ subjectKey: 'delivery:a' }] });
  await setup(<DeliveryDetailsScreen navigation={nav()} route={{ params: {
    deliveryId: 'a', delivery: { ...delivery, deliveryPhoto: 'https://test.invalid/photo.jpg' }, scannedBagId: bagId, acquisition,
  } }} />);
  await waitFor(() => expect(screen.getByText('Food delivery saved. Bag submitted for review.')).toBeTruthy());
  const { proof } = deliveryService.completeDelivery.mock.calls[0][1];
  expect(proof.verified).toBe(verified);
  expect(proof.deliveryMethod).toBe(verified ? 'qr_verified' : 'photo_only');
  expect(proof.bagAcquisitions).toEqual(acquisition ? [{ orderId: 'a', bagId, ...acquisition }] : undefined);
});

test('collection job under review stays open and sends the scanned bag in the collection list', async () => {
  const collection = { ...delivery, type: 'Collection', deliveryPhoto: 'https://test.invalid/photo.jpg' };
  deliveryService.getDelivery.mockResolvedValue(collection);
  deliveryService.completeDelivery.mockImplementation(heldPickup([{ subjectKey: 'collection:a' }]));
  const store = await setup(<DeliveryDetailsScreen navigation={nav()} route={{ params: { deliveryId: 'a', delivery: collection, scannedBagId: 'BAG_0042', acquisition: { method: 'manual' } } }} />, [collection]);
  await submitPickup(screen);
  await waitFor(() => expect(screen.getByText('Scan corrected bag label')).toBeTruthy());
  expect(deliveryService.completeDelivery.mock.calls[0][1].proof).toEqual(expect.objectContaining({ type: 'bag_collection', scannedBags: ['BAG_0042'], verified: false }));
  expect(store.getState().deliveries.deliveries[0].displayStatus).toBe('pending');
  expect(screen.queryByText('Bag not there')).toBeNull();
  const [review] = await offlineSyncService.getSyncQueue();
  expect(review).toMatchObject({ status: 'needs_review', reviewReceipt: { bagExceptions: [{ subjectKey: 'collection:a' }] },
    data: { photoUrl: collection.deliveryPhoto, proof: { bagAcquisitions: [{ orderId: 'a', bagId: 'BAG_0042', method: 'manual' }] } } });
  await screen.unmount();
  driverService.getTodayDeliveries.mockResolvedValue([collection]);
  const listStore = await setup(<DeliveriesScreen navigation={nav()} route={{ params: {} }} />);
  await waitFor(() => expect(screen.getAllByText('Collection awaiting bag review · Test Customer')[0]).toBeTruthy());
  expect(screen.queryByText('Saved offline. Pull to refresh to sync.')).toBeNull();
  await fireEvent.press(screen.getByText('Check collection status'));
  await waitFor(() => expect(Alert.alert).toHaveBeenCalledWith('Collection still open', expect.stringContaining('corrected label')));
  deliveryService.getDelivery.mockResolvedValue({ ...collection, status: 'collected' });
  await fireEvent.press(screen.getByText('Check collection status'));
  await waitFor(() => expect(screen.queryByText('Check collection status')).toBeNull());
  expect(listStore.getState().deliveries.deliveries[0].displayStatus).toBe('delivered');
  expect((await offlineSyncService.getSyncQueue())[0]).toMatchObject({ ...review, status: 'collection_closed', collectionOpen: false });
});

test.each([
  ['held review', {collectionDetails: {syncReview: {eventId: 'mobile:held-pickup'}}}],
  ['accepted bag', {proof: {returnedBags: ['BAG_0042']}}],
])('a collection with %s preserves pickup correction and blocks a no-bag attempt', async (_case, evidence) => {
  const collection = {...delivery, type:'Collection', ...evidence};
  deliveryService.getDelivery.mockResolvedValue(collection);
  await setup(<DeliveryDetailsScreen navigation={nav()} route={{params:{deliveryId:'a',delivery:collection}}}/>,[collection]);
  await waitFor(()=>expect(screen.getByText('Scan bag')).toBeTruthy());
  expect(screen.queryByText('Bag not there')).toBeNull();
});

test('a no-bag attempt needs a visit-specific door photo and explicit confirmation, also after reopening', async () => {
  mockAutoSyncEnabled = false;
  await offlineSyncService.configureAccount(exampleActor);
  const collection = {...delivery, _id:exampleOrder, type:'Collection', deliveryPhoto:'https://test.invalid/old.jpg'};
  deliveryService.getDelivery.mockResolvedValue(collection);
  FileSystem.getInfoAsync.mockResolvedValue({exists:true,size:800});
  const navigation = nav();
  const stop = <DeliveryDetailsScreen navigation={navigation} route={{params:{deliveryId:exampleOrder,delivery:collection}}}/>;
  await setup(stop,[collection]);
  await waitFor(()=>expect(screen.getByText('Scan bag')).toBeTruthy());
  await fireEvent.press(screen.getByText('Bag not there'));
  expect(navigation.navigate).toHaveBeenLastCalledWith('Camera',{deliveryId:exampleOrder,source:'collection-door',expectedScheduledTime:collection.scheduledTime});
  expect(await offlineSyncService.getSyncQueue()).toEqual([]);
  await screen.unmount();
  const shutter = new Date().toISOString();
  const capture = {actorId:exampleActor,orderId:exampleOrder,session:offlineSyncService.getSessionGeneration(),
    purpose:'collection-door',expectedScheduledTime:collection.scheduledTime,
    evidence:{photoSource:'camera',photoCapturedAt:shutter,cameraBinding:{actorId:exampleActor,orderId:exampleOrder,capturedAt:shutter}}};
  const door = {uri:'file://documents/delivery-photos/door-proof.jpg',clientId:'original-door',capture};
  await acceptProofPhoto(door);
  await setup(stop,[collection]);
  await waitFor(()=>expect(screen.getByText('Confirm no bags')).toBeTruthy());
  expect(screen.queryByText('Scan bag')).toBeNull();
  await fireEvent.press(screen.getByText('Confirm no bags'));
  expect(Alert.alert).toHaveBeenCalledWith('No bags available?', expect.any(String), expect.any(Array));
  expect(await offlineSyncService.getSyncQueue()).toEqual([]);
  const confirm = Alert.alert.mock.calls.at(-1)[2].find(action=>action.text==='Confirm no bags');
  await act(async()=>{await Promise.all([confirm.onPress(),confirm.onPress()]);});
  expect(screen.getByText('No-bag report saved')).toBeTruthy();
  const queue = await offlineSyncService.getSyncQueue();
  expect(queue).toHaveLength(1);
  expect(queue[0]).toMatchObject({deliveryId:exampleOrder,action:'completeDeliveryWithPhoto',status:'pending',data:{
    noBagsAvailable:true,reportedQuantity:0,expectedScheduledTime:collection.scheduledTime,
    photo:{uri:door.uri,clientId:door.clientId,orderId:exampleOrder},proof:{type:'bag_collection',timestamp:shutter,...capture.evidence},
  }});
  expect(queue[0].data.proof.bagAcquisitions).toBeUndefined();
  expect(deliveryService.uploadPhoto).not.toHaveBeenCalled();
});

test('Scan bag saves the first label before opening the pickup camera', async () => {
  const collection={...delivery,type:'Collection'};
  deliveryService.getDelivery.mockResolvedValue(collection);
  const navigation=nav();
  const params={deliveryId:'a',delivery:collection};
  const store=await setup(<DeliveryDetailsScreen navigation={navigation} route={{params}}/>,[collection]);
  await waitFor(()=>expect(screen.getByText('Scan bag')).toBeTruthy());
  await fireEvent.press(screen.getByText('Scan bag'));
  expect(navigation.navigate).toHaveBeenLastCalledWith('QRScanner',{deliveryId:'a',mode:'assigned_collection'});
  const acquisition={method:'qr', scannedAt:new Date().toISOString()};
  await screen.rerender(<Provider store={store}><DeliveryDetailsScreen navigation={navigation}
    route={{params:{...params,scannedBagId:'BAG_0042',acquisition}}}/></Provider>);
  await waitFor(()=>expect(navigation.navigate).toHaveBeenLastCalledWith('Camera',{deliveryId:'a',source:'collection-pickup'}));
  expect(screen.getByText('BAG_0042 · Camera scan')).toBeTruthy();
  expect(await offlineSyncService.getSyncQueue()).toEqual([]);
  await fireEvent.press(screen.getByText('Bag not there'));
  expect(Alert.alert.mock.calls.at(-1)[0]).toBe('Discard pickup draft?');
  expect(screen.getByText('BAG_0042 · Camera scan')).toBeTruthy();
  await act(async()=>{await Alert.alert.mock.calls.at(-1)[2].find(action=>action.text==='Discard and take photo').onPress();});
  expect(navigation.navigate).toHaveBeenLastCalledWith('Camera',{deliveryId:'a',source:'collection-door',expectedScheduledTime:collection.scheduledTime});
  expect(screen.queryByText('BAG_0042 · Camera scan')).toBeNull();
  expect(await AsyncStorage.getItem('collection_capture:'+JSON.stringify(['driver','a']))).toBeNull();
  expect(await offlineSyncService.getSyncQueue()).toEqual([]);
});

test.each(['Delivery', 'Task', 'Bag Collection'])('the explicit no-bag result does not change %s workflow semantics', async type => {
  const stop = { ...delivery, type };
  deliveryService.getDelivery.mockResolvedValue(stop);
  await setup(<DeliveryDetailsScreen navigation={nav()} route={{ params: { deliveryId: 'a', delivery: stop } }} />, [stop]);
  await waitFor(() => expect(deliveryService.getDelivery).toHaveBeenCalled());
  expect(screen.queryByText('Bag not there')).toBeNull();
});

test('a reopened saved no-bag attempt remains on its confirmation screen when the server acknowledges it', async () => {
  mockAutoSyncEnabled = false;
  const collection = { ...delivery, type: 'Collection' };
  deliveryService.getDelivery.mockResolvedValue(collection);
  const saved = {id:'old-no-bag',operationId:'mobile:old-no-bag',deliveryId:'a',action:'completeDelivery',status:'pending',timestamp:today,retries:0,
    data:{stopType:'Collection',noBagsAvailable:true,expectedScheduledTime:collection.scheduledTime,proof:{type:'bag_collection',timestamp:today}}};
  await AsyncStorage.setItem('delivery_sync_queue:driver',JSON.stringify([saved]));
  const navigation = createDeliveryStackNavigation([
    { key: 'original-list', name: 'DeliveriesList', params: { selectedType: 'Collection' } },
    { key: 'original-details', name: 'DeliveryDetails', params: { deliveryId: 'a', delivery: collection } },
  ]);
  const store = await setup(<DeliveryDetailsScreen navigation={navigation} route={{ params: { deliveryId: 'a', delivery: collection } }} />, [collection]);
  await waitFor(() => expect(screen.getByText('No-bag report saved')).toBeTruthy());
  expect(screen.getByText('Saved on this phone. Waiting for server confirmation.')).toBeTruthy();
  deliveryService.completeDelivery.mockResolvedValue({ success: true, data: { delivery: { _id:'a', status:'completed', collectionDetails:{completionReceipt:{eventId:saved.operationId,noBagsAvailable:true}} } } });
  await act(async () => { await store.dispatch(require('../src/store/deliveriesSlice').processSyncQueue()).unwrap(); });
  await waitFor(() => expect(screen.getByText('Server confirmed the no-bag report. No pickup was recorded.')).toBeTruthy());
  expect(screen.queryByText('Saved on this phone. Waiting for server confirmation.')).toBeNull();
  expect(deliveryService.completeDelivery.mock.calls[0][1]).toMatchObject({ eventId: saved.operationId, occurredAt: today, noBagsAvailable: true });
  await fireEvent.press(screen.getByText('Back to deliveries'));
  expect(navigation.getState().routes).toEqual([
    expect.objectContaining({ key: 'original-list', name: 'DeliveriesList', params: { selectedType: 'Collection', refresh: true } }),
  ]);
  expect(navigation.getState().index).toBe(0);
  expect(navigation.navigate).not.toHaveBeenCalled();
});

test('a reopened pending collection goes to correction when its saved scan is rejected for review', async () => {
  mockAutoSyncEnabled = false;
  const collection = { ...delivery, type: 'Collection', deliveryPhoto: 'https://test.invalid/saved.jpg' };
  deliveryService.getDelivery.mockResolvedValue(collection);
  await offlineSyncService.addToSyncQueue('a', 'completeDelivery', {
    stopType: 'Collection', expectedScheduledTime: collection.scheduledTime, photoUrl: collection.deliveryPhoto,
    proof: { type: 'bag_collection', timestamp: today, scannedBags: ['BAG_0042'],
      bagAcquisitions: [{ orderId: 'a', bagId: 'BAG_0042', method: 'qr', scannedAt: today }] },
  });
  const store = await setup(<DeliveryDetailsScreen navigation={nav()} route={{ params: { deliveryId: 'a', delivery: collection } }} />, [collection]);
  await waitFor(() => expect(screen.getByText('Collection pending sync')).toBeTruthy());
  deliveryService.completeDelivery.mockRejectedValue({ response: { status: 409, data: { bagExceptions: [{ subjectKey: 'collection:review' }] } } });
  await act(async () => { await store.dispatch(require('../src/store/deliveriesSlice').processSyncQueue()).unwrap(); });
  await waitFor(() => expect(screen.getByText('Scan corrected bag label')).toBeTruthy());
  expect(screen.queryByText('Collection recorded')).toBeNull();
  expect(screen.queryByText('Synced to ops')).toBeNull();
});

test('the driver can rescan a corrected label using the disputed photo after reopening the collection', async () => {
  const navigation = nav();
  const collection = { ...delivery, type: 'Collection', deliveryPhoto: 'https://test.invalid/older.jpg' };
  const params = { deliveryId: 'a', delivery: collection };
  const photoUrl = 'https://test.invalid/review.jpg';
  const first = await offlineSyncService.addToSyncQueue('a', 'completeDeliveryWithPhoto',
    { photoUrl, photo: { uri: 'file:///first.jpg' }, proof: { type: 'bag_collection', scannedBags: ['BAG_0042'] } },
    offlineSyncService.getSessionGeneration(), { bagExceptions: [{ subjectKey: 'first' }] });
  deliveryService.getDelivery.mockResolvedValue(collection);
  driverService.getTodayDeliveries.mockResolvedValue([collection]);
  const store = await setup(<DeliveryDetailsScreen navigation={navigation} route={{ params }} />, [collection]);
  await act(async () => { await store.dispatch(fetchDriverDeliveries('driver')).unwrap(); });
  await fireEvent.press(screen.getByText('Scan corrected bag label'));
  expect(navigation.navigate).toHaveBeenCalledWith('QRScanner', { deliveryId: 'a', mode: 'assigned_collection' });
  deliveryService.completeDelivery.mockImplementation(acceptedPickup);
  const corrected = { ...params, scannedBagId: 'BAG_0043', acquisition: { method: 'qr', scannedAt: today } };
  await screen.rerender(<Provider store={store}><DeliveryDetailsScreen navigation={navigation} route={{ params: corrected }} /></Provider>);
  await submitPickup(screen);
  await waitFor(() => expect(deliveryService.completeDelivery).toHaveBeenCalledWith('a', expect.objectContaining({
    photoUrl, proof: expect.objectContaining({ scannedBags: ['BAG_0043'], bagAcquisitions: [{ orderId: 'a', bagId: 'BAG_0043', ...corrected.acquisition }] }),
  })));
  expect(deliveryService.uploadPhoto).not.toHaveBeenCalled();
  await waitFor(async () => expect(await offlineSyncService.getSyncQueue()).toEqual([first]));
});

test('standalone review receipt is reported once and removed from return list', async () => {
  bagService.returnBag.mockRejectedValue({ response: { status: 409, data: { bagExceptions: [{ subjectKey: 'return:label' }] } } });
  await setup(<BagReturnScreen />);
  await act(async () => { await loadBagDraft(offlineSyncService.getAccountId()); });
  await waitFor(() => expect(screen.queryByText('Loading saved scans…')).toBeNull());
  await fireEvent.press(screen.getByText('Scan Bag QR Code'));
  await fireEvent.changeText(screen.getByPlaceholderText('Printed bag ID'), 'BAG_1234');
  await fireEvent.press(screen.getByText('Add Bag ID'));
  await waitFor(() => expect(screen.getByText('Bags to collect (1)')).toBeTruthy());
  await fireEvent.press(screen.getByText('Done Scanning'));
  await fireEvent.press(screen.getByText('Done - Return 1 Bag'));
  await waitFor(() => expect(screen.getByText('Some bags need review. Their evidence is saved.')).toBeTruthy());
  expect(screen.queryByText('BAG-1234')).toBeNull();
  expect((await offlineSyncService.getSyncQueue())[0]).toMatchObject({ status: 'needs_review', collectionOpen: false });
});

test('handover requires explicit physical acceptance and refreshes from the server', async () => {
  const bag = { _id: 'bag', bagId: 'BAG-0042', custodyVersion: 7 };
  bagService.pendingHandovers.mockResolvedValueOnce([bag]).mockResolvedValueOnce([]);
  bagService.acceptHandover.mockResolvedValue({ success: true });
  await setup(<PendingHandovers />);
  await waitFor(() => expect(screen.getByText('I received BAG-0042')).toBeTruthy());
  expect(bagService.acceptHandover).not.toHaveBeenCalled();
  // fireEvent returns this async handler's promise. Await the acceptance and
  // roster refresh inside act so no state update races the next assertion.
  await act(async () => { await fireEvent.press(screen.getByText('I received BAG-0042')); });
  await waitFor(() => expect(screen.queryByText('I received BAG-0042')).toBeNull());
  expect(bagService.acceptHandover).toHaveBeenCalledWith(bag);
  expect(bagService.pendingHandovers).toHaveBeenCalledTimes(2);
});

test('photo-only completion sends food proof and makes no bag assertion', async () => {
  const photo = 'https://test.invalid/food.jpg';
  await setup(<DeliveryDetailsScreen navigation={nav()} route={{ params: {
    deliveryId: 'a', delivery: { ...delivery, deliveryPhoto: photo }, qrSkipped: true,
  } }} />);
  await waitFor(() => expect(deliveryService.completeDelivery).toHaveBeenCalled());
  const payload = deliveryService.completeDelivery.mock.calls[0][1];
  expect(payload.bagId).toBeUndefined();
  expect(payload.proof).toEqual(expect.objectContaining({ images: [photo], bagId: null, qrSkipped: true, verified: false }));
  expect(payload.proof.bagAcquisitions).toBeUndefined();
});

test('a collection rescan after offline review reuses the accepted photo and preserves both acquisitions', async () => {
  const orderId = 'a'.repeat(24);
  const actorId = 'b'.repeat(24);
  const collection = { ...delivery, _id: orderId, type: 'Collection' };
  const remotePhoto = 'https://test.invalid/collection-proof.jpg';
  const receipt = {
    success: false,
    message: 'Confirm the collected labels or report that no bags were available. The collection was not completed.',
    bagExceptions: [{
      subjectKey: 'movement:eaea3121d750f5cb29a28661f973f1be7b09f8ec926fc045c911578560860821',
      bagId: 'BAG-0042', action: 'collect', reason: 'Unknown label',
    }],
  };
  const storeForVisit = () => makeStore({ reducer: { deliveries: deliveriesReducer } });
  const detail = (store, navigation, extra = {}) => (
    <Provider store={store}><DeliveryDetailsScreen navigation={navigation}
      route={{ params: { deliveryId: orderId, delivery: collection, ...extra } }} /></Provider>
  );
  const scan = async (visit, store, label, at) => {
    const navigation = nav();
    jest.useFakeTimers().setSystemTime(new Date(at));
    try {
      // The test library dispatches presses only on its current renderer.
      // Navigate both screens through this visit's single mounted root.
      await visit.rerender(<Provider store={store}><QRScannerScreen navigation={navigation}
        route={{ params: { mode: 'assigned_collection', deliveryId: orderId } }} /></Provider>);
      await fireEvent(visit.getByTestId('camera-preview'), 'barcodeScanned', { type: 'qr', data: label });
      await act(() => jest.advanceTimersByTime(1500));
      return navigation.popTo.mock.calls[0][1];
    } finally {
      jest.useRealTimers();
    }
  };

  await offlineSyncService.configureAccount(actorId);
  deliveryService.getDelivery.mockResolvedValue(collection);
  driverService.getTodayDeliveries.mockResolvedValue([collection]);
  const files = new Set(['file://raw.jpg', 'file://resized.jpg']);
  FileSystem.copyAsync.mockImplementation(async ({ to }) => { files.add(to); });
  FileSystem.getInfoAsync.mockImplementation(async uri => ({ exists: files.has(uri), size: files.has(uri) ? 800 : 0 }));
  FileSystem.deleteAsync.mockImplementation(async uri => { files.delete(uri); });
  const shutter = Math.floor(Date.now() / 1000) * 1000 - 90000;
  const shutterIso = new Date(shutter).toISOString();
  const observedAt = new Date(shutter - 1000).toISOString();
  const cameraClock = jest.spyOn(Date, 'now').mockReturnValue(shutter);
  mockTakePicture.mockResolvedValue({ uri: 'file://raw.jpg', width: 800, exif: {
    DateTimeOriginal: shutterIso.slice(0, 19).replace(/-/g, ':').replace('T', ' '), OffsetTimeOriginal: '+00:00',
  } });
  ImageManipulator.manipulateAsync.mockResolvedValue({ uri: 'file://resized.jpg' });
  Location.requestForegroundPermissionsAsync.mockResolvedValueOnce({ status: 'granted' });
  Location.getCurrentPositionAsync.mockResolvedValueOnce({
    timestamp: shutter - 1000, coords: { latitude: 10, longitude: -11, accuracy: 7 },
  });
  const cameraNav = nav();
  const camera = await render(<CameraScreen navigation={cameraNav} route={{ params: { deliveryId: orderId, source: 'complete-delivery' } }} />);
  await fireEvent(camera.getByTestId('camera-preview'), 'cameraReady');
  await fireEvent.press(camera.getByLabelText('Take delivery photo'));
  await waitFor(() => expect(camera.getByText('Use Photo')).toBeTruthy());
  await act(async () => await fireEvent.press(camera.getByText('Use Photo')));
  const accepted = cameraNav.popTo.mock.calls[0][1];
  const { uri } = accepted.capturedPhoto;
  const cameraFields = {
    photoSource: 'camera', photoCapturedAt: shutterIso,
    cameraBinding: { orderId, actorId, capturedAt: shutterIso },
    location: { lat: 10, lng: -11 }, handsetFix: { version: 1, observedAt, accuracyMetres: 7 },
  };
  expect(accepted.capturedPhoto.capture.evidence).toEqual(cameraFields);
  await camera.unmount();
  cameraClock.mockRestore();

  const firstStore = storeForVisit();
  const firstNav = nav();
  const first = await render(detail(firstStore, firstNav, accepted));
  await waitFor(() => expect(firstNav.navigate).toHaveBeenCalledWith('QRScanner', { deliveryId: orderId, mode: 'assigned_collection' }));
  const firstScanAt = new Date(shutter + 10000).toISOString();
  const firstLabel = { orderId, bagId: 'BAG_0042', method: 'qr', scannedAt: firstScanAt };
  deliveryService.uploadPhoto.mockRejectedValueOnce(new Error('offline')).mockResolvedValue(remotePhoto);
  await first.rerender(detail(firstStore, firstNav, await scan(first, firstStore, 'BAG-0042', firstScanAt)));
  await submitPickup(first);
  await waitFor(() => expect(first.getByText('Collection pending sync')).toBeTruthy());
  await waitFor(async () => expect((await offlineSyncService.getSyncQueue())[0].status).toBe('failed'));
  const [queued] = await offlineSyncService.getSyncQueue();
  expect(queued).toMatchObject({
    status: 'failed', retryable: true, deliveryId: orderId,
    data: { photo: { uri }, proof: { ...cameraFields, type: 'bag_collection', verified: true,
      scannedBags: ['BAG_0042'], bagAcquisitions: [firstLabel] } },
  });
  await waitFor(() => expect(deliveryService.uploadPhoto).toHaveBeenCalledTimes(1));
  await waitFor(async () => expect((await offlineSyncService.getSyncQueue())[0].status).toBe('failed'));
  await first.unmount();

  Object.assign(receipt, { collectionOpen: true, data: { delivery: { _id:orderId, collectionDetails: { syncReview: { eventId: queued.operationId } } } } });
  const post = jest.spyOn(api, 'post').mockRejectedValue({ response: { status: 409, data: receipt } });
  await offlineSyncService.processSyncQueue();
  await offlineSyncService.clearSyncedItems();
  expect(post).toHaveBeenCalledTimes(1);
  expect(post.mock.calls[0][1]).toMatchObject({ photoUrl: remotePhoto, location: cameraFields.location, proof: {
    ...cameraFields, timestamp: queued.data.proof.timestamp, bagAcquisitions: [firstLabel], images: [remotePhoto],
  } });
  const [held] = await offlineSyncService.getSyncQueue();
  expect(held).toMatchObject({
    status: 'needs_review', retryable: false, collectionOpen: true, reviewReceipt: receipt,
    data: { photo: { uri }, photoUrl: remotePhoto, proof: { ...cameraFields, bagAcquisitions: [firstLabel] } },
  });
  expect(files.has(uri)).toBe(true);

  // Reopen the account with fresh navigation and Redux. Pull-to-refresh may
  // read the list but cannot upload the photo or repeat a held movement.
  await offlineSyncService.configureAccount(null);
  await offlineSyncService.configureAccount(actorId);
  const restoredStore = storeForVisit();
  const list = await render(<Provider store={restoredStore}><DeliveriesScreen navigation={nav()} route={{ params: {} }} /></Provider>);
  await waitFor(() => expect(list.getAllByText('Collection awaiting bag review · Test Customer')[0]).toBeTruthy());
  let refreshableList = list.getAllByText('Collection awaiting bag review · Test Customer')[0];
  while (refreshableList && !refreshableList.props.refreshControl) refreshableList = refreshableList.parent;
  expect(refreshableList).not.toBeNull();
  await act(async () => refreshableList.props.refreshControl.props.onRefresh());
  expect(restoredStore.getState().deliveries.deliveries[0].displayStatus).toBe('pending');
  expect(await offlineSyncService.getSyncQueue()).toEqual([held]);
  expect(post).toHaveBeenCalledTimes(1);
  expect(deliveryService.uploadPhoto).toHaveBeenCalledTimes(2);
  expect(deliveryService.completeDelivery).not.toHaveBeenCalled();
  await list.unmount();

  const nextNav = nav();
  const next = await render(detail(restoredStore, nextNav));
  await waitFor(() => expect(next.getByText('This collection is still open. Your original photo and scan are saved.')).toBeTruthy());
  await fireEvent.press(next.getByText('Scan corrected bag label'));
  expect(nextNav.navigate).toHaveBeenCalledWith('QRScanner', { deliveryId: orderId, mode: 'assigned_collection' });
  deliveryService.completeDelivery.mockImplementation(acceptedPickup);
  post.mockImplementation(async (url, body) => ({ data: await deliveryService.completeDelivery(url.split('/')[2], body) }));
  const nextScanAt = new Date().toISOString();
  await next.rerender(detail(restoredStore, nextNav, await scan(next, restoredStore, 'BAG-0043', nextScanAt)));
  await submitPickup(next);
  await waitFor(() => expect(next.getByText('Synced to ops')).toBeTruthy());
  expect(deliveryService.completeDelivery).toHaveBeenCalledTimes(1);
  expect(deliveryService.completeDelivery.mock.calls[0]).toEqual([orderId, expect.objectContaining({
    photoUrl: remotePhoto, bagIds: ['BAG_0043'], location: cameraFields.location, proof: expect.objectContaining({
      ...cameraFields, type: 'bag_collection', verified: true, photoUrl: remotePhoto, images: [remotePhoto],
      bagId: 'BAG_0043', scannedBags: ['BAG_0043'],
      bagAcquisitions: [{ orderId, bagId: 'BAG_0043', method: 'qr', scannedAt: nextScanAt }],
    }),
  })]);
  expect(deliveryService.uploadPhoto).toHaveBeenCalledTimes(2);
  expect(Location.getCurrentPositionAsync).toHaveBeenCalledTimes(1);
  expect(mockTakePicture).toHaveBeenCalledTimes(1);
  await next.unmount();

  deliveryService.getDelivery.mockResolvedValue({ ...collection, status: 'collected' });
  const stillSaved = (await offlineSyncService.getSyncQueue()).find(item => item.id === held.id);
  if (stillSaved?.status === 'needs_review') await offlineSyncService.checkCollectionReview(held.id);
  const closed = (await offlineSyncService.getSyncQueue()).find(item => item.id === held.id);
  expect(closed).toMatchObject({
    status: 'collection_closed', collectionOpen: false, reviewReceipt: receipt, data: held.data,
  });
});
