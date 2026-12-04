import { AppState } from 'react-native';
import NetInfo from '@react-native-community/netinfo';
import { offlineSyncService } from './offlineSyncService';

// The action queue has its own sender. GPS/photo flushing never substituted for
// delivery/collection acknowledgement. Pause timers when Android backgrounds us;
// foreground and network transitions resume the original owner's saved events.
export function createActionSyncScheduler({
  service = offlineSyncService, publish = (_result) => {}, appState = AppState, network = NetInfo,
  setTimer = setTimeout, clearTimer = clearTimeout, now = Date.now,
} = {}) {
  let active = appState.currentState !== 'background';
  let reachable = true;
  let disposed = false;
  let timer = null;
  let flight = null;
  let dirty = false;
  const cancel = () => { if (timer !== null) clearTimer(timer); timer = null; };
  const schedule = (delay = 0) => {
    if (disposed || !active || !reachable || !service.getAccountId()) return;
    if (flight) { dirty = true; return; }
    cancel();
    timer = setTimer(() => { timer = null; void run(); }, delay);
  };
  const run = () => {
    if (flight) return flight;
    if (disposed || !active || !reachable || !service.getAccountId()) return Promise.resolve();
    const generation = service.getSessionGeneration();
    const ownerId = service.getAccountId();
    flight = (async () => {
      let queue = [];
      try {
        queue = await service.processSyncQueue({ automatic: true });
        if (generation !== service.getSessionGeneration() || disposed) return;
        publish({ queue, ownerId, generation });
        await service.clearSyncedItems();
      } catch (error) {
        if (generation === service.getSessionGeneration() && !disposed) publish({ error: error?.message || 'Could not read saved actions.', ownerId, generation });
      } finally {
        flight = null;
        if (disposed || generation !== service.getSessionGeneration()) { schedule(); return; }
        const retry = queue.filter(item => ['pending', 'syncing', 'failed'].includes(item.status) && item.retryable !== false);
        if (dirty) { dirty = false; schedule(250); }
        else if (retry.length) {
          const earliest = Math.min(...retry.map(item => Date.parse(item.nextAttemptAt || '') || now()));
          schedule(Math.max(1000, earliest - now()));
        }
      }
    })();
    return flight;
  };
  const unsubQueue = service.subscribe(event => { if (event.type !== 'processed') schedule(); });
  const stateListener = appState.addEventListener('change', state => {
    active = state === 'active';
    if (active) schedule(); else cancel();
  });
  const unsubNetwork = network.addEventListener(state => {
    const wasReachable = reachable;
    reachable = state.isConnected !== false && state.isInternetReachable !== false;
    if (!reachable) cancel();
    else if (!wasReachable) schedule();
  });
  schedule();
  return {
    run,
    dispose() { disposed = true; cancel(); unsubQueue(); stateListener.remove(); unsubNetwork(); },
  };
}
