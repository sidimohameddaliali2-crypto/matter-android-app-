// screens/BagReturnScreen.js
import React, { useEffect, useRef, useState } from 'react';
import { View, Text, TouchableOpacity, FlatList, Alert, Modal, ActivityIndicator, TextInput, Platform, StyleSheet } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { CameraView, useCameraPermissions } from 'expo-camera';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useIsFocused } from '@react-navigation/native';
import { useDispatch, useSelector } from 'react-redux';
import { offlineSyncService } from '../services/offlineSyncService';
import { loadBagDraft, updateBagDraft } from '../services/bagReturnDraft';
import { returnBag } from '../store/deliveriesSlice';
import { isBagCode, toBagResourceId, bagAcquisition, returnEvidence, hasBagExceptions } from '../utils/bagId';
import { colors } from '../theme/matterTheme';

const BagReturnScreen = () => {
  const dispatch = useDispatch();
  const isFocused = useIsFocused();
  const syncQueue = useSelector(state => state.deliveries.syncQueue);
  const ownerId = offlineSyncService.getAccountId();
  const [draftReady, setDraftReady] = useState(false);
  const insets = useSafeAreaInsets();
  const [scannedBags, setScannedBags] = useState([]);
  const [showScanner, setShowScanner] = useState(false);
  const [isProcessing, setIsProcessing] = useState(false);
  const [permission, requestPermission] = useCameraPermissions();
  const permissionRequested = useRef(false);
  const lastCameraRead = useRef(0);
  const submitting = useRef(false);
  const [manualCode, setManualCode] = useState('');
  const [isFlashOn, setIsFlashOn] = useState(false);
  const [cameraUnavailable, setCameraUnavailable] = useState(false);
  const cameraReady = Boolean(showScanner && isFocused && permission?.granted && !cameraUnavailable);
  const cameraActive = useRef(false);
  cameraActive.current = cameraReady;
  useEffect(() => {
    let active = true;
    setDraftReady(false);
    setScannedBags([]);
    setManualCode('');
    setShowScanner(false);
    setIsFlashOn(false);
    loadBagDraft(ownerId).then(bags => {
      if (active && ownerId === offlineSyncService.getAccountId()) { setScannedBags(bags); setDraftReady(true); }
    }).catch(error => { if (active) Alert.alert('Saved scans unavailable', error.message); });
    return () => { active = false; };
  }, [ownerId]);
  const saveDraft = async change => {
    const generation = offlineSyncService.getSessionGeneration();
    const bags = await updateBagDraft(ownerId, change);
    if (generation !== offlineSyncService.getSessionGeneration()) throw new Error('Driver changed. Scans stayed with the original account.');
    setScannedBags(bags);
    return bags;
  };


  const askCameraPermission = async () => {
    permissionRequested.current = true;
    setCameraUnavailable(false);
    try { await requestPermission(); }
    catch { setCameraUnavailable(true); }
  };

  useEffect(() => {
    if (isFocused && showScanner && permission && !permission.granted && permission.canAskAgain && !permissionRequested.current) {
      askCameraPermission();
    }
  }, [permission, isFocused, showScanner]);

  const handleScanBag = async (bagData, method) => {
    if (!draftReady || !ownerId) return;
    const raw = (bagData?.data || bagData || '').toString();

    if (!isBagCode(raw)) {
      Alert.alert('Invalid Scan', 'Could not read a valid bag ID from scan.');
      return;
    }

    const bagId = toBagResourceId(raw);

    if (scannedBags.some((bag) => bag.id === bagId)) {
      if (method === 'manual') {
        Alert.alert('Already Scanned', `Bag ${bagId} is already in the list.`);
      }
      return;
    }

    const newBag = {
      id: bagId,
      ...returnEvidence(bagAcquisition(method)),
    };

    try {
      await saveDraft(prev => prev.some(bag => bag.id === bagId) ? prev : [...prev, newBag]);
    } catch (error) { Alert.alert('Scan not saved', error.message || 'Free storage and try again.'); }
  };

  const handleBarcodeScanned = ({ data }) => {
    const now = Date.now();
    if (!cameraActive.current || now - lastCameraRead.current < 900 || submitting.current) {
      return;
    }

    lastCameraRead.current = now;
    handleScanBag(data, 'qr');

  };

  const handleManualSubmit = () => {
    if (!manualCode.trim()) {
      Alert.alert('Bag ID Required', 'Enter the ID printed on the bag.');
      return;
    }

    handleScanBag(manualCode, 'manual');
  };

  const removeBag = async bagId => {
    try { await saveDraft(prev => prev.filter(bag => bag.id !== bagId)); }
    catch (error) { Alert.alert('Could not update saved scans', error.message); }
  };

  const clearAll = async () => {
    try { await saveDraft(() => []); } catch (error) { Alert.alert('Could not clear saved scans', error.message); }
  };

  const handleDone = async () => {
    if (submitting.current || !draftReady || !ownerId) return;
    const generation = offlineSyncService.getSessionGeneration();
    if (scannedBags.length === 0) {
      Alert.alert('No Bags', 'Please scan at least one bag before pressing Done.');
      return;
    }

    submitting.current = true;
    setIsProcessing(true);

    const successfulIds = [];
    const failedIds = [];
    let queuedCount = 0;
    let reviewCount = 0;
    let cleanupFailures = 0;

    for (const bag of scannedBags) {
      if (generation !== offlineSyncService.getSessionGeneration()) break;
      try {
        const result = await dispatch(
          returnBag({
            bagId: bag.id,
            eventId: bag.eventId,
            acquisition: bag.acquisition,
            occurredAt: bag.occurredAt,
            occurredAtSource: bag.occurredAtSource,
            notes: '',
            photoUrl: null,
            background: true,
          })
        ).unwrap();

        if (result?.queued) queuedCount += 1;
        if (hasBagExceptions(result)) reviewCount += 1;
        successfulIds.push(bag.id);
        // A crash before this cleanup is safe: this exact eventId is replayed.
        try { await saveDraft(prev => prev.filter(item => item.eventId !== bag.eventId)); }
        catch { cleanupFailures += 1; }
      } catch (error) {
        failedIds.push(bag.id);
      }
    }

    submitting.current = false;
    setIsProcessing(false);

    if (generation !== offlineSyncService.getSessionGeneration()) return;
    const collected = successfulIds.length - queuedCount - reviewCount;
    const message = [
      collected && `${collected} collected. Warehouse receipt is still required.`,
      reviewCount && `${reviewCount} submitted for review. Custody unchanged.`,
      queuedCount && `${queuedCount} saved on this phone. Sync continues automatically.`,
      failedIds.length && `${failedIds.length} could not be submitted and remain in the list.`,
      cleanupFailures && `${cleanupFailures} saved scans could not be removed from the list. Free storage and press Done again; keep the original scans.`,
    ].filter(Boolean).join(' ');
    Alert.alert(queuedCount === scannedBags.length ? 'Saved on this phone' : 'Bag collection', message);
  };

  return (
    <View className="flex-1 bg-matterBg">
      <View className="p-5 bg-matterCard border-b border-matterBorder" style={{ paddingTop: insets.top + 20 }}>
        <Text className="text-xl font-bold text-matterText">Return Bags</Text>
        <Text className="text-sm text-matterMuted mt-1">Record bags collected from customers. The warehouse confirms receipt separately.</Text>
        {!draftReady && <Text className="text-sm text-matterMuted mt-2">Loading saved scans…</Text>}
        {syncQueue.some(item => item.action === 'returnBag' && item.status !== 'synced') && <Text className="text-sm text-matterMuted mt-2">
          {syncQueue.some(item => item.action === 'returnBag' && item.status === 'needs_review') ? 'Some bags need review. Their evidence is saved.'
            : syncQueue.some(item => item.action === 'returnBag' && item.status === 'waiting_auth') ? 'Sign in again to send your saved bag collections.'
            : syncQueue.some(item => item.action === 'returnBag' && item.status === 'failed' && item.retryable === false) ? 'Some bag collections need correction. Their evidence is saved.'
            : 'Saved collections are waiting for server confirmation.'}
        </Text>}
        {syncQueue.filter(item => item.action === 'returnBag' && item.status === 'failed' && item.retryable === false).map(item => (
          <Text key={item.id} className="text-sm text-matterMuted mt-2">{item.deliveryId}: {item.error}</Text>
        ))}
      </View>

      <View className="p-5">
        <TouchableOpacity
          className="items-center p-6 border-[1.5px] border-matterBlue border-dashed rounded-3xl bg-matterCard"
          onPress={() => { permissionRequested.current = false; setCameraUnavailable(false); setShowScanner(true); }}
          disabled={isProcessing || !draftReady}
        >
          <Ionicons name="qr-code-outline" size={40} color={colors.blue} />
          <Text className="text-matterBlue text-lg font-bold mt-3">Scan Bag QR Code</Text>
          <Text className="text-matterMuted text-sm mt-1">Each scan adds one bag to return list</Text>
        </TouchableOpacity>

        <View className="mt-6">
          <View className="flex-row justify-between items-center mb-3">
            <Text className="text-lg font-bold text-matterText">Bags to collect ({scannedBags.length})</Text>
            {scannedBags.length > 0 && (
              <TouchableOpacity onPress={clearAll} disabled={isProcessing || !draftReady}>
                <Text className="text-matterDanger text-sm font-semibold">Clear All</Text>
              </TouchableOpacity>
            )}
          </View>

          <FlatList
            data={scannedBags}
            renderItem={({ item }) => (
              <View className="flex-row justify-between items-center p-3 rounded-2xl mb-2 bg-matterCard">
                <View className="flex-1">
                  <Text className="text-base font-bold text-matterText">{item.id}</Text>
                  <Text className="text-xs text-matterMuted mt-1">{item.acquisition.method === 'qr' ? 'Read by camera' : 'Entered manually'}</Text>
                </View>
                <TouchableOpacity className="p-2" onPress={() => removeBag(item.id)} disabled={isProcessing || !draftReady}>
                  <Ionicons name="close-circle" size={24} color={colors.danger} />
                </TouchableOpacity>
              </View>
            )}
            keyExtractor={(item) => item.id}
            initialNumToRender={8}
            maxToRenderPerBatch={8}
            windowSize={5}
            removeClippedSubviews={Platform.OS === 'android'}
            ListEmptyComponent={
              <View className="py-10 items-center">
                <Ionicons name="cube-outline" size={36} color={colors.border} />
                <Text className="text-matterMuted mt-2">No bags scanned yet</Text>
              </View>
            }
          />
        </View>
      </View>

      <View className="px-5 pb-6 pt-2 bg-matterCard border-t border-matterBorder">
        <TouchableOpacity
          className="bg-matterLime py-4 rounded-full flex-row items-center justify-center"
          onPress={handleDone}
          disabled={isProcessing || !draftReady || scannedBags.length === 0}
          style={{ opacity: isProcessing || scannedBags.length === 0 ? 0.6 : 1 }}
        >
          {isProcessing ? (
            <>
              <ActivityIndicator size="small" color={colors.bgAlt} />
              <Text className="text-matterBgAlt text-center font-bold text-base ml-2">Returning bags...</Text>
            </>
          ) : (
            <>
              <Ionicons name="checkmark-circle" size={20} color={colors.bgAlt} />
              <Text className="text-matterBgAlt text-center font-bold text-base ml-2">
                Done - Return {scannedBags.length} Bag{scannedBags.length === 1 ? '' : 's'}
              </Text>
            </>
          )}
        </TouchableOpacity>
      </View>

      <Modal visible={showScanner && isFocused} animationType="slide">
        <View className="flex-1 bg-black">
          {cameraReady && (
            <CameraView
              style={StyleSheet.absoluteFillObject}
              facing="back"
              enableTorch={isFlashOn}
              onBarcodeScanned={handleBarcodeScanned}
              barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
              onMountError={() => { setCameraUnavailable(true); setIsFlashOn(false); }}
            />
          )}
          <View className="absolute top-0 left-0 right-0 flex-row justify-between items-center p-5 bg-white z-10">
            <TouchableOpacity onPress={() => setShowScanner(false)}>
              <Ionicons name="close" size={24} color="#000" />
            </TouchableOpacity>
            <Text className="text-lg font-bold">Scan QR Code</Text>
            <TouchableOpacity
              className="w-10 h-10 rounded-full justify-center items-center"
              style={{ backgroundColor: isFlashOn ? '#FFD60A' : 'rgba(0,0,0,0.1)' }}
              onPress={() => setIsFlashOn(prev => !prev)}
              disabled={!cameraReady}
            >
              <Ionicons name={isFlashOn ? 'flash' : 'flash-off'} size={22} color={isFlashOn ? '#000' : '#555'} />
            </TouchableOpacity>
          </View>

          <View className="flex-1 bg-black/35 justify-between pt-24 pb-8 px-5">
            <View className="items-center">
              <Text className="text-white text-lg font-semibold">{cameraReady ? 'Scan Bag QR' : 'Enter Bag ID'}</Text>
              <Text className="text-white/80 text-sm mt-2">{cameraReady ? 'Scan multiple bags, then tap Done Scanning.' : 'Enter the ID printed on each bag, then tap Done Scanning.'}</Text>
            </View>

            {cameraReady ? <View className="items-center">
              <View className="w-[250px] h-[250px] relative">
                <View className="absolute top-0 left-0 w-8 h-8 border-t-4 border-l-4 border-matterBlue rounded-tl-xl" />
                <View className="absolute top-0 right-0 w-8 h-8 border-t-4 border-r-4 border-matterBlue rounded-tr-xl" />
                <View className="absolute bottom-0 left-0 w-8 h-8 border-b-4 border-l-4 border-matterBlue rounded-bl-xl" />
                <View className="absolute bottom-0 right-0 w-8 h-8 border-b-4 border-r-4 border-matterBlue rounded-br-xl" />
              </View>
            </View> : <View className="items-center px-6">
              <Ionicons name="camera-outline" size={48} color="#9CA3AF" />
              <Text className="text-white text-base text-center mt-4">{cameraUnavailable ? 'Camera unavailable. You can enter the printed bag ID below.' : 'Camera permission is required for scanning. You can still enter the printed bag ID below.'}</Text>
              {!permission?.granted && <TouchableOpacity
                className="bg-matterBlue px-6 py-3 rounded-full mt-4"
                onPress={askCameraPermission}
              >
                <Text className="text-matterBgAlt font-bold">Grant Permission</Text>
              </TouchableOpacity>}
            </View>}

            <View className="bg-black/55 rounded-2xl p-4">
              <Text className="text-white text-sm font-semibold mb-2">Enter Bag ID Manually</Text>
              <TextInput
                value={manualCode}
                onChangeText={setManualCode}
                autoCapitalize="characters"
                autoCorrect={false}
                placeholder="Printed bag ID"
                placeholderTextColor="#9CA3AF"
                className="bg-matterCard rounded-full px-4 py-3 text-base text-matterText"
                editable={!isProcessing}
              />
              <TouchableOpacity
                className="mt-3 rounded-full px-4 py-3 items-center bg-matterBlue"
                onPress={handleManualSubmit}
                disabled={isProcessing || !draftReady}
              >
                <Text className="text-matterBgAlt font-bold">Add Bag ID</Text>
              </TouchableOpacity>

              <TouchableOpacity
                className="mt-3 rounded-full px-4 py-3 items-center bg-matterLime"
                onPress={() => setShowScanner(false)}
              >
                <Text className="text-matterBgAlt font-bold">Done Scanning</Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>
    </View>
  );
};

export default BagReturnScreen;
