// screens/QRScannerScreen.js
import React, { useState, useEffect, useRef } from 'react';
import { View, Text, TouchableOpacity, Alert, Modal, TextInput, ActivityIndicator, StyleSheet } from 'react-native';
import { CameraView, useCameraPermissions } from 'expo-camera';
import { Ionicons } from '@expo/vector-icons';
import { useIsFocused } from '@react-navigation/native';
import { useDispatch } from 'react-redux';
import { returnBag } from '../store/deliveriesSlice';
import { isBagCode, toBagScanCode, bagAcquisition, returnEvidence, hasBagExceptions } from '../utils/bagId';

const QRScannerScreen = ({ navigation, route }) => {
  const dispatch = useDispatch();
  const isFocused = useIsFocused();
  const successTimer = useRef(null);
  const active = useRef(false);
  const permissionRequested = useRef(false);
  useEffect(() => {
    active.current = isFocused;
    permissionRequested.current = false;
    locked.current = false;
    setScanned(false);
    setManualCode('');
    setShowSuccess(false);
    setReturning(false);
    setCameraUnavailable(false);
    setIsFlashOn(false);
    return () => { active.current = false; clearTimeout(successTimer.current); };
  }, [isFocused]);
  const [facing, setFacing] = useState('back');
  const [permission, requestPermission] = useCameraPermissions();
  const [scanned, setScanned] = useState(false);
  const [showSuccess, setShowSuccess] = useState(false);
  const [manualCode, setManualCode] = useState('');
  const [returning, setReturning] = useState(false);
  const [feedback, setFeedback] = useState('');
  const locked = useRef(false);
  const [isFlashOn, setIsFlashOn] = useState(false);
  const [cameraUnavailable, setCameraUnavailable] = useState(false);
  const cameraReady = Boolean(isFocused && permission?.granted && !cameraUnavailable && !scanned);
  const cameraActive = useRef(false);
  cameraActive.current = cameraReady;

  const { mode, deliveryId } = route.params || {};

  const askCameraPermission = async () => {
    permissionRequested.current = true;
    setCameraUnavailable(false);
    try { await requestPermission(); }
    catch { setCameraUnavailable(true); }
  };

  useEffect(() => {
    if (isFocused && permission && !permission.granted && permission.canAskAgain && !permissionRequested.current) {
      askCameraPermission();
    }
  }, [permission, isFocused]);

  const skipBag = () => {
    if (locked.current) return;
    locked.current = true;
    navigation.navigate({ name: 'DeliveryDetails', params: { deliveryId, qrSkipped: true, scannedBagId: undefined, acquisition: undefined }, merge: true });
  };
  const skipButton = (mode === 'delivery' || mode === 'assigned_collection') && (
    <TouchableOpacity onPress={skipBag} className="p-3 items-center">
      <Text className="text-white font-semibold">{mode === 'assigned_collection' ? 'Label unreadable' : 'Continue with photo only'}</Text>
    </TouchableOpacity>
  );

  if (!isFocused) return <View />;

  const processBagCode = (rawCode, method) => {
    if (locked.current || !active.current) return;
    locked.current = true;
    setScanned(true);
    setIsFlashOn(false);
    if (!isBagCode(rawCode)) {
      handleInvalidScan();
      return;
    }

    if (mode === 'return') {
      // bagService normalizes to the REST resource-id format internally.
      handleReturnScan(rawCode.toString().trim().toUpperCase(), bagAcquisition(method));
    } else {
      // Delivery-completion proof carries the literal QR scan-code format.
      const acquired = bagAcquisition(method);
      if (mode === 'assigned_collection' && method === 'manual') acquired.enteredAt = new Date().toISOString();
      handleDeliveryScan(toBagScanCode(rawCode), acquired);
    }
  };

  const handleBarcodeScanned = ({ type, data }) => {
    if (active.current && cameraActive.current && !scanned) {
      processBagCode(data, 'qr');
    }
  };

  const handleDeliveryScan = (bagId, acquisition) => {
    setFeedback(mode === 'assigned_collection' ? 'Label added to this pickup.' : acquisition.method === 'qr' ? 'Bag scanned. Submitting delivery proof next.' : 'Bag ID entered manually. Submitting delivery proof next.');
    setShowSuccess(true);

    successTimer.current = setTimeout(() => {
      setShowSuccess(false);
      navigation.navigate({
        name: 'DeliveryDetails',
        params: {
          deliveryId,
          scannedBagId: bagId,
          acquisition,
          qrSkipped: false,
        },
        merge: true,
      });
    }, 1500);
  };

  const handleReturnScan = async (bagId, acquisition) => {
    setReturning(true);
    try {
      const result = await dispatch(returnBag({ bagId, notes: '', photoUrl: null, background: true, ...returnEvidence(acquisition) })).unwrap();
      if (!active.current) return;
      const message = hasBagExceptions(result) ? 'Bag submitted for review.'
        : result?.queued ? 'Bag collection saved on this phone. Waiting for server confirmation.' : 'Bag collection recorded. Warehouse receipt is still required.';
      setFeedback(message);
      setShowSuccess(true);
      successTimer.current = setTimeout(() => {
        setShowSuccess(false);
        setReturning(false);
        Alert.alert('Bag collection', message, [
          { text: 'OK', onPress: () => navigation.navigate('BagReturn') },
        ]);
      }, 1500);
    } catch (error) {
      if (!active.current) return;
      setReturning(false);
      locked.current = false;
      setScanned(false);
      Alert.alert(
        'Return Failed',
        error?.message || 'Failed to return bag. Please try again.',
        [{ text: 'Try Again' }]
      );
    }
  };

  const handleInvalidScan = () => {
    Alert.alert('Invalid QR Code', 'Please scan a valid bag QR code', [
      { text: 'Try Again', onPress: () => { locked.current = false; setScanned(false); } }
    ]);
  };

  const handleManualSubmit = () => {
    if (!manualCode.trim()) {
      Alert.alert('QR Code Required', 'Please enter the bag QR code.');
      return;
    }

    processBagCode(manualCode, 'manual');
  };

  const getTitle = () => mode === 'return' ? 'Scan Bag for Return' : 'Scan Bag QR Code';
  const getInstruction = () => mode === 'return'
    ? 'Position the bag QR code within the frame to mark as returned'
    : mode === 'assigned_collection' ? 'Read a label for this assigned pickup' : 'Position the bag QR code within the frame to complete delivery';

  return (
    <View className="flex-1 bg-black">
      {cameraReady && <CameraView
        style={StyleSheet.absoluteFillObject}
        facing={facing}
        enableTorch={facing === 'back' && isFlashOn}
        onBarcodeScanned={scanned ? undefined : handleBarcodeScanned}
        barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
        onMountError={() => { setCameraUnavailable(true); setIsFlashOn(false); }}
      />}
      <View className="flex-1 bg-black/40">
        <View className="flex-row justify-between items-center p-5 pt-14">
          <TouchableOpacity
            className="w-10 h-10 rounded-full bg-black/60 justify-center items-center"
            onPress={() => navigation.goBack()}
          >
            <Ionicons name="close" size={24} color="white" />
          </TouchableOpacity>

          <Text className="text-white text-lg font-bold text-center flex-1 mx-4">{getTitle()}</Text>

          {cameraReady && <View className="flex-row items-center gap-2.5">
            {facing === 'back' && (
              <TouchableOpacity
                className="w-10 h-10 rounded-full justify-center items-center"
                style={{ backgroundColor: isFlashOn ? '#FFD60A' : 'rgba(0,0,0,0.6)' }}
                onPress={() => setIsFlashOn((prev) => !prev)}
              >
                <Ionicons name={isFlashOn ? 'flash' : 'flash-off'} size={22} color={isFlashOn ? '#000' : 'white'} />
              </TouchableOpacity>
            )}
            <TouchableOpacity
              className="w-10 h-10 rounded-full bg-black/60 justify-center items-center"
              onPress={() => {
                setIsFlashOn(false);
                setFacing((current) => (current === 'back' ? 'front' : 'back'));
              }}
            >
              <Ionicons name="camera-reverse" size={24} color="white" />
            </TouchableOpacity>
          </View>}
        </View>

        <View className="flex-1 justify-center items-center relative">
          {cameraReady ? <>
            <View className="w-[250px] h-[250px] relative">
              <View className="absolute top-0 left-0 w-8 h-8 border-t-4 border-l-4 border-iosBlue rounded-tl-xl" />
              <View className="absolute top-0 right-0 w-8 h-8 border-t-4 border-r-4 border-iosBlue rounded-tr-xl" />
              <View className="absolute bottom-0 left-0 w-8 h-8 border-b-4 border-l-4 border-iosBlue rounded-bl-xl" />
              <View className="absolute bottom-0 right-0 w-8 h-8 border-b-4 border-r-4 border-iosBlue rounded-br-xl" />
            </View>
            <View className="w-[200px] h-0.5 bg-iosBlue rounded-sm absolute top-1/2" />
          </> : scanned ? <Text className="text-white text-base text-center">Processing bag entry…</Text> : <View className="items-center px-6">
            <Ionicons name="camera-outline" size={48} color="#9CA3AF" />
            <Text className="text-white text-base text-center mt-4">{cameraUnavailable ? 'Camera unavailable. You can enter the printed bag ID below.' : 'We need your permission to use the camera. You can still enter the printed bag ID below.'}</Text>
            {!permission?.granted && <TouchableOpacity className="bg-iosBlue px-4 py-4 rounded-lg mt-5" onPress={askCameraPermission}>
              <Text className="text-white text-base font-bold text-center">Grant Permission</Text>
            </TouchableOpacity>}
          </View>}
        </View>

        <View className="p-5 items-center pb-10">
          {!scanned && <Text className="text-white text-base text-center mb-3 font-medium">{cameraReady ? getInstruction() : 'Enter the ID printed on the bag to continue.'}</Text>}

          <View className="w-full bg-black/55 rounded-2xl p-4 mb-4">
            <Text className="text-white text-sm font-semibold mb-2">Enter QR Code Manually</Text>
            <TextInput
              value={manualCode}
              onChangeText={setManualCode}
              autoCapitalize="characters"
              autoCorrect={false}
              editable={!showSuccess}
              placeholder="Printed bag ID"
              placeholderTextColor="#9CA3AF"
              className="bg-white rounded-xl px-4 py-3 text-base text-neutral-900"
            />
            <TouchableOpacity
              className="mt-3 rounded-xl px-4 py-3 items-center"
              style={{ backgroundColor: showSuccess ? '#6B7280' : '#0A84FF' }}
              onPress={handleManualSubmit}
              disabled={scanned}
            >
              <Text className="text-white font-semibold">Submit Code</Text>
            </TouchableOpacity>
          </View>

          {skipButton}
          {cameraReady && !scanned && (
            <View className="flex-row items-center bg-white/10 px-3 py-1.5 rounded-2xl gap-1.5">
              <Ionicons name="scan" size={16} color="white" />
              <Text className="text-white text-xs font-medium">Auto-scanning enabled</Text>
            </View>
          )}
        </View>
      </View>

      <Modal visible={showSuccess || returning} transparent animationType="fade" statusBarTranslucent>
        <View className="flex-1 bg-black/90 justify-center items-center">
          <View className="items-center bg-white/10 p-10 rounded-2xl m-5">
            {returning && !showSuccess ? (
              <>
                <ActivityIndicator size="large" color="#4fa1ff" style={{ marginBottom: 20 }} />
                <Text className="text-white text-xl font-bold mb-2">Returning bag…</Text>
              </>
            ) : (
              <>
                <View className="mb-5">
                  <Ionicons name="checkmark-circle" size={80} color="#34C759" />
                </View>
                <Text className="text-white text-2xl font-bold mb-2">Bag submission</Text>
                <Text className="text-white/80 text-base text-center mb-5">
                  {feedback}
                </Text>
                <View className="w-5 h-5 rounded-full border-2 border-green-500 border-t-transparent" />
              </>
            )}
          </View>
        </View>
      </Modal>
    </View>
  );
};

export default QRScannerScreen;
