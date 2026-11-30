import { driverService } from '../services/driverService';
import { getRepository } from './db';
import type { OfflineRepository } from './repository';

type DeliveryLike = { _id?: string; id?: string };

function asDeliveries(response: unknown): DeliveryLike[] {
  if (Array.isArray(response)) return response as DeliveryLike[];
  if (response && typeof response === 'object') {
    const record = response as { deliveries?: unknown; data?: unknown };
    if (Array.isArray(record.deliveries)) return record.deliveries as DeliveryLike[];
    if (Array.isArray(record.data)) return record.data as DeliveryLike[];
  }
  return [];
}

export async function prefetchTodayStops(driverId: string, runId: string, repo?: OfflineRepository): Promise<number> {
  const store = repo ?? await getRepository();
  const response = await driverService.getTodayDeliveries(driverId);
  const deliveries = asDeliveries(response);
  const fetchedAt = new Date().toISOString();
  await store.replaceRunStops(
    runId,
    deliveries.map((delivery, index) => ({
      deliveryId: String(delivery._id || delivery.id || `stop-${index}`),
      payload: delivery,
    })),
    fetchedAt
  );
  return deliveries.length;
}

export async function loadCachedStops(runId: string, repo?: OfflineRepository): Promise<unknown[]> {
  if (!runId) return [];
  const store = repo ?? await getRepository();
  const stops = await store.getRunStops(runId);
  return stops.map(stop => stop.payload);
}
