import React, { useCallback, useRef, useState } from 'react';
import { Text, TouchableOpacity, View } from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import { bagService } from '../services/bagService';

export default function PendingHandovers() {
  const [bags, setBags] = useState([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const submitting = useRef(false);
  const request = useRef(0);
  const focused = useRef(false);

  const load = useCallback(async () => {
    const id = ++request.current;
    try {
      const pending = await bagService.pendingHandovers();
      if (id === request.current) {
        setBags(pending);
        setError('');
      }
    } catch {
      if (id === request.current) {
        setBags([]);
        setError('Could not check pending bag handovers. Connect and refresh.');
      }
    }
  }, []);
  useFocusEffect(useCallback(() => {
    focused.current = true;
    setBusy(submitting.current);
    load();
    return () => { focused.current = false; request.current++; };
  }, [load]));

  const accept = async bag => {
    if (submitting.current) return;
    submitting.current = true;
    const started = request.current;
    setBusy(true);
    try {
      await bagService.acceptHandover(bag);
      if (focused.current) await load();
    } catch (e) {
      // The server may have accepted before the connection failed. Reload
      // custody before offering the same versioned action again.
      if (!focused.current || started !== request.current) return;
      setBags([]);
      setError(e.response?.data?.message || 'Acceptance could not be confirmed. Refresh before trying again.');
    } finally {
      submitting.current = false;
      if (focused.current) setBusy(false);
    }
  };

  return (
    <View className="mt-4">
      <Text className="font-bold text-matterText">Bag handovers</Text>
      {error ? <Text className="text-matterDanger">{error}</Text> : null}
      {bags.length > 0 && <Text className="text-matterMuted">Check the printed ID and accept each bag you physically received.</Text>}
      {bags.map(bag => (
        <TouchableOpacity key={bag._id} disabled={busy} onPress={() => accept(bag)} className="py-3">
          <Text className="font-bold text-matterBlue">I received {bag.bagId}</Text>
        </TouchableOpacity>
      ))}
      <TouchableOpacity disabled={busy} onPress={load} className="py-2">
        <Text className="text-matterBlue">Refresh pending handovers</Text>
      </TouchableOpacity>
    </View>
  );
}
