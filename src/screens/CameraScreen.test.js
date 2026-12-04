import React from 'react';
import { render, fireEvent, act, waitFor, userEvent } from '@testing-library/react-native';
import { Alert, Platform } from 'react-native';
import CameraScreen from './CameraScreen';
import * as ImageManipulator from 'expo-image-manipulator';
import { acceptProofPhoto, persistProofPhoto, deletePhotoFile } from '../services/photoStorage';
import * as Location from 'expo-location';
import { offlineSyncService } from '../services/offlineSyncService';
import * as MediaLibrary from 'expo-media-library';
import * as FileSystem from 'expo-file-system/legacy';
import { createDeliveryStackNavigation } from '../../scratchpad/navigation-fixture';

let mockFocused = true;
const mockCapture = jest.fn();
jest.mock('@react-navigation/native', () => ({ useIsFocused: () => mockFocused }));
jest.mock('@expo/vector-icons', () => ({ Ionicons: 'Ionicons' }));
jest.mock('expo-location', () => ({ Accuracy: { High: 4 }, requestForegroundPermissionsAsync: jest.fn(), getCurrentPositionAsync: jest.fn() }));
jest.mock('expo-camera', () => ({
  CameraView: require('react').forwardRef((props, ref) => {
    require('react').useImperativeHandle(ref, () => ({ takePictureAsync: mockCapture }));
    return require('react').createElement('CameraView', { ...props, testID: 'camera-preview' });
  }),
  useCameraPermissions: () => [{ granted: true }, jest.fn()],
}));
jest.mock('expo-file-system/legacy', () => ({ getInfoAsync: jest.fn(), deleteAsync: jest.fn().mockResolvedValue(undefined), getFreeDiskStorageAsync: jest.fn() }));
jest.mock('expo-image-manipulator', () => ({ manipulateAsync: jest.fn(), SaveFormat: { JPEG: 'jpeg' } }));
jest.mock('expo-media-library', () => ({ requestPermissionsAsync: jest.fn().mockResolvedValue({ granted: false }), saveToLibraryAsync: jest.fn() }));
jest.mock('../services/photoStorage', () => ({
  persistProofPhoto: jest.fn(), acceptProofPhoto: jest.fn(), deletePhotoFile: jest.fn().mockResolvedValue(),
}));
jest.mock('../utils/logger', () => ({ __esModule: true, default: { error: jest.fn(), warn: jest.fn() } }));

const props = () => ({ navigation: { popTo: jest.fn(), navigate: jest.fn(), goBack: jest.fn() }, route: { params: { source: 'complete-delivery' } } });
beforeEach(async () => {
  await offlineSyncService.configureAccount(null);
  jest.clearAllMocks();
  mockFocused = true;
  Platform.OS = 'android';
  FileSystem.getInfoAsync.mockResolvedValue({exists: true, size: 200 * 1024});
  FileSystem.getFreeDiskStorageAsync.mockResolvedValue(1024 * 1024 * 1024);
  MediaLibrary.requestPermissionsAsync.mockResolvedValue({ granted: false });
  mockCapture.mockResolvedValue({ uri: 'file://raw.jpg', width: 1600 });
  ImageManipulator.manipulateAsync.mockResolvedValue({ uri: 'file://compressed.jpg' });
  persistProofPhoto.mockResolvedValue({ uri: 'file://documents/delivery-photos/proof.jpg' });
  acceptProofPhoto.mockResolvedValue();
});
async function ready(view) { await fireEvent(view.getByTestId('camera-preview'), 'cameraReady'); }

test('caps native resolution, stores URI-only proof and cleans both temporary files', async () => {
  const p = props(); const view = await render(<CameraScreen {...p} />);
  expect(view.getByTestId('camera-preview').props.pictureSize).toBe('1600x1200');
  await ready(view); await fireEvent.press(view.getByLabelText('Take delivery photo'));
  await waitFor(() => expect(view.getByText('Use Photo')).toBeTruthy());
  expect(ImageManipulator.manipulateAsync).toHaveBeenCalledWith('file://raw.jpg', [{ resize: { width: 1024 } }], expect.objectContaining({ base64: false }));
  expect(deletePhotoFile).toHaveBeenCalledWith('file://raw.jpg');
  expect(deletePhotoFile).toHaveBeenCalledWith('file://compressed.jpg');
  await fireEvent.press(view.getByText('Use Photo'));
  expect(p.navigation.popTo).toHaveBeenCalledWith('DeliveryDetails', { capturedPhoto: { uri: 'file://documents/delivery-photos/proof.jpg' }, photoSource: 'complete-delivery' }, { merge: true });
  await view.unmount();
  expect(deletePhotoFile).not.toHaveBeenCalledWith('file://documents/delivery-photos/proof.jpg');
});

test('retake deletes unsubmitted proof and waits for fresh camera readiness', async () => {
  const view = await render(<CameraScreen {...props()} />); await ready(view);
  await fireEvent.press(view.getByLabelText('Take delivery photo'));
  await waitFor(() => expect(view.getByText('Retake')).toBeTruthy());
  await fireEvent.press(view.getByText('Retake'));
  expect(deletePhotoFile).toHaveBeenCalledWith('file://documents/delivery-photos/proof.jpg');
  expect(view.getByLabelText('Take delivery photo').props.accessibilityState.disabled).toBe(true);
});

test('locks overlapping captures and discards late results after blur', async () => {
  let resolve;
  mockCapture.mockReturnValue(new Promise(r => { resolve = r; }));
  const p = props(); const view = await render(<CameraScreen {...p} />); await ready(view);
  const shutter = view.getByLabelText('Take delivery photo');
  const user = userEvent.setup();
  await user.press(shutter);
  await user.press(shutter);
  await waitFor(() => expect(mockCapture).toHaveBeenCalledTimes(1));
  mockFocused = false; await view.rerender(<CameraScreen {...p} />);
  expect(view.queryByTestId('camera-preview')).toBeNull();
  await act(async () => resolve({ uri: 'file://late.jpg', width: 1600 }));
  expect(ImageManipulator.manipulateAsync).not.toHaveBeenCalled();
  expect(deletePhotoFile).toHaveBeenCalledWith('file://late.jpg');
});

test('does not upscale a smaller sensor image', async () => {
  mockCapture.mockResolvedValue({ uri: 'file://raw.jpg', width: 800 });
  const view = await render(<CameraScreen {...props()} />); await ready(view);
  await fireEvent.press(view.getByLabelText('Take delivery photo'));
  await waitFor(() => expect(view.getByText('Retake')).toBeTruthy());
  expect(ImageManipulator.manipulateAsync.mock.calls[0][1]).toEqual([]);
});

test('cleans a durable file created after the user has left during persistence', async () => {
  let resolve;
  persistProofPhoto.mockReturnValue(new Promise(r => { resolve = r; }));
  const p = props(); const view = await render(<CameraScreen {...p} />); await ready(view);
  // The user input finishes while the deliberately delayed private copy is pending.
  await userEvent.setup().press(view.getByLabelText('Take delivery photo'));
  await waitFor(() => expect(persistProofPhoto).toHaveBeenCalled());
  mockFocused = false; await view.rerender(<CameraScreen {...p} />);
  await act(async () => resolve({ uri: 'file://documents/late.jpg' }));
  expect(deletePhotoFile).toHaveBeenCalledWith('file://documents/late.jpg');
  expect(MediaLibrary.requestPermissionsAsync).not.toHaveBeenCalled();
});

test('captures remain private and never create unsolicited gallery copies', async () => {
  MediaLibrary.requestPermissionsAsync.mockResolvedValue({ granted: true });
  MediaLibrary.saveToLibraryAsync.mockRejectedValue(new Error('gallery unavailable'));
  const view = await render(<CameraScreen {...props()} />); await ready(view);
  await fireEvent.press(view.getByLabelText('Take delivery photo'));
  await waitFor(() => expect(view.getByText('Use Photo')).toBeTruthy());
  expect(MediaLibrary.saveToLibraryAsync).not.toHaveBeenCalled();
  expect(MediaLibrary.requestPermissionsAsync).not.toHaveBeenCalled();
});

test('low storage warns before taking a new photo and never alters existing proof', async () => {
  FileSystem.getFreeDiskStorageAsync.mockResolvedValue(1024);
  const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  const view = await render(<CameraScreen {...props()} />); await ready(view);
  try {
    await fireEvent.press(view.getByLabelText('Take delivery photo'));
    await waitFor(() => expect(alert).toHaveBeenCalledWith('Phone storage is low', expect.stringContaining('saved work')));
    expect(mockCapture).not.toHaveBeenCalled();
    expect(acceptProofPhoto).not.toHaveBeenCalled();
    expect(deletePhotoFile.mock.calls.every(([uri]) => !uri)).toBe(true);
  } finally { alert.mockRestore(); }
});

test('a photo that stays over the size cap never becomes accepted proof', async () => {
  FileSystem.getInfoAsync.mockResolvedValue({exists: true, size: 800 * 1024});
  const p = props();
  const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  const view = await render(<CameraScreen {...p} />); await ready(view);
  try {
    await fireEvent.press(view.getByLabelText('Take delivery photo'));
    await waitFor(() => expect(alert).toHaveBeenCalledWith('Photo not saved', expect.stringContaining('too large')));
    expect(persistProofPhoto).not.toHaveBeenCalled();
    expect(acceptProofPhoto).not.toHaveBeenCalled();
    expect(p.navigation.popTo).not.toHaveBeenCalled();
    expect(ImageManipulator.manipulateAsync).toHaveBeenCalledTimes(3);
  } finally { alert.mockRestore(); }
});

test.each([['complete-delivery', true], ['collection-door', true], ['collection-door', false]])(
  'retaking a %s photo returns the second exposure to its original stop (EXIF %s)', async (source, hasExif) => {
  const orderId = 'b'.repeat(24);
  const actorId = 'a'.repeat(24);
  const p = props();
  p.route.params.deliveryId = orderId;
  p.route.params.source = source;
  p.route.params.expectedScheduledTime = '2024-06-15T00:00:00+04:00';
  const shutterButton = source === 'collection-door' ? 'Take door photo' : 'Take delivery photo';
  const originalDelivery = { _id: orderId, type: 'Collection' };
  p.navigation = createDeliveryStackNavigation([
    { key: 'original-list', name: 'DeliveriesList' },
    { key: 'original-details', name: 'DeliveryDetails', params: { deliveryId: orderId, delivery: originalDelivery } },
    { key: 'active-camera', name: 'Camera', params: p.route.params },
  ]);
  await offlineSyncService.configureAccount(actorId);
  Location.requestForegroundPermissionsAsync.mockResolvedValue({ status: 'granted' });
  const start = Date.UTC(2024, 5, 15, 8, 30, 20);
  const now = jest.spyOn(Date, 'now').mockReturnValue(start);
  try {
    const shot = second => ({ width: 800, uri: 'file://original.jpg', exif: {
      DateTimeOriginal: '2024:06:15 08:30:' + second, OffsetTimeOriginal: '+00:00',
    } });
    const fix = (time, lat) => ({ timestamp: time, coords: { latitude: lat, longitude: -11, accuracy: 7 } });
    mockCapture.mockResolvedValueOnce(shot(20)).mockImplementationOnce(async () => {
      now.mockReturnValue(start + 2250);
      return hasExif ? shot(22) : { ...shot(22), exif: {} };
    });
    Location.getCurrentPositionAsync.mockResolvedValueOnce(fix(start, 11)).mockResolvedValueOnce(fix(start + 2000, 12));
    persistProofPhoto.mockResolvedValueOnce({ uri: 'file://first.jpg' }).mockResolvedValueOnce({ uri: 'file://second.jpg' });
    const view = await render(<CameraScreen {...p} />);
    await ready(view); await fireEvent.press(view.getByLabelText(shutterButton));
    await waitFor(() => expect(view.getByText('Retake')).toBeTruthy());
    await fireEvent.press(view.getByText('Retake'));
    expect(deletePhotoFile).toHaveBeenCalledWith('file://first.jpg');

    now.mockReturnValue(start + 2000);
    await ready(view); await fireEvent.press(view.getByLabelText(shutterButton));
    await waitFor(() => expect(view.getByText('Use Photo')).toBeTruthy());
    await act(async () => await fireEvent.press(view.getByText('Use Photo')));
    const asset = p.navigation.popTo.mock.calls[0][1].capturedPhoto;
    expect(mockCapture).toHaveBeenLastCalledWith(expect.objectContaining({ exif: true, base64: false, skipProcessing: true }));
    expect(Location.getCurrentPositionAsync).toHaveBeenCalledTimes(2);
    expect(asset.uri).toBe('file://second.jpg');
    if (source === 'collection-door') expect(asset.capture).toMatchObject({purpose:source,expectedScheduledTime:p.route.params.expectedScheduledTime});
    else expect(asset.capture.purpose).toBeUndefined();
    const capturedAt = new Date(start + 2000).toISOString();
    if (!hasExif) expect(asset.capture.evidence).toEqual({ photoSource: 'camera', cameraCaptureInterval: {
      orderId, actorId, startedAt: capturedAt, finishedAt: new Date(start + 2250).toISOString(),
    } });
    else expect(asset.capture.evidence).toEqual({ cameraBinding: { orderId, actorId, capturedAt }, photoSource: 'camera',
      photoCapturedAt: capturedAt, location: { lat: 12, lng: -11 }, handsetFix: { version: 1, observedAt: capturedAt, accuracyMetres: 7 } });
    const state = p.navigation.getState();
    expect(state.routes.map(({ key }) => key)).toEqual(['original-list', 'original-details']);
    expect(state.index).toBe(1);
    expect(state.routes[1].params.deliveryId).toBe(orderId);
    expect(state.routes[1].params.delivery).toBe(originalDelivery);
    expect(state.routes[1].params.capturedPhoto).toBe(acceptProofPhoto.mock.calls[0][0]);
    expect(p.navigation.navigate).not.toHaveBeenCalled();
    p.navigation.goBack();
    expect(p.navigation.getState().routes.map(({ key }) => key)).toEqual(['original-list']);
  } finally { now.mockRestore(); }
});

test('drops a photo after switching account before confirmation', async () => {
  const p = props();
  p.route.params.deliveryId = 'b'.repeat(24);
  await offlineSyncService.configureAccount('a'.repeat(24));
  Location.requestForegroundPermissionsAsync.mockResolvedValue({ status: 'denied' });
  const view = await render(<CameraScreen {...p} />);
  await ready(view); await fireEvent.press(view.getByLabelText('Take delivery photo'));
  await waitFor(() => expect(view.getByText('Use Photo')).toBeTruthy());
  await offlineSyncService.configureAccount('c'.repeat(24));
  await fireEvent.press(view.getByText('Use Photo'));
  expect(p.navigation.popTo).not.toHaveBeenCalled();
  expect(deletePhotoFile).toHaveBeenCalledWith('file://documents/delivery-photos/proof.jpg');
});

test('failed acceptance keeps the same photo available and advances only after a successful retry', async () => {
  const propsForStop = props();
  propsForStop.route.params.deliveryId = 'b'.repeat(24);
  await offlineSyncService.configureAccount('a'.repeat(24));
  acceptProofPhoto.mockRejectedValueOnce(new Error('storage full'));
  const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  try {
    const view = await render(<CameraScreen {...propsForStop} />);
    await ready(view);
    await fireEvent.press(view.getByLabelText('Take delivery photo'));
    await waitFor(() => expect(view.getByText('Use Photo')).toBeTruthy());
    await act(async () => await fireEvent.press(view.getByText('Use Photo')));
    expect(alert).toHaveBeenCalledWith('Photo not saved', expect.any(String));
    expect(propsForStop.navigation.popTo).not.toHaveBeenCalled();
    expect(deletePhotoFile).not.toHaveBeenCalledWith('file://documents/delivery-photos/proof.jpg');
    await act(async () => await fireEvent.press(view.getByText('Use Photo')));
    expect(acceptProofPhoto.mock.calls[1][0]).toBe(acceptProofPhoto.mock.calls[0][0]);
    expect(propsForStop.navigation.popTo).toHaveBeenCalledTimes(1);
  } finally { alert.mockRestore(); }
});

test('leaving the camera while acceptance commits preserves the file without late navigation', async () => {
  await offlineSyncService.configureAccount('a'.repeat(24));
  const p = props();
  p.route.params.deliveryId = 'b'.repeat(24);
  let finishSave;
  acceptProofPhoto.mockImplementationOnce(() => new Promise(resolve => { finishSave = resolve; }));
  const view = await render(<CameraScreen {...p} />);
  await ready(view);
  await fireEvent.press(view.getByLabelText('Take delivery photo'));
  await waitFor(() => expect(view.getByText('Use Photo')).toBeTruthy());
  await userEvent.setup().press(view.getByText('Use Photo'));
  await waitFor(() => expect(acceptProofPhoto).toHaveBeenCalled());
  expect(p.navigation.popTo).not.toHaveBeenCalled();
  await view.unmount();
  await act(async () => finishSave());
  expect(p.navigation.popTo).not.toHaveBeenCalled();
  expect(deletePhotoFile).not.toHaveBeenCalledWith('file://documents/delivery-photos/proof.jpg');
});
