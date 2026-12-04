import { driverService } from '../services/driverService';
import { MemoryOfflineRepository } from './memoryRepository';
import { loadCachedStops, prefetchTodayStops } from './prefetch';

jest.mock('../services/driverService', () => ({
  driverService: { getTodayDeliveries: jest.fn() },
}));

test('start-run prefetch stores today stops for offline reads', async () => {
  const repo = new MemoryOfflineRepository();
  (driverService.getTodayDeliveries as jest.Mock).mockResolvedValue([
    { _id: 'del-1', customerName: 'Leila' },
    { id: 'del-2', customerName: 'Omar' },
  ]);
  await expect(prefetchTodayStops('driver-1', 'run-1', repo)).resolves.toBe(2);
  await expect(loadCachedStops('run-1', repo)).resolves.toEqual([
    { _id: 'del-1', customerName: 'Leila' },
    { id: 'del-2', customerName: 'Omar' },
  ]);
});
