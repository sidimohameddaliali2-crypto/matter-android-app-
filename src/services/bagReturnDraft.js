import AsyncStorage from '@react-native-async-storage/async-storage';

const keyFor = owner => 'bag_return_draft:v1:' + JSON.stringify(String(owner));
let writes = Promise.resolve();
const locked = operation => { const result = writes.then(operation); writes = result.catch(() => {}); return result; };
const read = async owner => {
  if (!owner) return [];
  const value = JSON.parse(await AsyncStorage.getItem(keyFor(owner)) || '[]');
  if (!Array.isArray(value) || value.some(bag => !bag?.id || !bag.eventId || !bag.acquisition)) {
    throw new Error('Saved bag scans could not be read. Your original record was kept.');
  }
  return value;
};
export const loadBagDraft = owner => locked(() => read(owner));
export const updateBagDraft = (owner, update) => locked(async () => {
  if (!owner) throw new Error('Wait for your signed-in account before scanning.');
  const next = update(await read(owner));
  await AsyncStorage.setItem(keyFor(owner), JSON.stringify(next));
  return next;
});
