export type OutboxStatus = 'pending' | 'syncing' | 'synced' | 'failed';

export type GpsPoint = {
  clientId: string;
  runId: string;
  lat: number;
  lng: number;
  accuracy: number | null;
  speed: number | null;
  heading: number | null;
  recordedAt: string;
  /** 0 unsynced, 1 accepted by the server, 2 kept locally without its own upload. */
  synced: number;
};

export type OutboxItem = {
  clientId: string;
  kind: string;
  resourceId: string;
  payload: Record<string, unknown>;
  status: OutboxStatus;
  attempts: number;
  nextAttemptAt: string | null;
  lastError: string | null;
  createdAt: string;
};

export type RunStop = {
  runId: string;
  deliveryId: string;
  payload: unknown;
  fetchedAt: string;
};

export type PhotoRecord = {
  clientId: string;
  deliveryId: string;
  localUri: string;
  bytes: number;
  status: string;
  serverUrl: string | null;
  createdAt: string;
};

export type LegacyQueueItem = {
  id: string;
  deliveryId: string;
  action: string;
  data: unknown;
  timestamp: string;
  status: string;
  retries?: number;
  error?: string | null;
  retryable?: boolean;
  lastAttempt?: string;
};
