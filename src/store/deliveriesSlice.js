import { createSlice, createAsyncThunk } from '@reduxjs/toolkit';
import { driverService } from '../services/driverService';
import { offlineSyncService } from '../services/offlineSyncService';
import { parseDeliveryResponse, attachDisplayStatus } from '../services/deliveryParser';
import { loadWorklist, saveWorklist, dubaiServiceDate, worklistRevision } from '../services/worklistCache';

const rememberQueueItem = (state, item) => {
  const existing = state.syncQueue.find(entry => entry.id === item.id);
  // A fast automatic sender can finish before the local-first thunk resolves.
  // Never replace its acknowledgement with the thunk's earlier pending copy.
  if ((existing?.revision || 0) > (item.revision || 0)) return;
  state.syncQueue = [...state.syncQueue.filter(entry => entry.id !== item.id), item];
};

const setLocalStatus = (state, id, status, syncState = null) => {
  for (const list of [state.deliveries, state.allDeliveries, state.history]) {
    const delivery = list.find(d => d._id === id || d.id === id);
    if (delivery) Object.assign(delivery, attachDisplayStatus({ ...delivery,
      serverStatus: syncState === 'synced' ? status : delivery.serverStatus || delivery.status, status,
      localSyncStatus: syncState,
    }));
  }
};
const applyQueue = (state, queue) => {
  for (const item of queue) {
    if (item.collectionOpen || (item.retryable === false && item.status !== 'synced')) {
      for (const list of [state.deliveries, state.allDeliveries, state.history]) {
        const delivery = list.find(d => (d._id || d.id) === item.deliveryId);
        if (delivery) Object.assign(delivery, attachDisplayStatus({ ...delivery,
          status: delivery.serverStatus || delivery.status, localSyncStatus: item.status }));
      }
      continue;
    }
    if (item.data?.proof?.type === 'bag_collection' && item.status !== 'synced') continue;
    if (item.action === 'completeDelivery' || item.action === 'completeDeliveryWithPhoto') {
      setLocalStatus(state, item.deliveryId, item.confirmedStatus || 'delivered', item.status);
    } else if (item.action === 'updateStatus') setLocalStatus(state, item.deliveryId, item.confirmedStatus || item.data.status, item.status);
  }
};
const syncSummary = (state, queue, error = null) => {
  state.syncQueue = queue;
  applyQueue(state, queue);
  state.syncStatus = error || queue.some(item => item.status === 'failed') ? 'error' : 'idle';
  state.syncError = error || (queue.some(item => item.status === 'waiting_auth')
    ? 'Sign in again to send your saved actions.'
    : queue.some(item => item.status === 'failed' && item.retryable === false)
      ? 'A saved action needs correction. Its evidence is still on this phone.'
      : queue.some(item => item.status === 'failed') ? 'Saved actions will retry automatically when a connection is available.' : null);
};
export const WORKLIST_REQUEST_SUPERSEDED = 'WORKLIST_REQUEST_SUPERSEDED';
// Async thunks
export const fetchDriverDeliveries = createAsyncThunk(
  'deliveries/fetchDriverDeliveries',
  async (driverId, { rejectWithValue, dispatch, requestId, getState }) => {
    const owner = offlineSyncService.getAccountId();
    const generation = offlineSyncService.getSessionGeneration();
    const staleRequest = () => {
      if (generation !== offlineSyncService.getSessionGeneration() || owner !== offlineSyncService.getAccountId()) {
        return { code: 'WORKLIST_ACCOUNT_CHANGED', message: 'Driver changed. Please refresh your worklist.' };
      }
      if (requestId !== getState().deliveries.requests.fetchDriverDeliveries) {
        return { code: WORKLIST_REQUEST_SUPERSEDED, message: 'A newer worklist request replaced this refresh.' };
      }
      return null;
    };
    let cached;
    let cacheError;
    try { cached = await loadWorklist(owner, driverId); } catch (error) { cacheError = error.message; }
    const staleBeforeRead = staleRequest();
    if (staleBeforeRead) return rejectWithValue(staleBeforeRead);
    const queue = await offlineSyncService.getSyncQueue();
    const staleAfterQueue = staleRequest();
    if (staleAfterQueue) return rejectWithValue(staleAfterQueue);
    const viewFor = (deliveries, savedQueue = queue) => {
      const view = { deliveries: deliveries.map(d => attachDisplayStatus({ ...d, serverStatus: d.status })), allDeliveries: [], history: [] };
      applyQueue(view, savedQueue);
      return view.deliveries;
    };
    if (cached && !getState().deliveries.worklistStatus) dispatch({ type: 'deliveries/worklistRestored', payload: { ...cached, deliveries: viewFor(cached.deliveries), queue }, meta: { requestId } });
    try {
      const sinceRevision = await worklistRevision(owner);
      const staleBeforeRequest = staleRequest();
      if (staleBeforeRequest) return rejectWithValue(staleBeforeRequest);
      const response = await driverService.getTodayDeliveries(driverId);
      const staleAfterResponse = staleRequest();
      if (staleAfterResponse) return rejectWithValue(staleAfterResponse);
      const { deliveries: rawDeliveries, meta } = parseDeliveryResponse(response);
      let deliveries = Array.isArray(rawDeliveries) ? rawDeliveries : [];
      const fetchedAt = new Date().toISOString();
      let warning = null;
      try {
        const saved = await saveWorklist(owner, driverId, deliveries, meta, Date.now(), sinceRevision);
        if (saved) deliveries = saved.deliveries;
      }
      catch { warning = 'Stops loaded, but this phone could not save them for offline use. Free storage and refresh.'; }
      const staleAfterSave = staleRequest();
      if (staleAfterSave) return rejectWithValue(staleAfterSave);
      const latestQueue = await offlineSyncService.getSyncQueue();
      const staleBeforeSuccess = staleRequest();
      if (staleBeforeSuccess) return rejectWithValue(staleBeforeSuccess);
      const view = { deliveries: deliveries.map(d => attachDisplayStatus({ ...d, serverStatus: d.status })), allDeliveries: [], history: [] };
      applyQueue(view, latestQueue);
      return { deliveries: view.deliveries, meta, queue: latestQueue, worklistStatus: {
        source: 'server', fetchedAt, serviceDate: dubaiServiceDate(), stale: false, warning,
      } };
    } catch (error) {
      const staleAfterFailure = staleRequest();
      if (staleAfterFailure) return rejectWithValue(staleAfterFailure);
      if ([401, 403].includes(error?.response?.status)) return rejectWithValue({ permissionDenied: true, message: 'Please sign in with permission to view these stops.' });
      if (cached) {
        const latestQueue = await offlineSyncService.getSyncQueue();
        const staleBeforeCache = staleRequest();
        if (staleBeforeCache) return rejectWithValue(staleBeforeCache);
        const latestCache = await loadWorklist(owner, driverId);
        const staleAfterCache = staleRequest();
        if (staleAfterCache) return rejectWithValue(staleAfterCache);
        return { ...latestCache, deliveries: viewFor(latestCache.deliveries, latestQueue), queue: latestQueue };
      }
      return rejectWithValue(cacheError || error.response?.data?.message || 'No saved stops are available. Connect once to load your worklist.');
    }
  }
);

export const fetchAllDeliveries = createAsyncThunk(
  'deliveries/fetchAllDeliveries',
  async (driverId, { rejectWithValue }) => {
    try {
      const response = await driverService.getDriverDeliveries(driverId);
      const { deliveries: rawDeliveries, meta } = parseDeliveryResponse(response);
      const deliveriesArray = Array.isArray(rawDeliveries) ? rawDeliveries : [];
      const deliveries = deliveriesArray.map(attachDisplayStatus);
      return { deliveries, meta };
    } catch (error) {
      return rejectWithValue(error.response?.data?.message || 'Failed to load deliveries');
    }
  }
);

// DELIVERY HISTORY - fetch completed deliveries with filtering
export const fetchDeliveryHistory = createAsyncThunk(
  'deliveries/fetchHistory',
  async ({ driverId, dateFrom, dateTo }, { rejectWithValue }) => {
    try {
      const response = await driverService.getDeliveryHistory(driverId, { dateFrom, dateTo });
      const { deliveries: rawDeliveries } = parseDeliveryResponse(response);
      const deliveriesArray = Array.isArray(rawDeliveries) ? rawDeliveries : [];
      return deliveriesArray;
    } catch (error) {
      return rejectWithValue(error.response?.data?.message || 'Failed to load history');
    }
  }
);

// Screen focus, foreground refresh and invalidations share the same read.
const activeWorklistReads = new WeakMap();
export const refreshDriverWorklist = (driverId, afterCurrent = false, mayRefresh = () => true) => dispatch => {
  const generation = offlineSyncService.getSessionGeneration();
  const existing = activeWorklistReads.get(dispatch);
  if (existing?.generation === generation && existing.driverId === driverId) {
    if (afterCurrent) existing.followUp = mayRefresh;
    return existing.promise;
  }
  const active = { generation, driverId, followUp: null };
  activeWorklistReads.set(dispatch, active);
  active.promise = (async () => {
    let result;
    try {
      do {
        active.followUp = null;
        try {
          result = await dispatch(fetchDriverDeliveries(driverId)).unwrap();
        } catch (error) {
          if (!active.followUp?.() || generation !== offlineSyncService.getSessionGeneration()) throw error;
        }
      } while (active.followUp?.() && generation === offlineSyncService.getSessionGeneration());
      return result;
    } finally {
      if (activeWorklistReads.get(dispatch) === active) activeWorklistReads.delete(dispatch);
    }
  })();
  return active.promise;
};

// Persist the original event before starting any network request. UI callers
// use background=true so the driver can continue immediately after the write.
export const completeDelivery = createAsyncThunk(
  'deliveries/complete',
  async ({ deliveryId, proof, photo, photoUrl, bagId, location, stopType, expectedScheduledTime, noBagsAvailable, reportedQuantity, incompleteIdentification, operationId, background = false }, { rejectWithValue }) => {
    const session = offlineSyncService.getSessionGeneration();
    try {
      if (noBagsAvailable === true && stopType !== 'Collection') throw new Error('No-bag reports are only available for Collection stops.');
      if (noBagsAvailable === true && (bagId || proof?.scannedBags?.length || proof?.bagAcquisitions?.length)) {
        throw new Error('A no-bag report cannot include collected bag labels. Keep the original scan for review.');
      }
      if (reportedQuantity != null && (!Number.isInteger(reportedQuantity) || reportedQuantity < 0 || reportedQuantity > 100 ||
          (noBagsAvailable === true ? reportedQuantity !== 0 : reportedQuantity === 0))) throw new Error('Invalid pickup quantity.');
      const payload = { status: 'delivered', proof,
        ...(stopType === 'Collection' && reportedQuantity !== undefined && { reportedQuantity }),
        ...(stopType === 'Collection' && incompleteIdentification !== undefined && { incompleteIdentification }),
        ...(stopType === 'Collection' && operationId && { operationId }), ...(photo && { photo }), ...(photoUrl && { photoUrl }),
        ...(bagId && { bagId }), ...(location && { location }), ...(stopType && { stopType }),
        ...(expectedScheduledTime && { expectedScheduledTime }), ...(noBagsAvailable === true && { noBagsAvailable: true }),
      };
      const item = await offlineSyncService.addToSyncQueue(deliveryId, photo ? 'completeDeliveryWithPhoto' : 'completeDelivery', payload, session);
      return await offlineSyncService.submitQueued(item, { background });
    } catch (error) { return rejectWithValue(error?.message || 'Could not save this action on the phone. Please try again.'); }
  }
);

export const updateDeliveryStatus = createAsyncThunk(
  'deliveries/updateStatus',
  async ({ deliveryId, status, proof, background = false }, { rejectWithValue }) => {
    try {
      const item = await offlineSyncService.addToSyncQueue(deliveryId, 'updateStatus', { status, proof });
      return await offlineSyncService.submitQueued(item, { background });
    } catch (error) { return rejectWithValue(error?.message || 'Could not save this action on the phone.'); }
  }
);

export const returnBag = createAsyncThunk(
  'deliveries/returnBag',
  async ({ bagId, notes, photoUrl, acquisition, eventId, occurredAt, occurredAtSource, background = false }, { rejectWithValue }) => {
    try {
      const item = await offlineSyncService.addToSyncQueue(bagId, 'returnBag', {
        bagId, notes, photoUrl, acquisition, eventId, occurredAt, occurredAtSource,
      });
      return await offlineSyncService.submitQueued(item, { background });
    } catch (error) { return rejectWithValue(error?.message || 'Could not save this collection on the phone.'); }
  }
);

// PROCESS SYNC QUEUE - sync all pending operations
export const processSyncQueue = createAsyncThunk(
  'deliveries/processSyncQueue',
  async (_, { rejectWithValue }) => {
    const session = offlineSyncService.getSessionGeneration();
    try {
      const result = await offlineSyncService.processSyncQueue();
      if (session !== offlineSyncService.getSessionGeneration()) return rejectWithValue('Session changed. Please refresh.');
      await offlineSyncService.clearSyncedItems();
      return result;
    } catch (error) {
      return rejectWithValue(error.message || 'Failed to sync');
    }
  }
);

// Slice
const deliveriesSlice = createSlice({
  name: 'deliveries',
  initialState: {
    deliveries: [],
    allDeliveries: [],
    history: [],
    meta: null,
    worklistStatus: null,
    loading: false,
    error: null,
    showTodayOnly: true,
    completedDeliveries: [],
    syncQueue: [],
    syncStatus: 'idle', // idle, syncing, error
    syncError: null,
    requests: {},
  },
  reducers: {
    toggleShowTodayOnly: (state) => {
      state.showTodayOnly = !state.showTodayOnly;
    },
    setShowTodayOnly: (state, action) => {
      state.showTodayOnly = action.payload;
    },
    markDeliveryCompleted: (state, action) => {
      if (!state.completedDeliveries.includes(action.payload)) {
        state.completedDeliveries.push(action.payload);
      }
    },
    clearCompletedDeliveries: (state) => {
      state.completedDeliveries = [];
    },
    clearError: (state) => {
      state.error = null;
    },
    queueReconciled: (state, action) => {
      syncSummary(state, action.payload.queue || state.syncQueue, action.payload.error);
    },
    worklistRestored: (state, action) => {
      if (state.requests.fetchDriverDeliveries !== action.meta.requestId) return;
      state.deliveries = action.payload.deliveries;
      state.meta = action.payload.meta;
      state.worklistStatus = action.payload.worklistStatus;
      if (action.payload.queue) syncSummary(state, action.payload.queue);
      state.loading = false;
    },
    setSyncQueue: (state, action) => {
      state.syncQueue = action.payload;
    },
    recordQueuedAction: (state, action) => {
      rememberQueueItem(state, action.payload);
      if (action.payload.status === 'collection_closed') {
        setLocalStatus(state, action.payload.deliveryId, action.payload.confirmedCollectionStatus);
      } else {
        applyQueue(state, [action.payload]);
      }
    },
    clearSyncError: (state) => {
      state.syncError = null;
    },
  },
  extraReducers: (builder) => {
    builder.addCase('session/reset', () => deliveriesSlice.getInitialState());
    builder
      // Fetch today's deliveries
      .addCase(fetchDriverDeliveries.pending, (state, action) => {
        if (!state.requests) state.requests = {};
        state.requests.fetchDriverDeliveries = action.meta.requestId;
        state.loading = !state.worklistStatus;
        state.error = null;
      })
      .addCase(fetchDriverDeliveries.fulfilled, (state, action) => {
        if (action.meta.requestId && state.requests?.fetchDriverDeliveries !== action.meta.requestId) return;
        state.loading = false;
        state.deliveries = action.payload.deliveries;
        state.meta = action.payload.meta;
        state.worklistStatus = action.payload.worklistStatus || null;
        if (action.payload.queue) syncSummary(state, action.payload.queue);
      })
      .addCase(fetchDriverDeliveries.rejected, (state, action) => {
        if (action.meta.requestId && state.requests?.fetchDriverDeliveries !== action.meta.requestId) return;
        state.loading = false;
        state.error = action.payload?.message || action.payload;
        if (action.payload?.permissionDenied) { state.deliveries = []; state.worklistStatus = null; }
      })
      // Fetch all deliveries
      .addCase(fetchAllDeliveries.pending, (state, action) => {
        if (!state.requests) state.requests = {};
        state.requests.fetchAllDeliveries = action.meta.requestId;
        state.loading = true;
        state.error = null;
      })
      .addCase(fetchAllDeliveries.fulfilled, (state, action) => {
        if (action.meta.requestId && state.requests?.fetchAllDeliveries !== action.meta.requestId) return;
        state.loading = false;
        state.allDeliveries = action.payload.deliveries;
        state.meta = action.payload.meta;
      })
      .addCase(fetchAllDeliveries.rejected, (state, action) => {
        if (action.meta.requestId && state.requests?.fetchAllDeliveries !== action.meta.requestId) return;
        state.loading = false;
        state.error = action.payload;
      })
      // Fetch delivery history
      .addCase(fetchDeliveryHistory.pending, (state, action) => {
        if (!state.requests) state.requests = {};
        state.requests.fetchDeliveryHistory = action.meta.requestId;
        state.loading = true;
        state.error = null;
      })
      .addCase(fetchDeliveryHistory.fulfilled, (state, action) => {
        if (action.meta.requestId && state.requests?.fetchDeliveryHistory !== action.meta.requestId) return;
        state.loading = false;
        state.history = action.payload;
      })
      .addCase(fetchDeliveryHistory.rejected, (state, action) => {
        if (action.meta.requestId && state.requests?.fetchDeliveryHistory !== action.meta.requestId) return;
        state.loading = false;
        state.error = action.payload;
      })
      // Complete delivery
      .addCase(completeDelivery.pending, (state, action) => {
        if (!state.requests) state.requests = {};
        state.requests.completeDelivery = [...(state.requests.completeDelivery || []), action.meta.requestId];
        state.syncStatus = 'syncing';
      })
      .addCase(completeDelivery.fulfilled, (state, action) => {
        if (action.meta.requestId && !state.requests?.completeDelivery?.includes(action.meta.requestId)) return;
        state.requests.completeDelivery = (state.requests.completeDelivery || []).filter(id => id !== action.meta.requestId);
        if (!action.payload?.collectionOpen && !(action.payload?.queued && action.meta.arg.proof?.type === 'bag_collection')) setLocalStatus(state, action.meta.arg.deliveryId, action.payload?.queueItem?.confirmedStatus || 'delivered', action.payload?.queueItem?.status || 'synced');
        if (action.payload?.queueItem) { rememberQueueItem(state, action.payload.queueItem); applyQueue(state, state.syncQueue); }
        state.syncStatus = 'idle';
        state.syncError = null;
      })
      .addCase(completeDelivery.rejected, (state, action) => {
        if (action.meta.requestId && !state.requests?.completeDelivery?.includes(action.meta.requestId)) return;
        state.requests.completeDelivery = (state.requests.completeDelivery || []).filter(id => id !== action.meta.requestId);
        state.syncStatus = 'error';
        state.syncError = action.payload;
      })
      // Update delivery status (fail / retry)
      .addCase(updateDeliveryStatus.pending, (state, action) => {
        if (!state.requests) state.requests = {};
        state.requests.updateDeliveryStatus = [...(state.requests.updateDeliveryStatus || []), action.meta.requestId];
        state.syncStatus = 'syncing';
      })
      .addCase(updateDeliveryStatus.fulfilled, (state, action) => {
        if (action.meta.requestId && !state.requests?.updateDeliveryStatus?.includes(action.meta.requestId)) return;
        state.requests.updateDeliveryStatus = (state.requests.updateDeliveryStatus || []).filter(id => id !== action.meta.requestId);
        setLocalStatus(state, action.meta.arg.deliveryId, action.meta.arg.status, action.payload?.queueItem?.status || 'synced');
        if (action.payload?.queueItem) { rememberQueueItem(state, action.payload.queueItem); applyQueue(state, state.syncQueue); }
        state.syncStatus = 'idle';
        state.syncError = null;
      })
      .addCase(updateDeliveryStatus.rejected, (state, action) => {
        if (action.meta.requestId && !state.requests?.updateDeliveryStatus?.includes(action.meta.requestId)) return;
        state.requests.updateDeliveryStatus = (state.requests.updateDeliveryStatus || []).filter(id => id !== action.meta.requestId);
        state.syncStatus = 'error';
        state.syncError = action.payload;
      })
      // Return bag
      .addCase(returnBag.pending, (state, action) => {
        if (!state.requests) state.requests = {};
        state.requests.returnBag = [...(state.requests.returnBag || []), action.meta.requestId];
        state.syncStatus = 'syncing';
      })
      .addCase(returnBag.fulfilled, (state, action) => {
        if (action.meta.requestId && !state.requests?.returnBag?.includes(action.meta.requestId)) return;
        state.requests.returnBag = (state.requests.returnBag || []).filter(id => id !== action.meta.requestId);
        if (action.payload?.queueItem) rememberQueueItem(state, action.payload.queueItem);
        state.syncStatus = 'idle';
        state.syncError = null;
      })
      .addCase(returnBag.rejected, (state, action) => {
        if (action.meta.requestId && !state.requests?.returnBag?.includes(action.meta.requestId)) return;
        state.requests.returnBag = (state.requests.returnBag || []).filter(id => id !== action.meta.requestId);
        state.syncStatus = 'error';
        state.syncError = action.payload;
      })
      // Process sync queue
      .addCase(processSyncQueue.pending, (state, action) => {
        if (!state.requests) state.requests = {};
        state.requests.processSyncQueue = action.meta.requestId;
        state.syncStatus = 'syncing';
      })
      .addCase(processSyncQueue.fulfilled, (state, action) => {
        if (action.meta.requestId && state.requests?.processSyncQueue !== action.meta.requestId) return;
        syncSummary(state, action.payload);
      })
      .addCase(processSyncQueue.rejected, (state, action) => {
        if (action.meta.requestId && state.requests?.processSyncQueue !== action.meta.requestId) return;
        state.syncStatus = 'error';
        state.syncError = action.payload;
      });
  },
});

export const {
  toggleShowTodayOnly,
  setShowTodayOnly,
  markDeliveryCompleted,
  clearCompletedDeliveries,
  clearError,
  setSyncQueue,
  recordQueuedAction,
  clearSyncError,
} = deliveriesSlice.actions;

export default deliveriesSlice.reducer;
