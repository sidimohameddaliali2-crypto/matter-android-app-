import { useEffect, useRef, useState } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { nanoid } from '@reduxjs/toolkit';
import { account, generation, locked } from '../services/deliveryQueueStorage';
import { isBagCode, toBagScanCode } from '../utils/bagId';

export function addCollectionLabel(draft, orderId, label, acquisition) {
  const bagId = toBagScanCode(label);
  if (!isBagCode(bagId) || !['qr', 'manual'].includes(acquisition?.method)) throw new Error('Read or enter a valid bag label.');
  if (draft.labels.some(item => item.bagId === bagId)) throw new Error('This label is already on this pickup.');
  if (draft.labels.length >= 100) throw new Error('A pickup can include up to 100 labels.');
  return { ...draft, labels: [...draft.labels, { orderId, bagId, ...acquisition }] };
}

export function collectionQuantities(draft) {
  if (draft.quantity !== '' && !/^([1-9]\d?|100)$/.test(draft.quantity)) {
    throw new Error('Enter 1 to 100 bags, or leave the quantity empty if it was not recorded.');
  }
  const reportedQuantity = draft.quantity === '' ? null : Number(draft.quantity);
  if (reportedQuantity !== null && reportedQuantity < draft.labels.length) {
    throw new Error('The reported quantity is smaller than the number of distinct labels.');
  }
  if (!draft.labels.length && !draft.unreadable) throw new Error('Add a label or record that a label is unreadable.');
  return { reportedQuantity, incompleteIdentification: draft.unreadable || (reportedQuantity !== null && reportedQuantity > draft.labels.length) };
}

export default function useCollectionCapture({ enabled, owner, orderId, session, scheduledTime }) {
  const key = enabled && owner && orderId ? 'collection_capture:' + JSON.stringify([owner, orderId]) : null;
  const live = useRef(null);
  const [view, setView] = useState(null);
  useEffect(() => {
    if (!key) return;
    const state = { key, session, draft: null, error: '', ready: false };
    live.current = state;
    locked(() => AsyncStorage.getItem(key)).then(raw => {
      if (live.current !== state) return;
      if (raw) {
        const saved = JSON.parse(raw);
        if (!Array.isArray(saved.labels) || !saved.operationId || typeof saved.quantity !== 'string') {
          throw new Error('The saved pickup draft could not be read.');
        }
        state.draft = saved;
      }
      state.ready = true;
      setView({ ...state });
    }).catch(() => {
      if (live.current !== state) return;
      state.error = 'Could not read the saved pickup on this phone.';
      setView({ ...state });
    });
    return () => { if (live.current === state) live.current = null; };
  }, [key, session]);
  const current = () => {
    const state = live.current;
    if (!state?.ready || state.key !== key || session !== generation || owner !== account) {
      throw new Error('This pickup is unavailable. Reopen the stop and try again.');
    }
    return state;
  };
  async function change(update) {
    const state = current();
    const previous = state.draft || { labels: [], quantity: '', unreadable: false, expectedScheduledTime: scheduledTime, operationId: 'mobile:' + nanoid() };
    const draft = update(previous);
    state.draft = draft;
    setView({ ...state });
    await locked(async () => {
      // The scoped key was fixed when the driver entered the evidence.
      await AsyncStorage.setItem(key, JSON.stringify(draft));
    }).catch(() => {
      if (live.current === state && state.draft === draft) {
        state.error = 'Could not save the pickup draft. Free storage and try again.';
        setView({ ...state });
      }
      throw new Error('Could not save the pickup draft.');
    });
    if (live.current === state && state.draft === draft) {
      state.error = '';
      setView({ ...state });
    }
  }
  async function submitted(operationId) {
    const state = current();
    if (state.draft?.operationId !== operationId) return;
    await locked(async () => {
      if (live.current !== state || session !== generation) return;
      await AsyncStorage.removeItem(key);
      state.draft = null;
      setView({ ...state });
    });
  }
  const visible = view?.key === key && view?.session === session ? view : null;
  return { draft: visible?.draft, ready: Boolean(visible?.ready), error: visible?.error, change, submitted };
}
