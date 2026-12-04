import { AppState } from 'react-native';
import { act, renderHook } from '@testing-library/react-native';
import NetInfo from '@react-native-community/netinfo';
import { io } from 'socket.io-client';
import { useAuth } from '../contexts/AuthContext';
import { useDispatch } from 'react-redux';
import { refreshDriverWorklist } from '../store/deliveriesSlice';
import { offlineSyncService as sync } from '../services/offlineSyncService';
import useDriverWorklistSync from './useDriverWorklistSync';

jest.mock('socket.io-client', () => ({ io: jest.fn() }), { virtual: true });
jest.mock('react-redux', () => ({ useDispatch: jest.fn() }));
jest.mock('../contexts/AuthContext', () => ({ useAuth: jest.fn() }));
jest.mock('../services/api', () => ({ defaults: { baseURL: 'http://127.0.0.1:4011/api' } }));
jest.mock('../services/offlineSyncService', () => ({ offlineSyncService: { getAccountId: jest.fn(), getSessionGeneration: jest.fn() } }));
jest.mock('../store/deliveriesSlice', () => ({ refreshDriverWorklist: jest.fn() }));
jest.mock('@react-native-community/netinfo', () => ({ addEventListener: jest.fn() }));

test('foreground subscription follows the current owner, missed events, suspension and revoked sessions', async () => {
  jest.useFakeTimers();
  const priorState = AppState.currentState;
  AppState.currentState = 'active';
  let appChange, networkChange;
  const remove = jest.fn(), unsubscribe = jest.fn();
  jest.spyOn(AppState, 'addEventListener').mockImplementation((event, cb) => { appChange = cb; return { remove }; });
  NetInfo.addEventListener.mockImplementation(cb => { networkChange = cb; return unsubscribe; });
  const sockets = [];
  io.mockImplementation(() => {
    const handlers = {};
    const socket = { on: (event, handler) => { handlers[event] = handler; }, handlers,
      connect: jest.fn(), disconnect: jest.fn(), removeAllListeners: jest.fn() };
    sockets.push(socket);
    return socket;
  });
  useAuth.mockReturnValue({ user: { id: 'owner-a', role: 'driver' }, sessionToken: 'fixture-token' });
  sync.getAccountId.mockReturnValue('owner-a');
  sync.getSessionGeneration.mockReturnValue(1);
  const dispatch = jest.fn(() => Promise.resolve());
  useDispatch.mockReturnValue(dispatch);
  const hook = await renderHook(useDriverWorklistSync);
  try {
    expect(io).toHaveBeenCalledTimes(1);
    expect(io).toHaveBeenCalledWith('http://127.0.0.1:4011/driver-sync', expect.objectContaining({ path: '/socket.io', auth: { token: 'fixture-token' } }));
    const first = sockets[0];
    await act(() => { first.handlers.connect(); first.handlers['worklist:invalidate'](); hook.result.current(); });
    expect(refreshDriverWorklist.mock.calls.map(call => call[1])).toEqual([false, true, true, true]);
    await act(() => { jest.advanceTimersByTime(25_000); });
    expect(dispatch).toHaveBeenCalledTimes(5);
    await act(() => appChange('background'));
    expect(first.disconnect).toHaveBeenCalledTimes(1);
    await act(() => { first.handlers['worklist:invalidate'](); jest.advanceTimersByTime(30_000); });
    expect(dispatch).toHaveBeenCalledTimes(5);
    await act(() => appChange('active'));
    expect(io).toHaveBeenCalledTimes(2);
    await act(() => { networkChange({ isConnected: false }); networkChange({ isConnected: true }); });
    expect(io).toHaveBeenCalledTimes(3);
    const before = dispatch.mock.calls.length;
    sync.getSessionGeneration.mockReturnValue(2);
    await act(() => sockets.at(-1).handlers['worklist:invalidate']());
    expect(dispatch).toHaveBeenCalledTimes(before);
    useAuth.mockReturnValue({});
    await hook.rerender();
    expect(sockets.at(-1).disconnect).toHaveBeenCalledTimes(1);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(remove).toHaveBeenCalledTimes(1);
  } finally {
    await hook.unmount();
    AppState.currentState = priorState;
    jest.restoreAllMocks();
    jest.useRealTimers();
  }
});
