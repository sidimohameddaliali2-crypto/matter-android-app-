import { startOfflineRecovery } from './offlineRecovery';
const connected = { isConnected: true, isInternetReachable: true };
const disconnected = { isConnected: false };
const pending = () => ({ status: 'pending' });
let worker, queue, network, appState, added, current, sync, refresh, removers;
function start(initial = connected, overrides = {}) {
  removers = [jest.fn(), jest.fn(), jest.fn()];
  worker = startOfflineRecovery({
    isCurrent: () => current,
    getQueue: async () => queue,
    sync, refresh,
    listenNetwork: fn => { network = fn; return removers[0]; },
    listenAppState: fn => { appState = fn; return removers[1]; },
    onQueueAdded: fn => { added = fn; return removers[2]; },
    getNetwork: async () => initial,
    ...overrides,
  });
}
const settle = async () => { for (let i = 0; i < 15; i++) await Promise.resolve(); };
beforeEach(() => {
  jest.useFakeTimers(); current = true; queue = [pending()]; worker = null;
  sync = jest.fn(async () => { queue = []; }); refresh = jest.fn(async () => {});
});
afterEach(() => { worker?.(); jest.useRealTimers(); });

test('reconnection replays without visiting deliveries or pressing retry, then stops timers', async () => {
  start(disconnected); await settle(); await jest.advanceTimersByTimeAsync(100000);
  expect(sync).not.toHaveBeenCalled();
  network(connected); await jest.advanceTimersByTimeAsync(0);
  expect(sync).toHaveBeenCalledTimes(1); expect(refresh).toHaveBeenCalledTimes(1);
  expect(jest.getTimerCount()).toBe(0);
  network(connected); await jest.advanceTimersByTimeAsync(60000);
  expect(sync).toHaveBeenCalledTimes(1);
});

test('new queued work wakes an idle foreground worker', async () => {
  queue = []; start(); await settle(); await jest.advanceTimersByTimeAsync(0);
  expect(sync).not.toHaveBeenCalled(); expect(jest.getTimerCount()).toBe(0);
  queue.push(pending()); added(); await jest.advanceTimersByTimeAsync(0);
  expect(sync).toHaveBeenCalledTimes(1);
});

test('transient failures back off and retries pause offline and in background', async () => {
  sync.mockRejectedValueOnce(new Error('temporary'));
  start(); await settle(); await jest.advanceTimersByTimeAsync(0);
  await jest.advanceTimersByTimeAsync(4999); expect(sync).toHaveBeenCalledTimes(1);
  network(disconnected); await jest.advanceTimersByTimeAsync(60000);
  expect(sync).toHaveBeenCalledTimes(1);
  appState('background'); network(connected); await jest.advanceTimersByTimeAsync(60000);
  expect(sync).toHaveBeenCalledTimes(1);
  appState('active'); await jest.advanceTimersByTimeAsync(0);
  expect(sync).toHaveBeenCalledTimes(2); expect(jest.getTimerCount()).toBe(0);
});

test('queue additions during upload are serialized without overlapping replay', async () => {
  let finish;
  sync.mockImplementationOnce(async () => { await new Promise(resolve => { finish = resolve; }); queue.shift(); });
  start(); await settle(); await jest.advanceTimersByTimeAsync(0);
  expect(sync).toHaveBeenCalledTimes(1);
  queue.push(pending()); added(); network(disconnected); network(connected);
  await jest.advanceTimersByTimeAsync(0); expect(sync).toHaveBeenCalledTimes(1);
  finish(); await settle(); await jest.advanceTimersByTimeAsync(0);
  expect(sync).toHaveBeenCalledTimes(2); expect(jest.getTimerCount()).toBe(0);
});

test('review and rejected actions remain untouched without a retry loop', async () => {
  queue = [{ status: 'needs_review' }, { status: 'failed', retryable: false }];
  start(); await settle(); await jest.advanceTimersByTimeAsync(100000);
  expect(sync).not.toHaveBeenCalled(); expect(jest.getTimerCount()).toBe(0);
});

test('account change and disposal prevent stale completions refreshing a new session', async () => {
  let finish;
  sync.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  start(); await settle(); await jest.advanceTimersByTimeAsync(0);
  current = false; worker(); finish(); await settle(); await jest.advanceTimersByTimeAsync(100000);
  expect(refresh).not.toHaveBeenCalled(); expect(jest.getTimerCount()).toBe(0);
  for (const remove of removers) expect(remove).toHaveBeenCalled();
});

test('an ACK finishing in background refreshes the route on foreground without another upload', async () => {
  let finish;
  sync.mockImplementationOnce(async () => { await new Promise(resolve => { finish = resolve; }); queue = []; });
  start(); await settle(); await jest.advanceTimersByTimeAsync(0);
  appState('background'); finish(); await settle();
  expect(refresh).not.toHaveBeenCalled();
  appState('active'); await jest.advanceTimersByTimeAsync(0);
  expect(sync).toHaveBeenCalledTimes(1); expect(refresh).toHaveBeenCalledTimes(1);
});

test('persisted synced rows are cleaned up after restart without an idle retry loop', async () => {
  queue = [{ status: 'synced' }]; start(); await settle(); await jest.advanceTimersByTimeAsync(0);
  expect(sync).toHaveBeenCalledTimes(1); expect(jest.getTimerCount()).toBe(0);
});
