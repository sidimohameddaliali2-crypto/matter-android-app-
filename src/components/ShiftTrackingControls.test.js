import React from 'react';
import { AppState, Alert, PermissionsAndroid, Platform } from 'react-native';
import { render, fireEvent, waitFor } from '@testing-library/react-native';
import * as Location from 'expo-location';
import ShiftTrackingControls from './ShiftTrackingControls';
import { trackingService } from '../services/trackingService';

jest.mock('@react-navigation/native', () => ({ useIsFocused: () => true }));
jest.mock('expo-location', () => ({ getForegroundPermissionsAsync: jest.fn(), requestForegroundPermissionsAsync: jest.fn() }));
jest.mock('expo-constants', () => ({ __esModule: true, default: { expoConfig: { extra: { buildId: 'staging-fixture' } } } }));
jest.mock('../services/trackingService', () => ({ trackingEnabled: () => true, trackingService: {
  getStatus: jest.fn(), startShift: jest.fn(), stopShift: jest.fn(), requestUpload: jest.fn(),
} }));
const originalAppState = AppState.currentState;
beforeEach(() => {
  jest.clearAllMocks();
  AppState.currentState = 'active';
  Location.getForegroundPermissionsAsync.mockResolvedValue({ status: 'granted' });
  Location.requestForegroundPermissionsAsync.mockResolvedValue({ status: 'granted' });
  jest.spyOn(PermissionsAndroid, 'check').mockResolvedValue(true);
  jest.spyOn(PermissionsAndroid, 'request').mockResolvedValue('granted');
  jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  trackingService.getStatus.mockResolvedValue({ actualState: 'interrupted', desiredState: 'running', state: 'interrupted', pendingCount: 3 });
  trackingService.startShift.mockResolvedValue({});
  trackingService.stopShift.mockResolvedValue({});
});
afterEach(() => { AppState.currentState = originalAppState; jest.restoreAllMocks(); });

test('an interrupted shift resumes through native start without ending the persisted shift', async () => {
  const ui = render(<ShiftTrackingControls />);
  await waitFor(() => expect(ui.getByText('Resume shift')).toBeTruthy());
  fireEvent.press(ui.getByText('Resume shift'));
  await waitFor(() => expect(trackingService.startShift).toHaveBeenCalledTimes(1));
  expect(trackingService.stopShift).not.toHaveBeenCalled();
});
test('the driver can explicitly end an interrupted shift without resuming it', async () => {
  const ui = render(<ShiftTrackingControls />);
  await waitFor(() => expect(ui.getByText('End shift')).toBeTruthy());
  fireEvent.press(ui.getByText('End shift'));
  await waitFor(() => expect(trackingService.stopShift).toHaveBeenCalledWith('explicit_stop'));
  expect(trackingService.startShift).not.toHaveBeenCalled();
});
test('a running shift retains its normal stop behavior', async () => {
  trackingService.getStatus.mockResolvedValue({ actualState: 'running', desiredState: 'running', state: 'tracking', pendingCount: 0 });
  const ui = render(<ShiftTrackingControls />);
  await waitFor(() => expect(ui.getByText('Stop shift')).toBeTruthy());
  fireEvent.press(ui.getByText('Stop shift'));
  await waitFor(() => expect(trackingService.stopShift).toHaveBeenCalledWith('explicit_stop'));
  expect(Location.requestForegroundPermissionsAsync).not.toHaveBeenCalled();
});

test('starting with existing grants avoids permission windows before the native start', async () => {
  jest.replaceProperty(Platform, 'OS', 'android');
  jest.spyOn(Platform, 'Version', 'get').mockReturnValue(33);
  const ui = render(<ShiftTrackingControls />);
  await waitFor(() => expect(ui.getByText('Resume shift')).toBeTruthy());
  fireEvent.press(ui.getByText('Resume shift'));
  await waitFor(() => expect(trackingService.startShift).toHaveBeenCalledTimes(1));
  expect(Location.requestForegroundPermissionsAsync).not.toHaveBeenCalled();
  expect(PermissionsAndroid.check).toHaveBeenCalledWith(PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS);
  expect(PermissionsAndroid.request).not.toHaveBeenCalled();
});

test('a newly granted foreground permission starts only while the app remains active', async () => {
  Location.getForegroundPermissionsAsync.mockResolvedValue({ status: 'undetermined' });
  const ui = render(<ShiftTrackingControls />);
  await waitFor(() => expect(ui.getByText('Resume shift')).toBeTruthy());
  fireEvent.press(ui.getByText('Resume shift'));
  await waitFor(() => expect(trackingService.startShift).toHaveBeenCalledTimes(1));
  expect(Location.requestForegroundPermissionsAsync).toHaveBeenCalledTimes(1);
});

test('leaving the app while granting location never starts tracking later', async () => {
  Location.getForegroundPermissionsAsync.mockResolvedValue({ status: 'undetermined' });
  Location.requestForegroundPermissionsAsync.mockImplementation(async () => {
    AppState.currentState = 'background';
    return { status: 'granted' };
  });
  const ui = render(<ShiftTrackingControls />);
  await waitFor(() => expect(ui.getByText('Resume shift')).toBeTruthy());
  fireEvent.press(ui.getByText('Resume shift'));
  await waitFor(() => expect(Alert.alert).toHaveBeenCalledWith('Shift tracking', expect.stringContaining('Return to Profile')));
  expect(trackingService.startShift).not.toHaveBeenCalled();
  AppState.currentState = 'active';
  expect(trackingService.startShift).not.toHaveBeenCalled();
});

test('denied location leaves the shift stopped', async () => {
  Location.getForegroundPermissionsAsync.mockResolvedValue({ status: 'denied' });
  Location.requestForegroundPermissionsAsync.mockResolvedValue({ status: 'denied' });
  const ui = render(<ShiftTrackingControls />);
  await waitFor(() => expect(ui.getByText('Resume shift')).toBeTruthy());
  fireEvent.press(ui.getByText('Resume shift'));
  await waitFor(() => expect(Alert.alert).toHaveBeenCalledWith('Shift tracking', expect.stringContaining('Location permission')));
  expect(trackingService.startShift).not.toHaveBeenCalled();
});
