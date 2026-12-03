import React from 'react';
import { View, Text } from 'react-native';
import { useSelector } from 'react-redux';
import { colors } from '../theme/matterTheme';

export default function DeliveryDataNotice() {
  const { dataSource, savedAt, cacheWarning } = useSelector(state => state.deliveries);
  const saved = dataSource === 'saved';
  const missing = dataSource === 'unavailable';
  if (!saved && !missing && !cacheWarning) return null;
  const text = cacheWarning || (missing ? 'No saved delivery list. Connect to load your stops.' :
    `Showing saved stops${savedAt ? ` · updated ${new Date(savedAt).toLocaleString()}` : ''}. Assignment changes require a connection.`);
  return <View accessibilityRole="text" style={{ padding: 12, marginVertical: 8, borderRadius: 12, backgroundColor: colors.card }}>
    <Text style={{ color: colors.muted, fontSize: 14 }}>{text}</Text>
  </View>;
}
