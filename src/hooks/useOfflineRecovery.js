import { useEffect } from 'react';
import { AppState } from 'react-native';
import NetInfo from '@react-native-community/netinfo';
import { useStore } from 'react-redux';
import { useAuth } from '../contexts/AuthContext';
import { offlineSyncService } from '../services/offlineSyncService';
import { onQueueAdded } from '../services/deliveryQueueStorage';
import { startOfflineRecovery } from '../services/offlineRecovery';
import { updateNetworkStatus } from '../services/networkStatus';
import { fetchDriverDeliveries, processSyncQueue } from '../store/deliveriesSlice';
import { IS_STAGING_BUILD, STAGING_API } from '../services/buildEnvironment';

// Keep the optional HTTP reachability fallback on staging too. Android normally
// reports native connectivity; this probe sends no driver credentials or data.
if (IS_STAGING_BUILD) NetInfo.configure({
  reachabilityUrl: `${STAGING_API}/health`,
  reachabilityMethod: 'HEAD',
  reachabilityTest: async response => response.status === 200,
  reachabilityRequestTimeout: 5000,
});

export default function useOfflineRecovery() {
  const { user } = useAuth();
  const store = useStore();
  const actorId = user?.id || user?._id;
  useEffect(() => {
    if (!actorId) return;
    const session = offlineSyncService.getSessionGeneration();
    return startOfflineRecovery({
      isCurrent: () => offlineSyncService.getAccountId() === String(actorId) &&
        offlineSyncService.getSessionGeneration() === session,
      getQueue: () => offlineSyncService.getSyncQueue(),
      sync: () => store.dispatch(processSyncQueue()).unwrap(),
      refresh: () => store.dispatch(fetchDriverDeliveries(actorId)).unwrap(),
      onQueueAdded,
      listenNetwork: listener => NetInfo.addEventListener(listener),
      getNetwork: () => NetInfo.fetch(),
      onNetwork: updateNetworkStatus,
      appState: AppState.currentState,
      listenAppState: listener => {
        const subscription = AppState.addEventListener('change', listener);
        return () => subscription.remove();
      },
    });
  }, [actorId, store]);
}
