import React from 'react';
import { Alert } from 'react-native';
import { Provider } from 'react-redux';
import { configureStore } from '@reduxjs/toolkit';
import { render, waitFor, cleanup, act } from '@testing-library/react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import DeliveriesScreen from './DeliveriesScreen';
import api from '../services/api';
import { offlineSyncService as sync } from '../services/offlineSyncService';
import { saveWorklist } from '../services/worklistCache';
import deliveriesReducer, { fetchDriverDeliveries, WORKLIST_REQUEST_SUPERSEDED } from '../store/deliveriesSlice';

// Real screen, thunk, reducer, cache and queue. Only platform/context and HTTP
// boundaries are mocked, so focus plus return-route refreshes actually overlap.
const mockAuthState = { user: { id: 'driver-a' }, driverProfile: { id: 'profile-a' } };
jest.mock('../contexts/AuthContext', () => ({ useAuth: () => mockAuthState }));
jest.mock('@react-navigation/native', () => ({
  useFocusEffect: callback => require('react').useEffect(callback, [callback]),
}));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
jest.mock('../services/notificationService', () => ({ notificationService: {
  requestPermissions: jest.fn(), notifyNewDeliveries: jest.fn(),
} }));
jest.mock('../services/api', () => ({ __esModule: true, default: {
  get: jest.fn(), post: jest.fn(), put: jest.fn(), patch: jest.fn(), defaults: { baseURL: 'https://test.invalid/api' },
} }));
jest.mock('../utils/logger', () => ({ __esModule: true, default: { log: jest.fn(), warn: jest.fn(), error: jest.fn() } }));

let alert;
beforeEach(async () => {
  jest.clearAllMocks();
  for (const method of [api.get, api.post, api.put, api.patch]) method.mockReset().mockRejectedValue(new Error('offline'));
  await sync.configureAccount(null);
  await sync.adoptStorageAdapter(null);
  await AsyncStorage.clear();
  await sync.configureAccount('driver-a');
  await AsyncStorage.setItem('token', 'token-a');
  alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
});
afterEach(async () => {
  await cleanup();
  await sync.adoptStorageAdapter(null);
  jest.restoreAllMocks();
});

async function show(params) {
  const actions = [];
  const store = configureStore({ reducer: { deliveries: deliveriesReducer }, middleware: getDefault =>
    getDefault().concat(() => next => action => { actions.push(action); return next(action); }),
  });
  const navigation = { navigate: jest.fn(), setParams: jest.fn() };
  const view = await render(<Provider store={store}>
    <DeliveriesScreen navigation={navigation} route={{ params }} />
  </Provider>);
  return { view, store, actions, navigation };
}

test('focus plus return-route refresh restores cached collections without a false error alert', async () => {
  await saveWorklist('driver-a', 'profile-a', [{ _id: 'original-collection', type: 'Collection', status: 'assigned',
    customerName: 'Synthetic collection', scheduledTime: '2026-12-03T03:00:00.000Z' }], {});
  const saved = { id:'old-no-bag',operationId:'mobile:old-no-bag',deliveryId:'original-collection',action:'completeDelivery',
    timestamp:'2026-12-04T09:00:00.000Z',status:'pending',retries:0,
    data:{stopType:'Collection',noBagsAvailable:true,proof:{type:'bag_collection',timestamp:'2026-12-04T09:00:00.000Z'}} };
  await AsyncStorage.setItem('delivery_sync_queue:driver-a',JSON.stringify([saved]));
  const { view, store, actions, navigation } = await show({ refresh: true, openTab: 'collection' });
  await waitFor(() => expect(actions.filter(action => action.type === fetchDriverDeliveries.fulfilled.type)).toHaveLength(1));
  await waitFor(() => expect(actions.filter(action => action.type === 'deliveries/processSyncQueue/fulfilled')).toHaveLength(2));
  expect(actions.filter(action => action.type === fetchDriverDeliveries.pending.type)).toHaveLength(1);
  expect(actions.filter(action => action.type === fetchDriverDeliveries.rejected.type)).toHaveLength(0);
  expect(view.getByText('Synthetic collection')).toBeTruthy();
  expect(store.getState().deliveries.worklistStatus.source).toBe('cache');
  expect(navigation.setParams).toHaveBeenCalledWith({ refresh: undefined, openTab: undefined, completedDeliveryId: undefined });
  expect(alert).not.toHaveBeenCalled();
  expect(api.get).toHaveBeenCalledWith('/deliveries/driver/today');
  expect((await sync.getSyncQueue())[0]).toMatchObject({ id: saved.id, operationId: saved.operationId,
    timestamp: saved.timestamp, data: saved.data });
});

test('a superseded screen refresh cannot alert or replace the current authorized roster', async () => {
  let rejectOld;
  api.get.mockImplementationOnce(() => new Promise((resolve, reject) => { rejectOld = reject; }))
    .mockResolvedValueOnce({ data: { deliveries: [{ _id: 'current-stop', status: 'assigned', customerName: 'Current delivery' }] } });
  const { view, store, actions } = await show();
  await waitFor(() => expect(rejectOld).toBeDefined());
  await act(async () => {
    await store.dispatch(fetchDriverDeliveries('profile-a')).unwrap();
    rejectOld(Object.assign(new Error('Older read denied'), { response: { status: 403 } }));
  });
  await waitFor(() => expect(actions.filter(action => action.type === fetchDriverDeliveries.rejected.type)
    .map(action => action.payload?.code)).toEqual([WORKLIST_REQUEST_SUPERSEDED]));
  expect(view.getByText('Current delivery')).toBeTruthy();
  expect(store.getState().deliveries.worklistStatus.source).toBe('server');
  expect(alert).not.toHaveBeenCalled();
});

test.each([401, 403])('current HTTP%s still alerts and removes the restored private worklist', async status => {
  await saveWorklist('driver-a', 'profile-a', [{ _id: 'private-stop', status: 'assigned' }], {});
  api.get.mockRejectedValue(Object.assign(new Error('Denied'), { response: { status } }));
  const { store } = await show();
  await waitFor(() => expect(alert).toHaveBeenCalledWith('Error', 'Please sign in with permission to view these stops.'));
  expect(store.getState().deliveries.deliveries).toEqual([]);
  expect(store.getState().deliveries.worklistStatus).toBeNull();
});

test('a genuine offline load without a saved roster still displays its actionable error', async () => {
  const { store } = await show();
  await waitFor(() => expect(alert).toHaveBeenCalledWith('Error',
    'No saved stops are available. Connect once to load your worklist.'));
  expect(store.getState().deliveries.deliveries).toEqual([]);
});

test('an unreadable queue is not hidden as a superseded refresh', async () => {
  jest.spyOn(sync, 'getSyncQueue').mockRejectedValueOnce(new Error('Saved actions are unreadable. Keep this phone for recovery.'));
  await show();
  await waitFor(() => expect(alert).toHaveBeenCalledWith('Error', 'Saved actions are unreadable. Keep this phone for recovery.'));
  expect(api.get).not.toHaveBeenCalled();
});

test('a current cache write failure retains the server roster and a visible offline-storage warning', async () => {
  const setItem = AsyncStorage.setItem.getMockImplementation();
  jest.spyOn(AsyncStorage, 'setItem').mockImplementation((key, value) => key.startsWith('driver_worklist:v1:')
    ? Promise.reject(new Error('disk full')) : setItem(key, value));
  api.get.mockResolvedValue({ data: { deliveries: [{ _id: 'online-stop', status: 'assigned', customerName: 'Synthetic delivery' }] } });
  const { view, store } = await show();
  const warning = 'Stops loaded, but this phone could not save them for offline use. Free storage and refresh.';
  await waitFor(() => expect(view.getByText(warning)).toBeTruthy());
  expect(view.getByText('Synthetic delivery')).toBeTruthy();
  expect(store.getState().deliveries.worklistStatus.warning).toBe(warning);
  expect(alert).not.toHaveBeenCalled();
});
