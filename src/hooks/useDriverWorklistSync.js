import { useCallback, useEffect, useRef } from 'react';
import { AppState } from 'react-native';
import NetInfo from '@react-native-community/netinfo';
import { useDispatch } from 'react-redux';
import { io } from 'socket.io-client';
import { useAuth } from '../contexts/AuthContext';
import api from '../services/api';
import { offlineSyncService } from '../services/offlineSyncService';
import { refreshDriverWorklist } from '../store/deliveriesSlice';

const MAX_AGE_MS = 25_000;

export default function useDriverWorklistSync() {
  const { user, driverProfile, sessionToken } = useAuth();
  const dispatch = useDispatch();
  const invalidate = useRef(null);
  const owner = user?.id || user?._id;
  const driverId = driverProfile?.id || owner;
  useEffect(() => {
    if (!owner || !sessionToken || user.role !== 'driver') return;
    const generation = offlineSyncService.getSessionGeneration();
    let alive = true;
    let foreground = AppState.currentState === 'active';
    let online = true;
    let socket;
    let timer;
    const current = () => alive && foreground && online &&
      offlineSyncService.getSessionGeneration() === generation && offlineSyncService.getAccountId() === String(owner);
    const refresh = (afterCurrent = true) => {
      if (current()) dispatch(refreshDriverWorklist(driverId, afterCurrent, current)).catch(() => {});
    };
    invalidate.current = refresh;
    function stop() {
      clearInterval(timer);
      timer = null;
      if (socket) {
        socket.removeAllListeners();
        socket.disconnect();
        socket = null;
      }
    }
    function start() {
      if (!current() || socket) return;
      // React Native 0.77's URL.origin getter throws. Keep the configured
      // HTTP scheme, host and port and discard only its API path.
      const origin = /^(https?:\/\/[^/?#@]+)(?:[/?#]|$)/i.exec(api.defaults.baseURL)?.[1];
      if (!origin) return;
      socket = io(origin + '/driver-sync', {
        path: '/socket.io', auth: { token: sessionToken }, autoConnect: false, forceNew: true,
      });
      const attached = socket;
      const changed = () => { if (socket === attached) refresh(); };
      socket.on('connect', changed);
      socket.on('worklist:invalidate', changed);
      socket.on('connect_error', error => {
        // Let the authenticated HTTP request run the normal session flow.
        if (socket === attached && error.message === 'Not authorized') refresh(false);
      });
      socket.connect();
      refresh(false);
      timer = setInterval(() => refresh(false), MAX_AGE_MS);
    }
    start();
    const app = AppState.addEventListener('change', state => {
      foreground = state === 'active';
      if (foreground) start(); else stop();
    });
    const unsubscribe = NetInfo.addEventListener(state => {
      // A private backend may be reachable even when an external reachability
      // probe is blocked. The roster read determines whether data is fresh.
      online = state.isConnected !== false;
      if (online) start(); else stop();
    });
    return () => {
      alive = false;
      invalidate.current = null;
      unsubscribe();
      app.remove();
      stop();
    };
  }, [dispatch, owner, driverId, sessionToken, user?.role]);
  return useCallback(() => invalidate.current?.(), []);
}
