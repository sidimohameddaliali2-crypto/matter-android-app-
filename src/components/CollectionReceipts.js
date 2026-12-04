import React, { useEffect, useState } from 'react';
import { Text, TouchableOpacity, View } from 'react-native';
import { recentCollectionReceipts } from '../services/worklistCache';

export default function CollectionReceipts({ owner, queue }) {
  const [open, setOpen] = useState(false);
  const [snapshot, setSnapshot] = useState(null);
  useEffect(() => {
    if (!open || !owner) return;
    let current = true;
    recentCollectionReceipts(owner).then(rows => {
      if (current) setSnapshot({ owner, rows });
    }).catch(() => { if (current) setSnapshot({ owner, error: true }); });
    return () => { current = false; };
  }, [open, owner, queue]);
  const data = snapshot?.owner === owner ? snapshot : null;
  return (
    <View className="py-2">
      <TouchableOpacity accessibilityRole="button" accessibilityState={{ expanded: open }}
        onPress={() => setOpen(previous => !previous)} className="p-3">
        <Text className="text-matterBlue font-bold">Recent pickup receipts</Text>
      </TouchableOpacity>
      {open && (data?.error ? <Text className="text-matterMuted">Could not read saved receipts.</Text>
        : !data ? <Text className="text-matterMuted">Loading receipts…</Text>
        : data.rows.length === 0 ? <Text className="text-matterMuted">No server receipts saved on this phone in the past two days.</Text>
        : data.rows.map(({ deliveryId, collectionDetails: details }) => (
          <View key={deliveryId} className="bg-matterCard rounded-xl p-3 mb-2">
            <Text className="text-matterText font-bold">{details.noBagsAvailable ? 'No-bag attempt' : details.partialReturn ? 'Partial pickup' : 'Pickup recorded'} · Synced</Text>
            <Text selectable className="text-matterMuted">Request {deliveryId}</Text>
            <Text className="text-matterMuted">Reported bags: {details.reportedQuantity ?? (details.noBagsAvailable ? 0 : 'Not recorded')}</Text>
            <Text className="text-matterMuted">Validated labels: {details.validatedLabelCount ?? (details.noBagsAvailable ? 0 : 'Not recorded')}</Text>
            <Text className="text-matterMuted">Attempt: {details.completionReceipt?.occurredAt || 'Not recorded'}</Text>
            <Text className="text-matterMuted">Server receipt: {details.completionReceipt?.receivedAt || 'Not recorded'}</Text>
          </View>
        )))}
    </View>
  );
}
