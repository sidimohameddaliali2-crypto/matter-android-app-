export const hasRetryableWork = queue => queue.some(item => item.status === 'synced' ||
  (item.status !== 'needs_review' && item.status !== 'collection_closed' && item.retryable !== false));

// One foreground worker per authenticated session. No polling when idle,
// disconnected or backgrounded. Upload replay itself also serializes by account.
export function startOfflineRecovery({ isCurrent, getQueue, sync, refresh, onQueueAdded,
  listenNetwork, getNetwork, listenAppState, appState = 'active', onNetwork = () => {},
  setTimer = setTimeout, clearTimer = clearTimeout }) {
  let stopped = false, running = false, dirty = false, timer = null, attempt = 0, refreshNeeded = false;
  let foreground = appState == null || appState === 'active', online = null, revision = 0;
  const valid = () => !stopped && isCurrent();
  const allowed = () => valid() && foreground && online !== false;
  const cancel = () => { if (timer !== null) clearTimer(timer); timer = null; };
  const schedule = delay => {
    cancel();
    if (allowed()) timer = setTimer(() => { timer = null; void run(); }, delay);
  };
  const wake = () => {
    cancel();
    if (!allowed()) return;
    if (running) { dirty = true; return; }
    schedule(0);
  };
  const run = async () => {
    if (!allowed() || running) return;
    running = true; dirty = false;
    let pending = false;
    try {
      const queue = await getQueue();
      if (!allowed()) return;
      if (!hasRetryableWork(queue)) {
        if (refreshNeeded) { await refresh(); refreshNeeded = false; }
        attempt = 0; return;
      }
      await sync();
      refreshNeeded = true;
      if (!allowed()) return;
      pending = hasRetryableWork(await getQueue());
      // Refresh from the server after replay; never turn a review into a
      // successful collection merely because its photo reached the server.
      await refresh();
      refreshNeeded = false;
    } catch { pending = true; }
    finally {
      running = false;
      if (!allowed()) return;
      if (dirty) { schedule(0); }
      else if (pending) { schedule(Math.min(5000 * 2 ** Math.min(attempt++, 4), 60000)); }
      else { attempt = 0; }
    }
  };
  const network = state => {
    revision += 1;
    onNetwork(state);
    const next = state?.isConnected !== false && state?.isInternetReachable !== false;
    const changed = online !== next;
    online = next;
    if (!next) cancel();
    else if (changed) { attempt = 0; wake(); }
  };
  const unsubscribeNetwork = listenNetwork(network);
  const unsubscribeState = listenAppState(state => {
    const next = state === 'active';
    const resumed = next && !foreground;
    foreground = next;
    if (!next) cancel();
    else if (resumed) { attempt = 0; wake(); }
  });
  const unsubscribeQueue = onQueueAdded(wake);
  const initialRevision = revision;
  Promise.resolve().then(getNetwork).then(state => {
    if (valid() && revision === initialRevision) { network(state); wake(); }
  }).catch(() => { if (valid()) wake(); });
  return () => {
    stopped = true; cancel(); unsubscribeNetwork(); unsubscribeState(); unsubscribeQueue();
  };
}
