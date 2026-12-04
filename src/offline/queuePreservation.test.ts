import AsyncStorage from '@react-native-async-storage/async-storage';
import { offlineSyncService } from '../services/offlineSyncService';
import { MemoryOfflineRepository } from './memoryRepository';
import { createOutboxQueueStorage } from './queueStorage';

const key='delivery_sync_queue:preservation-owner';
beforeEach(async()=>{
  await offlineSyncService.adoptStorageAdapter(null);
  await AsyncStorage.clear();
  await offlineSyncService.configureAccount('preservation-owner');
});
afterEach(()=>offlineSyncService.adoptStorageAdapter(null));

test.each(['{','null','{}','[null]','[{"id":"incomplete","action":"returnBag"}]'])('corrupt AsyncStorage queue is never replaced by a new action: %s',async raw=>{
  await AsyncStorage.setItem(key,raw);
  await expect(offlineSyncService.addToSyncQueue('stop','returnBag',{bagId:'BAG-0001'})).rejects.toThrow();
  expect(await AsyncStorage.getItem(key)).toBe(raw);
});

test.each([null,{}, {id:'wrong',action:'returnBag',deliveryId:'stop',data:{}}, {id:'saved',action:'unknown',deliveryId:'stop',data:{}}])('malformed saved SQLite item is never filtered away: %j',async item=>{
  const repo=new MemoryOfflineRepository();
  await repo.enqueueOutbox({clientId:'saved',kind:'returnBag',resourceId:'stop',payload:{accountKey:key,ordinal:0,item},status:'pending',attempts:0,nextAttemptAt:null,lastError:null,createdAt:'2026-12-01T00:00:00Z'});
  const before=await repo.getOutbox('saved');
  const adapter=createOutboxQueueStorage(repo);
  await expect(adapter.read(key)).rejects.toThrow(/original data was kept/);
  await expect(adapter.write(key,[])).rejects.toThrow(/original data was kept/);
  await expect(adapter.remove(key)).rejects.toThrow(/original data was kept/);
  expect(await repo.getOutbox('saved')).toEqual(before);
});

test('invalid replacement input cannot clear a valid stored queue',async()=>{
  const repo=new MemoryOfflineRepository(),adapter=createOutboxQueueStorage(repo);
  const item={id:'one',action:'returnBag',deliveryId:'stop',data:{bagId:'BAG-0001'},timestamp:'2026-12-01T00:00:00Z',status:'pending'};
  await adapter.write(key,[item]);
  for(const invalid of [null,{},[item,null],[item,item]]){
    await expect(adapter.write(key,invalid as never)).rejects.toThrow();
    expect(await adapter.read(key)).toEqual([item]);
  }
});

test('a failed queue save preserves existing actions and does not claim the new action was saved',async()=>{
  const first=await offlineSyncService.addToSyncQueue('BAG-0001','returnBag',{bagId:'BAG-0001'});
  jest.mocked(AsyncStorage.setItem).mockRejectedValueOnce(new Error('storage full'));
  await expect(offlineSyncService.addToSyncQueue('BAG-0002','returnBag',{bagId:'BAG-0002'})).rejects.toThrow('storage full');
  expect(await offlineSyncService.getSyncQueue()).toEqual([first]);
});
