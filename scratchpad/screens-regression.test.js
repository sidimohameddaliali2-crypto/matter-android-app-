import React from 'react';
import { Provider } from 'react-redux';
import { configureStore } from '@reduxjs/toolkit';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react-native';
import { Alert } from 'react-native';
import api from '../src/services/api';
import * as Location from 'expo-location';
import * as FileSystem from 'expo-file-system';
import * as ImageManipulator from 'expo-image-manipulator';
import AsyncStorage from '@react-native-async-storage/async-storage';
import DeliveriesScreen from '../src/screens/DeliveriesScreen';
import DeliveryDetailsScreen from '../src/screens/DeliveryDetailsScreen';
import BagReturnScreen from '../src/screens/BagReturnScreen';
import QRScannerScreen from '../src/screens/QRScannerScreen';
import CameraScreen from '../src/screens/CameraScreen';
import LoginScreen from '../src/screens/LoginScreen';
import deliveriesReducer, { fetchDriverDeliveries } from '../src/store/deliveriesSlice';
import { driverService } from '../src/services/driverService';
import { deliveryService } from '../src/services/deliveryService';
import { bagService } from '../src/services/bagService';
import { offlineSyncService } from '../src/services/offlineSyncService';

jest.mock('@expo/vector-icons', () => ({ Ionicons: 'Ionicons' }));
jest.mock('@react-navigation/native', () => ({ useIsFocused: () => mockFocused, useFocusEffect: callback => require('react').useEffect(callback, []) }));
jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
jest.mock('../src/contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 'driver' }, driverProfile: { id: 'driver' }, login: mockLogin }) }));
jest.mock('../src/services/driverService', () => ({ driverService: { getTodayDeliveries: jest.fn() } }));
jest.mock('../src/services/deliveryService', () => ({ deliveryService: { getDelivery: jest.fn(), uploadPhoto: jest.fn(), completeDelivery: jest.fn(), updateDeliveryStatus: jest.fn() } }));
jest.mock('../src/services/bagService', () => ({ bagService: { returnBag: jest.fn() } }));
jest.mock('../src/services/notificationService', () => ({ notificationService: { requestPermissions: jest.fn(), notifyNewDeliveries: jest.fn() } }));
jest.mock('../src/utils/logger', () => ({ __esModule: true, default: { log: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.mock('expo-camera', () => ({
  CameraView: require('react').forwardRef((props, ref) => {
    require('react').useImperativeHandle(ref, () => ({ takePictureAsync: mockTakePicture }));
    return require('react').createElement('CameraView', props);
  }),
  useCameraPermissions: () => [mockPermission, jest.fn()],
}));
jest.mock('expo-file-system', () => ({
  documentDirectory: 'file://documents/', makeDirectoryAsync: jest.fn(), copyAsync: jest.fn(),
  getInfoAsync: jest.fn(), deleteAsync: jest.fn().mockResolvedValue(),
}));
jest.mock('expo-location', () => ({ Accuracy: { Balanced: 3 }, getCurrentPositionAsync: jest.fn(), requestForegroundPermissionsAsync: jest.fn().mockResolvedValue({ status: 'denied' }) }));
jest.mock('expo-clipboard', () => ({ setStringAsync: jest.fn() }));
jest.mock('expo-media-library', () => ({ requestPermissionsAsync: jest.fn(), saveToLibraryAsync: jest.fn() }));
jest.mock('expo-image-manipulator', () => ({ manipulateAsync: jest.fn(), SaveFormat: { JPEG: 'jpeg' } }));

let mockFocused = true;
let mockPermission = { granted: true };
const mockLogin = jest.fn();
const mockTakePicture = jest.fn();
const today = new Date().toISOString();
const delivery = { _id: 'a', customer: { name: 'Test Customer', address: 'Test Street', phone: '12345' }, status: 'assigned', displayStatus: 'pending', scheduledTime: today };
const nav = () => ({ navigate: jest.fn(), setParams: jest.fn(), goBack: jest.fn(), isFocused: () => true });
function setup(component, data = [delivery]) {
  const initial = deliveriesReducer(undefined, { type: 'init' });
  const store = configureStore({ reducer: { deliveries: deliveriesReducer }, preloadedState: { deliveries: { ...initial, deliveries: data } } });
  render(<Provider store={store}>{component}</Provider>);
  return store;
}
beforeEach(async () => {
  mockFocused = true;
  jest.clearAllMocks();
  await offlineSyncService.configureAccount(null);
  await AsyncStorage.clear();
  driverService.getTodayDeliveries.mockResolvedValue([delivery]);
  deliveryService.getDelivery.mockResolvedValue(delivery);
  deliveryService.completeDelivery.mockResolvedValue({ success: true });
  deliveryService.updateDeliveryStatus.mockResolvedValue({ success: true });
  deliveryService.uploadPhoto.mockResolvedValue('https://test.invalid/photo.jpg');
  bagService.returnBag.mockResolvedValue({ success: true });
  mockPermission = { granted: true };
  jest.spyOn(Alert, 'alert').mockImplementation(() => {});
});
afterEach(() => { jest.restoreAllMocks(); jest.useRealTimers(); });

test('delivery list loads and opens details', async () => {
  const n = nav();
  setup(<DeliveriesScreen navigation={n} route={{ params: {} }} />);
  await waitFor(() => expect(driverService.getTodayDeliveries).toHaveBeenCalled());
  fireEvent.press(screen.getByText('Test Customer'));
  expect(n.navigate).toHaveBeenCalledWith('DeliveryDetails', expect.objectContaining({ deliveryId: 'a' }));
});
test('search matches visible nested customer name', async () => {
  setup(<DeliveriesScreen navigation={nav()} route={{ params: {} }} />);
  await waitFor(() => expect(driverService.getTodayDeliveries).toHaveBeenCalled());
  expect(screen.getByText('Test Customer')).toBeTruthy();
  fireEvent.changeText(screen.getByPlaceholderText(/Search by name/), 'Test Customer');
  expect(screen.getByText('Test Customer')).toBeTruthy();
});
test('completed collection is removed from active collections', async () => {
  const task = { ...delivery, type: 'Collection', status: 'completed', displayStatus: 'delivered' };
  driverService.getTodayDeliveries.mockResolvedValue([task]);
  setup(<DeliveriesScreen navigation={nav()} route={{ params: {} }} />, [task]);
  await waitFor(() => expect(driverService.getTodayDeliveries).toHaveBeenCalled());
  fireEvent.press(screen.getByText(/^Collection/));
  expect(screen.queryByText('Test Customer')).toBeNull();
});
test('tomorrow is visible alongside today after UAE 14:00', async () => {
  jest.useFakeTimers().setSystemTime(new Date('2026-10-13T10:05:00Z'));
  const currentDelivery = { ...delivery, scheduledTime: new Date().toISOString() };
  const tomorrow = { ...delivery, _id: 'b', customer: { name: 'Tomorrow Customer' }, scheduledTime: new Date(Date.now() + 86400000).toISOString() };
  driverService.getTodayDeliveries.mockResolvedValue([currentDelivery, tomorrow]);
  setup(<DeliveriesScreen navigation={nav()} route={{ params: {} }} />, [delivery, tomorrow]);
  await waitFor(() => expect(driverService.getTodayDeliveries).toHaveBeenCalled());
  expect(screen.getByText('Tomorrow Customer')).toBeTruthy();
});
test('replay updates local delivery status', async () => {
  await offlineSyncService.addToSyncQueue('a', 'completeDeliveryWithPhoto', { photo: { uri: 'file://a.jpg' }, proof: {} });
  // Replay uses api directly; spy only its operation to avoid external traffic.
  jest.spyOn(offlineSyncService, 'syncItem').mockImplementation(async item => offlineSyncService.updateSyncItemStatus(item.id, 'synced'));
  const s = setup(<DeliveriesScreen navigation={nav()} route={{ params: {} }} />);
  await waitFor(() => expect(s.getState().deliveries.syncQueue[0]?.status).toBe('synced'));
  expect(s.getState().deliveries.deliveries[0].displayStatus).toBe('delivered');
  expect(screen.queryByText('Test Customer')).toBeNull();
});
test('delivery details start camera then QR scanner on photo return', async () => {
  const n = nav();
  const route = { params: { deliveryId: 'a', delivery } };
  const s = configureStore({ reducer: { deliveries: deliveriesReducer } });
  const { rerender } = render(<Provider store={s}><DeliveryDetailsScreen navigation={n} route={route} /></Provider>);
  await waitFor(() => expect(deliveryService.getDelivery).toHaveBeenCalled());
  fireEvent.press(screen.getAllByText('Complete Delivery').at(-1));
  expect(n.navigate).toHaveBeenCalledWith('Camera', { deliveryId: 'a', source: 'complete-delivery' });
  rerender(<Provider store={s}><DeliveryDetailsScreen navigation={n} route={{ params: { ...route.params, capturedPhoto: { uri: 'file://a.jpg' }, photoSource: 'complete-delivery' } }} /></Provider>);
  expect(n.navigate).toHaveBeenCalledWith('QRScanner', { deliveryId: 'a', mode: 'delivery' });
});
test('scanned bag completes delivery with remote photo without reupload', async () => {
  setup(<DeliveryDetailsScreen navigation={nav()} route={{ params: { deliveryId: 'a', delivery: { ...delivery, deliveryPhoto: 'https://test.invalid/photo.jpg' }, scannedBagId: 'BAG_0042' } }} />);
  await waitFor(() => expect(deliveryService.completeDelivery).toHaveBeenCalled());
  expect(deliveryService.uploadPhoto).not.toHaveBeenCalled();
  expect(deliveryService.completeDelivery).toHaveBeenCalledWith('a', expect.objectContaining({ bagId: 'BAG_0042', proof: expect.objectContaining({ images: ['https://test.invalid/photo.jpg'] }) }));
  expect(deliveryService.completeDelivery.mock.calls[0][1].proof).not.toHaveProperty('cameraBinding');
  expect(screen.getByText('Synced to ops')).toBeTruthy();
});
test('HTTP 400 displays rejection without claiming offline success', async () => {
  deliveryService.completeDelivery.mockRejectedValue({ response: { status: 400, data: { message: 'Invalid bag' } } });
  setup(<DeliveryDetailsScreen navigation={nav()} route={{ params: { deliveryId: 'a', delivery: { ...delivery, deliveryPhoto: 'https://test.invalid/photo.jpg' }, scannedBagId: 'BAG_0042' } }} />);
  await waitFor(() => expect(Alert.alert).toHaveBeenCalledWith('Delivery not saved', 'Invalid bag'));
  expect(screen.queryByText('Saved offline — will sync when back online')).toBeNull();
  expect(await offlineSyncService.getSyncQueue()).toHaveLength(0);
});
test('storage failure displays error and does not claim offline success', async () => {
  deliveryService.uploadPhoto.mockRejectedValue(new Error('offline'));
  jest.spyOn(offlineSyncService, 'addToSyncQueue').mockRejectedValue(new Error('disk full'));
  setup(<DeliveryDetailsScreen navigation={nav()} route={{ params: { deliveryId: 'a', delivery: { ...delivery, deliveryPhoto: { uri: 'file://a.jpg' } }, scannedBagId: 'BAG_0042' } }} />);
  await waitFor(() => expect(Alert.alert).toHaveBeenCalledWith('Delivery not saved', 'disk full'));
  expect(screen.queryByText('Saved offline — will sync when back online')).toBeNull();
  expect(await offlineSyncService.getSyncQueue()).toHaveLength(0);
});
test('return bags: manual entry deduplicates and calls return API', async () => {
  setup(<BagReturnScreen />);
  fireEvent.press(screen.getByText('Scan Bag QR Code'));
  fireEvent.changeText(screen.getByPlaceholderText('BAG-0'), 'BAG_0042');
  fireEvent.press(screen.getByText('Add Bag ID'));
  fireEvent.press(screen.getByText('Add Bag ID'));
  expect(Alert.alert).toHaveBeenCalledWith('Already Scanned', expect.any(String));
  fireEvent.press(screen.getByText('Done Scanning'));
  fireEvent.press(screen.getByText('Done - Return 1 Bag'));
  await waitFor(() => expect(bagService.returnBag).toHaveBeenCalledWith('BAG-0042', '', null));
});
test('scanner confirms scan without claiming completion', () => {
  jest.useFakeTimers();
  const n = nav();
  setup(<QRScannerScreen navigation={n} route={{ params: { mode: 'delivery', deliveryId: 'a' } }} />);
  fireEvent.changeText(screen.getByPlaceholderText('BAG-0'), 'BAG-0042');
  fireEvent.press(screen.getByText('Submit Code'));
  expect(screen.queryByText('Delivery completed successfully')).toBeNull();
  expect(screen.getByText('Bag scanned. Submitting delivery proof next.')).toBeTruthy();
  expect(deliveryService.completeDelivery).not.toHaveBeenCalled();
  act(() => jest.advanceTimersByTime(1500));
  expect(n.navigate).toHaveBeenCalledWith(expect.objectContaining({ params: { deliveryId: 'a', scannedBagId: 'BAG_0042' } }));
});
test('camera handles denied permission', () => {
  mockPermission = { granted: false, canAskAgain: false };
  setup(<CameraScreen navigation={nav()} route={{ params: {} }} />);
  expect(screen.getByText('We need your permission to use the camera')).toBeTruthy();
});
test('login prevents empty credentials', () => {
  setup(<LoginScreen />);
  fireEvent.press(screen.getByText('Sign in'));
  expect(Alert.alert).toHaveBeenCalledWith('Error', 'Please enter both email and password');
  expect(mockLogin).not.toHaveBeenCalled();
});
test('photo upload failure saves full completion for replay', async () => {
  deliveryService.uploadPhoto.mockRejectedValue(new Error('offline'));
  setup(<DeliveryDetailsScreen navigation={nav()} route={{ params: { deliveryId: 'a', delivery: { ...delivery, deliveryPhoto: { uri: 'file://a.jpg' } }, scannedBagId: 'BAG_0042' } }} />);
  await waitFor(() => expect(screen.getByText('Saved offline — will sync when back online')).toBeTruthy());
  expect((await offlineSyncService.getSyncQueue())[0]).toEqual(expect.objectContaining({ deliveryId: 'a', action: 'completeDeliveryWithPhoto', data: expect.objectContaining({ photo: { uri: 'file://a.jpg' }, bagId: 'BAG_0042' }) }));
});
test('report failed stop sends reason and displays confirmation', async () => {
  setup(<DeliveryDetailsScreen navigation={nav()} route={{ params: { deliveryId: 'a', delivery } }} />);
  await waitFor(() => expect(deliveryService.getDelivery).toHaveBeenCalled());
  fireEvent.press(screen.getByText("Can't deliver? Report an issue"));
  fireEvent.press(screen.getByText('Wrong location'));
  fireEvent.changeText(screen.getByPlaceholderText('Anything ops should know'), 'incorrect address');
  fireEvent.press(screen.getByText('Report failed stop'));
  await waitFor(() => expect(screen.getByText('Reported failed')).toBeTruthy());
  expect(deliveryService.updateDeliveryStatus).toHaveBeenCalledWith('a', 'cancelled', expect.objectContaining({ failReason: 'location', note: 'incorrect address' }));
});
test('failed stop retry changes status to pending', async () => {
  const failed = { ...delivery, status: 'cancelled', displayStatus: 'cancelled' };
  deliveryService.getDelivery.mockResolvedValue(failed);
  setup(<DeliveryDetailsScreen navigation={nav()} route={{ params: { deliveryId: 'a', delivery: failed } }} />);
  await waitFor(() => expect(deliveryService.getDelivery).toHaveBeenCalled());
  fireEvent.press(screen.getByText('Retry this stop'));
  await waitFor(() => expect(deliveryService.updateDeliveryStatus).toHaveBeenCalledWith('a', 'pending', undefined));
  expect(screen.getAllByText('Complete Delivery').length).toBeGreaterThan(0);
});
test('offline bag return removes saved item and does not offer duplicate retry', async () => {
  bagService.returnBag.mockRejectedValue(new Error('offline'));
  setup(<BagReturnScreen />);
  fireEvent.press(screen.getByText('Scan Bag QR Code'));
  fireEvent.changeText(screen.getByPlaceholderText('BAG-0'), 'BAG_0042');
  fireEvent.press(screen.getByText('Add Bag ID'));
  fireEvent.press(screen.getByText('Done Scanning'));
  fireEvent.press(screen.getByText('Done - Return 1 Bag'));
  await waitFor(() => expect(Alert.alert).toHaveBeenCalledWith('Saved offline', expect.any(String)));
  expect(screen.queryByText('BAG-0042')).toBeNull();
  expect(await offlineSyncService.getSyncQueue()).toHaveLength(1);
});

test('failed list fetch still attempts saved delivery replay', async () => {
  driverService.getTodayDeliveries.mockRejectedValue(new Error('list unavailable'));
  await offlineSyncService.addToSyncQueue('a', 'completeDelivery', {});
  const replay = jest.spyOn(offlineSyncService, 'syncItem').mockImplementation(async item => offlineSyncService.updateSyncItemStatus(item.id, 'synced'));
  setup(<DeliveriesScreen navigation={nav()} route={{ params: {} }} />);
  await waitFor(() => expect(replay).toHaveBeenCalled());
});
test('rejected failed-stop report does not show a success confirmation', async () => {
  deliveryService.updateDeliveryStatus.mockRejectedValue({ response: { status: 400, data: { message: 'Report rejected' } } });
  setup(<DeliveryDetailsScreen navigation={nav()} route={{ params: { deliveryId: 'a', delivery } }} />);
  fireEvent.press(screen.getByText("Can't deliver? Report an issue"));
  fireEvent.press(screen.getByText('Wrong location'));
  fireEvent.press(screen.getByText('Report failed stop'));
  await waitFor(() => expect(Alert.alert).toHaveBeenCalledWith('Report not saved', 'Report rejected'));
  expect(screen.queryByText('Reported failed')).toBeNull();
});
test('rejected retry leaves the delivery failed', async () => {
  const failed = { ...delivery, status: 'cancelled', displayStatus: 'cancelled' };
  deliveryService.getDelivery.mockResolvedValue(failed);
  deliveryService.updateDeliveryStatus.mockRejectedValue({ response: { status: 400, data: { message: 'Retry rejected' } } });
  setup(<DeliveryDetailsScreen navigation={nav()} route={{ params: { deliveryId: 'a', delivery: failed } }} />);
  fireEvent.press(screen.getByText('Retry this stop'));
  await waitFor(() => expect(Alert.alert).toHaveBeenCalledWith('Retry not saved', 'Retry rejected'));
  expect(screen.getByText('Retry this stop')).toBeTruthy();
});


test('scanner releases camera and cancels pending navigation on blur', () => {
  jest.useFakeTimers();
  const n = nav();
  const store = configureStore({ reducer: { deliveries: deliveriesReducer } });
  const component = () => <Provider store={store}><QRScannerScreen navigation={n} route={{ params: { mode: 'delivery', deliveryId: 'a' } }} /></Provider>;
  const view = render(component());
  fireEvent.changeText(view.getByPlaceholderText('BAG-0'), 'BAG-0042');
  fireEvent.press(view.getByText('Submit Code'));
  mockFocused = false;
  view.rerender(component());
  expect(view.UNSAFE_queryByType('CameraView')).toBeNull();
  act(() => jest.advanceTimersByTime(1500));
  expect(n.navigate).not.toHaveBeenCalled();
});

const exampleActor = 'a'.repeat(24);
const exampleOrder = 'b'.repeat(24);

test.each([
  ['completeDelivery', 'pending'], ['completeDeliveryWithPhoto', 'pending'],
  ['completeDelivery', 'syncing'], ['completeDeliveryWithPhoto', 'failed'],
])('a stale detail refresh and returned QR cannot replace %s in %s state', async (action, status) => {
  await offlineSyncService.configureAccount(exampleActor);
  const cached = { ...delivery, _id: exampleOrder, status: 'delivered', displayStatus: 'delivered' };
  const item = await offlineSyncService.addToSyncQueue(exampleOrder, action, { photo: { uri: 'file://documents/saved.jpg' }, proof: {} });
  await offlineSyncService.updateSyncItemStatus(item.id, status, null, { retryable: true });
  deliveryService.getDelivery.mockResolvedValue({ ...cached, status: 'assigned', displayStatus: 'pending' });
  const n = nav();
  setup(<DeliveryDetailsScreen navigation={n} route={{ params: { deliveryId: exampleOrder, delivery: cached, scannedBagId: 'BAG_0042' } }} />);
  await waitFor(() => expect(screen.getByText('Saved offline — will sync when back online')).toBeTruthy());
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
  setup(<DeliveryDetailsScreen navigation={n} route={{ params: { deliveryId: exampleOrder, delivery: cached } }} />);
  await waitFor(() => expect(screen.getByText('Take photo first, then QR scanner opens automatically')).toBeTruthy());
  fireEvent.press(screen.getAllByText('Complete Delivery').at(-1));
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
  setup(<DeliveryDetailsScreen navigation={n} route={{ params: { deliveryId: exampleOrder, delivery: cached, scannedBagId: 'BAG_0042' } }} />);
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
  const files = new Set();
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
  const camera = render(<CameraScreen navigation={cameraNav} route={{ params: { deliveryId: exampleOrder, source: 'complete-delivery' } }} />);
  fireEvent(camera.UNSAFE_getByType('CameraView'), 'cameraReady');
  fireEvent.press(camera.getByLabelText('Take delivery photo'));
  await waitFor(() => expect(camera.getByText('Use Photo')).toBeTruthy());
  await act(async () => fireEvent.press(camera.getByText('Use Photo')));
  const accepted = cameraNav.navigate.mock.calls[0][0].params;
  expect(files.has(accepted.capturedPhoto.uri)).toBe(true);
  camera.unmount();
  wallClock.mockRestore();

  const order = { ...delivery, _id: exampleOrder };
  deliveryService.getDelivery.mockResolvedValue(order);
  const open = (navigation, extra = {}) => {
    const store = configureStore({ reducer: { deliveries: deliveriesReducer } });
    const detail = params => <Provider store={store}><DeliveryDetailsScreen navigation={navigation}
      route={{ params: { deliveryId: exampleOrder, delivery: order, ...params } }} /></Provider>;
    const view = render(detail(extra));
    return { ...view, scan: () => view.rerender(detail({ scannedBagId: 'BAG_0042' })) };
  };
  const initialNav = nav();
  const initial = open(initialNav, accepted);
  await waitFor(() => expect(initialNav.navigate).toHaveBeenCalledWith('QRScanner', expect.anything()));
  initial.unmount();
  expect(deliveryService.uploadPhoto).not.toHaveBeenCalled();

  // Restart with fresh navigation, component and Redux state. Only native storage survives.
  await offlineSyncService.configureAccount('c'.repeat(24));
  const otherNav = nav();
  const other = open(otherNav);
  await waitFor(() => expect(other.getByText('Take photo first, then QR scanner opens automatically')).toBeTruthy());
  fireEvent.press(other.getAllByText('Complete Delivery').at(-1));
  expect(otherNav.navigate).toHaveBeenCalledWith('Camera', expect.anything());
  other.unmount();

  await offlineSyncService.configureAccount(exampleActor);
  const reopenedNav = nav();
  const reopened = open(reopenedNav);
  await waitFor(() => expect(reopened.getByText('Continue to QR scan and submit delivery proof')).toBeTruthy());
  fireEvent.press(reopened.getAllByText('Complete Delivery').at(-1));
  expect(reopenedNav.navigate).toHaveBeenCalledWith('QRScanner', { deliveryId: exampleOrder, mode: 'delivery' });
  reopened.scan();
  await waitFor(() => expect(reopened.getByText('Synced to ops')).toBeTruthy());
  expect(deliveryService.uploadPhoto).toHaveBeenCalledWith({ uri: accepted.capturedPhoto.uri });
  expect(deliveryService.completeDelivery.mock.calls[0][1].proof).toMatchObject(accepted.capturedPhoto.capture.evidence);
  expect(Location.getCurrentPositionAsync).toHaveBeenCalledTimes(1);
  expect(files.has(accepted.capturedPhoto.uri)).toBe(false);
});
async function confirmCameraPhoto(failure, includeFix = true) {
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
  const store = configureStore({ reducer: { deliveries: deliveriesReducer } });
  const detail = extra => <Provider store={store}><DeliveryDetailsScreen navigation={n} route={{ params: { ...params, ...extra } }} /></Provider>;
  const view = render(detail({}));
  view.rerender(detail({ capturedPhoto: asset, photoSource: 'complete-delivery' }));
  await waitFor(() => expect(n.navigate).toHaveBeenCalledWith('QRScanner', expect.anything()));
  await act(async () => finish({ ...cached, deliveryPhoto: 'https://example.invalid/older.jpg' }));
  view.rerender(detail({ scannedBagId: 'BAG_0042' }));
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
  const { evidence } = await confirmCameraPhoto(failure);
  await waitFor(() => expect(screen.getByText('Saved offline — will sync when back online')).toBeTruthy());
  const [queued] = await offlineSyncService.getSyncQueue();
  expect(queued.data.proof).toMatchObject(evidence);
  expect(queued.data.location).toEqual(evidence.location);
  const originalSubmission = queued.data.proof.timestamp;
  await offlineSyncService.configureAccount('c'.repeat(24));
  expect(await offlineSyncService.getSyncQueue()).toEqual([]);
  await offlineSyncService.configureAccount(exampleActor);
  const post = jest.spyOn(api, 'post').mockRejectedValueOnce(new Error('still offline')).mockResolvedValue({ data: {} });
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

test.each(['online', 'upload', 'post'])('a later point and the original photo clock survive %s submission without a camera GPS receipt', async mode => {
  Location.requestForegroundPermissionsAsync.mockResolvedValueOnce({ status: 'granted' });
  Location.getCurrentPositionAsync.mockResolvedValueOnce({ coords: { latitude: 13, longitude: -14, accuracy: 6 }, timestamp: Date.now() });
  const { evidence } = await confirmCameraPhoto(mode, false);
  let payload;
  if (mode === 'online') {
    await waitFor(() => expect(deliveryService.completeDelivery).toHaveBeenCalled());
    payload = deliveryService.completeDelivery.mock.calls[0][1];
  } else {
    await waitFor(() => expect(screen.getByText('Saved offline — will sync when back online')).toBeTruthy());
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

test('switching account during upload frees the form and requests a new photo', async () => {
  let finishUpload;
  deliveryService.uploadPhoto.mockReturnValueOnce(new Promise(resolve => { finishUpload = resolve; }));
  const { n } = await confirmCameraPhoto();
  await offlineSyncService.configureAccount('c'.repeat(24));
  await act(async () => finishUpload('https://example.invalid/abandoned.jpg'));
  expect(deliveryService.completeDelivery).not.toHaveBeenCalled();
  expect(await offlineSyncService.getSyncQueue()).toEqual([]);
  fireEvent.press(screen.getByText('Complete Delivery', { exact: false }));
  expect(n.navigate).toHaveBeenLastCalledWith('Camera', { deliveryId: exampleOrder, source: 'complete-delivery' });
});

test('switching orders while uploading leaves the new order untouched and ready', async () => {
  let finishUpload;
  deliveryService.uploadPhoto.mockReturnValueOnce(new Promise(resolve => { finishUpload = resolve; }));
  const { view, store, n } = await confirmCameraPhoto();
  const next = { ...delivery, _id: 'd'.repeat(24) };
  deliveryService.getDelivery.mockResolvedValue(next);
  view.rerender(<Provider store={store}><DeliveryDetailsScreen navigation={n} route={{ params: { deliveryId: next._id, delivery: next } }} /></Provider>);
  await act(async () => finishUpload('https://example.invalid/abandoned.jpg'));
  expect(deliveryService.completeDelivery).not.toHaveBeenCalled();
  fireEvent.press(screen.getByText('Complete Delivery', { exact: false }));
  expect(n.navigate).toHaveBeenLastCalledWith('Camera', { deliveryId: next._id, source: 'complete-delivery' });
});

test('returning to the first stop cannot submit an upload from its previous visit', async () => {
  let finishUpload;
  deliveryService.uploadPhoto.mockReturnValueOnce(new Promise(resolve => { finishUpload = resolve; }));
  const { view, store, n, detail, asset } = await confirmCameraPhoto();
  const other = { ...delivery, _id: 'd'.repeat(24) };
  view.rerender(<Provider store={store}><DeliveryDetailsScreen navigation={n} route={{ params: { delivery: other } }} /></Provider>);
  view.rerender(detail({ capturedPhoto: { ...asset, uri: 'file://replacement.jpg' }, photoSource: 'complete-delivery' }));
  await act(async () => finishUpload('https://example.invalid/previous-visit.jpg'));
  expect(deliveryService.completeDelivery).not.toHaveBeenCalled();
  expect(await offlineSyncService.getSyncQueue()).toEqual([]);
  expect(Alert.alert).not.toHaveBeenCalledWith('Delivery not saved', expect.anything());
});
