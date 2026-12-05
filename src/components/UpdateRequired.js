import React from 'react';
import { Linking, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { colors, radii } from '../theme/matterTheme';
import { STORE_URL, STORE_WEB_URL } from '../services/updatePolicy';

export async function openStore(linking = Linking, updateUrl = null) {
  if (updateUrl) return linking.openURL(updateUrl);
  try {
    if (await linking.canOpenURL(STORE_URL)) return await linking.openURL(STORE_URL);
  } catch {}
  return linking.openURL(STORE_WEB_URL);
}

export default function UpdateRequired({ message, updateUrl = null, onUpdate = () => openStore(Linking, updateUrl) }) {
  return (
    <View style={styles.screen} accessibilityRole="alert">
      <Text style={styles.title}>Update required</Text>
      <Text style={styles.body}>{message || 'Update Delivery Driver to continue.'}</Text>
      <Text style={styles.note}>Deliveries already saved on this phone will still send.</Text>
      <TouchableOpacity style={styles.button} onPress={onUpdate} accessibilityRole="button" accessibilityLabel="Update the app">
        <Text style={styles.buttonText}>Update the app</Text>
      </TouchableOpacity>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg, justifyContent: 'center', paddingHorizontal: 28 },
  title: { color: colors.text, fontSize: 28, fontWeight: '700', marginBottom: 12 },
  body: { color: colors.text, fontSize: 17, lineHeight: 24, marginBottom: 12 },
  note: { color: colors.muted, fontSize: 15, lineHeight: 22, marginBottom: 32 },
  button: { backgroundColor: colors.lime, borderRadius: radii.sm, minHeight: 56, alignItems: 'center', justifyContent: 'center' },
  buttonText: { color: colors.bg, fontSize: 17, fontWeight: '700' },
});
