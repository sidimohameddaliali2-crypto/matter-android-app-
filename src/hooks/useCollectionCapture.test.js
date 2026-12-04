import AsyncStorage from '@react-native-async-storage/async-storage';
import { act, renderHook, waitFor } from '@testing-library/react-native';
import { configureAccount, generation } from '../services/deliveryQueueStorage';
import useCollectionCapture, { addCollectionLabel, collectionQuantities } from './useCollectionCapture';

test('a pickup draft reopens with distinct original evidence, date and operation ID under the same account', async () => {
  await AsyncStorage.clear();
  await configureAccount('owner-a');
  const props = { enabled: true, owner: 'owner-a', orderId: 'stop', session: generation, scheduledTime: '2026-12-03T20:00:00Z' };
  const mounted = await renderHook(() => useCollectionCapture(props));
  await waitFor(() => expect(mounted.result.current.ready).toBe(true));
  const scan = { method: 'qr', scannedAt: '2026-12-04T02:00:00Z' };
  const entry = { method: 'manual', enteredAt: '2026-12-04T02:01:00Z' };
  await act(async () => {
    await mounted.result.current.change(draft => addCollectionLabel(draft, 'stop', 'BAG_0011', scan));
    await mounted.result.current.change(draft => addCollectionLabel(draft, 'stop', 'BAG-0012', entry));
    await mounted.result.current.change(draft => ({ ...draft, quantity: '3' }));
  });
  const saved = mounted.result.current.draft;
  expect(() => addCollectionLabel(saved, 'stop', 'bag-0011', entry)).toThrow('already');
  expect(collectionQuantities(saved)).toEqual({ reportedQuantity: 3, incompleteIdentification: true });
  expect(collectionQuantities({ ...saved, quantity: '' })).toEqual({ reportedQuantity: null, incompleteIdentification: false });
  expect(() => collectionQuantities({ ...saved, quantity: '1' })).toThrow('smaller');
  await mounted.unmount();
  const reopened = await renderHook(() => useCollectionCapture({ ...props, scheduledTime: '2026-12-04T20:00:00Z' }));
  await waitFor(() => expect(reopened.result.current.draft).toEqual(saved));
  expect(saved.labels).toEqual([{ bagId: 'BAG_0011', orderId: 'stop', ...scan }, { bagId: 'BAG_0012', orderId: 'stop', ...entry }]);
  expect(saved.expectedScheduledTime).toBe(props.scheduledTime);
  await reopened.unmount();
  await configureAccount('owner-b');
  const other = await renderHook(() => useCollectionCapture({ ...props, owner: 'owner-b', session: generation }));
  await waitFor(() => expect(other.result.current.ready).toBe(true));
  expect(other.result.current.draft).toBeNull();
  await other.unmount();
});
