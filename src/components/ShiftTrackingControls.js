import React, { useEffect, useState } from 'react';
import { AppState, View, Text, TouchableOpacity, Alert, PermissionsAndroid, Platform } from 'react-native';
import * as Location from 'expo-location';
import Constants from 'expo-constants';
import { useIsFocused } from '@react-navigation/native';
import { trackingEnabled, trackingService } from '../services/trackingService';

export default function ShiftTrackingControls() {
  const isFocused = useIsFocused();
  const [status, setStatus] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!trackingEnabled() || !isFocused) return;
    let live = true;
    const refresh = async () => {
      if (AppState.currentState !== 'active') return;
      try { const next = await trackingService.getStatus(); if (live) { setStatus(next); setError(''); } }
      catch (e) { if (live) setError(e.message); }
    };
    refresh();
    const timer = setInterval(refresh, 5000);
    const subscription = AppState.addEventListener('change', refresh);
    return () => { live = false; clearInterval(timer); subscription.remove(); };
  }, [isFocused]);
  if (!trackingEnabled()) return null;
  const running = status?.actualState === 'running';
  const interrupted = status?.desiredState === 'running' && ['interrupted', 'failed'].includes(status?.actualState);
  const primaryAction = running || (status?.desiredState === 'running' && !interrupted) ? 'stop' : interrupted ? 'resume' : 'start';
  const change = async (action) => {
    if (busy) return;
    setBusy(true);
    try {
      if (action === 'stop') await trackingService.stopShift('explicit_stop');
      else {
        let permission = await Location.getForegroundPermissionsAsync();
        if (permission.status !== 'granted') permission = await Location.requestForegroundPermissionsAsync();
        if (permission.status !== 'granted') throw new Error('Location permission is required to start a shift.');
        if (Platform.OS === 'android' && Platform.Version >= 33) {
          const notificationPermission = PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS;
          if (!(await PermissionsAndroid.check(notificationPermission))) await PermissionsAndroid.request(notificationPermission);
        }
        if (AppState.currentState !== 'active') throw new Error('Return to Profile and tap Start shift again when the app is open.');
        await trackingService.startShift();
      }
      setStatus(await trackingService.getStatus());
      setError('');
    } catch (e) { setError(e.message); Alert.alert('Shift tracking', e.message); }
    finally { setBusy(false); }
  };
  return <View style={{ padding: 16, marginTop: 20, backgroundColor: '#132142', borderRadius: 16 }}>
    <Text style={{ color: 'white', fontWeight: '700' }}>Staging shift tracking</Text>
    <Text style={{ color: '#e2e8f0', marginTop: 8 }}>{status?.state || status?.actualState || 'Checking tracking…'}</Text>
    <Text style={{ color: '#e2e8f0' }}>Last fix: {Number.isFinite(status?.fixAgeMs) ? `${Math.round(status.fixAgeMs / 1000)} seconds ago` : 'Unavailable'}</Text>
    <Text style={{ color: '#e2e8f0' }}>Last fix accuracy: {Number.isFinite(status?.lastFix?.accuracy) ? `${Math.round(status.lastFix.accuracy)} metres` : 'Unavailable'}</Text>
    {!!status?.error && <Text accessibilityRole="alert" style={{ color: '#fca5a5' }}>{status.error}</Text>}
    <Text style={{ color: '#e2e8f0' }}>Tracking events awaiting upload: {status?.pendingCount ?? '—'} events</Text>
    <Text style={{ color: '#e2e8f0' }}>Upload: {status?.uploadState || 'Checking…'}</Text>
    {!!status?.blockedCount && <Text accessibilityRole="alert" style={{ color: '#fca5a5' }}>{status.blockedCount} events need attention. Original evidence is retained.</Text>}
    <Text style={{ color: '#e2e8f0' }}>Last tracking acknowledgement: {status?.lastAcknowledgedAt || 'Not available'}</Text>
    {status?.notificationPermissionGranted === false && <Text style={{ color: '#fca5a5' }}>Notifications are disabled. Enable them in Android settings to see the tracking notification.</Text>}
    <Text style={{ color: '#e2e8f0' }}>Tracking uploads confirm location storage. Delivery actions sync separately.</Text>
    <TouchableOpacity onPress={async () => { try { setStatus(await trackingService.requestUpload()); } catch (e) { setError(e.message); } }} style={{ paddingVertical: 12 }}>
      <Text style={{ color: '#c4e85a' }}>Retry upload</Text>
    </TouchableOpacity>
    {!!error && <Text accessibilityRole="alert" style={{ color: '#fca5a5' }}>{error}</Text>}
    <TouchableOpacity onPress={() => change(primaryAction)} disabled={busy || !status} style={{ padding: 14, marginTop: 10, backgroundColor: '#c4e85a', borderRadius: 16 }}>
      <Text style={{ textAlign: 'center', fontWeight: '700' }}>{busy ? 'Working…' : primaryAction === 'stop' ? 'Stop shift' : primaryAction === 'resume' ? 'Resume shift' : 'Start shift'}</Text>
    </TouchableOpacity>
    {interrupted && <TouchableOpacity onPress={() => change('stop')} disabled={busy} style={{ padding: 12 }}>
      <Text style={{ color: '#e2e8f0', textAlign: 'center' }}>End shift</Text>
    </TouchableOpacity>}
    <Text selectable style={{ color: '#cbd5e1', marginTop: 10 }}>Build: {Constants.expoConfig.extra.buildLabel}</Text>
  </View>;
}
