// screens/CameraScreen.js
import React, { useState, useEffect, useRef } from 'react';
import { View, Text, TouchableOpacity, Alert, Image, ActivityIndicator, StyleSheet, Platform } from 'react-native';
import { CameraView, useCameraPermissions } from 'expo-camera';
import * as Location from 'expo-location';
import { Ionicons } from '@expo/vector-icons';
import logger from '../utils/logger';
import { useIsFocused } from '@react-navigation/native';
import { persistProofPhoto, acceptProofPhoto, deletePhotoFile } from '../services/photoStorage';
import { offlineSyncService } from '../services/offlineSyncService';
import { cameraEvidence, canBindCamera, foregroundPosition } from '../services/cameraProof';
import { compressToTarget, defaultCompressDeps } from '../offline/photoPipeline';
import { ensureProofStorageSpace } from '../offline/storageHealth';

const CameraScreen = ({ navigation, route }) => {
  const { source, deliveryId, expectedScheduledTime } = route.params || {};
  const door = source === 'collection-door';
  const [permission, requestPermission] = useCameraPermissions();
  const [isFlashOn, setIsFlashOn] = useState(false);
  const [photo, setPhoto] = useState(null);
  const [compressing, setCompressing] = useState(false);
  const [isCapturing, setIsCapturing] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [isCameraReady, setIsCameraReady] = useState(false);
  const cameraRef = useRef(null);
  const isFocused = useIsFocused();
  const captureLock = useRef(false);
  const generation = useRef(0);
  const ownedPhoto = useRef(null);
  const acceptingPhoto = useRef(null);
  const locationPermission = useRef(null);

  useEffect(() => {
    setIsCameraReady(false);
    setPhoto(null);
    setCompressing(false);
    setIsCapturing(false);
    setConfirming(false);
    return () => {
      generation.current += 1;
      const abandoned = ownedPhoto.current;
      ownedPhoto.current = null;
      deletePhotoFile(abandoned?.uri);
    };
  }, [isFocused, deliveryId, source, expectedScheduledTime]);

  useEffect(() => {
    if (!isFocused || !permission?.granted || !canBindCamera(deliveryId, offlineSyncService.getAccountId())) return;
    locationPermission.current = Location.requestForegroundPermissionsAsync().catch(() => null);
    return () => { locationPermission.current = null; };
  }, [isFocused, deliveryId, permission?.granted]);

  useEffect(() => {
    if (permission && !permission.granted && permission.canAskAgain) {
      requestPermission();
    }
  }, [permission]);

  const handleCapture = async () => {
    if (!isFocused || !cameraRef.current || !isCameraReady || captureLock.current) return;
    captureLock.current = true;
    const captureGeneration = generation.current;
    const session = offlineSyncService.getSessionGeneration();
    const actorId = offlineSyncService.getAccountId();
    const isCurrent = () => captureGeneration === generation.current && session === offlineSyncService.getSessionGeneration();
    let raw;
    let compressed;
    let saved;
    setIsCapturing(true);
    try {
      await ensureProofStorageSpace();
      if (!isCurrent()) return;
      const bind = canBindCamera(deliveryId, actorId);
      const position = bind ? foregroundPosition(locationPermission.current, Location.Accuracy.High) : null;
      const started = Date.now();
      raw = await cameraRef.current.takePictureAsync({ quality: 1, base64: false, skipProcessing: true, exif: bind });
      const finished = Date.now();
      if (!isCurrent()) return;
      setCompressing(true);
      compressed = await compressToTarget(raw.uri, { ...defaultCompressDeps(), sourceWidth: raw.width });
      if (!isCurrent()) return;
      saved = await persistProofPhoto(compressed.uri, { expectedBytes: compressed.bytes });
      if (!isCurrent()) return;
      if (deliveryId) {
        const evidence = cameraEvidence({ orderId: deliveryId, actorId, exif: raw.exif, started, finished, position: await position, collectionDoor: door });
        if (!isCurrent()) return;
        if (door && (!(evidence.cameraBinding || evidence.cameraCaptureInterval) || !expectedScheduledTime)) throw new Error('The visit or camera time could not be confirmed. Reopen this stop and retake the door photo.');
        saved = { ...saved, capture: { orderId: deliveryId, actorId, session, evidence,
          ...(door && {purpose:source, expectedScheduledTime}) } };
      }
      ownedPhoto.current = saved;
      setIsCameraReady(false);
      setPhoto(saved);
      saved = null;
    } catch (error) {
      if (isCurrent()) {
        logger.error('Error capturing / compressing photo:', error);
        Alert.alert(error?.code === 'LOW_STORAGE' ? 'Phone storage is low' : 'Photo not saved',
          error?.message || 'Could not save this photo. Try again.');
      }
    } finally {
      await Promise.all([deletePhotoFile(raw?.uri), deletePhotoFile(compressed?.uri), deletePhotoFile(saved?.uri)]);
      captureLock.current = false;
      if (captureGeneration === generation.current) {
        setCompressing(false);
        setIsCapturing(false);
      }
    }
  };

  const handleRetake = () => {
    if (acceptingPhoto.current) return;
    const discarded = ownedPhoto.current;
    ownedPhoto.current = null;
    setIsCameraReady(false);
    setPhoto(null);
    deletePhotoFile(discarded?.uri);
  };

  const toggleFlash = () => setIsFlashOn((prev) => !prev);

  const handleConfirm = async () => {
    if (!photo || ownedPhoto.current !== photo || acceptingPhoto.current) return;
    const capture = photo.capture;
    const sameOwner = () => capture?.actorId === offlineSyncService.getAccountId() &&
      capture?.session === offlineSyncService.getSessionGeneration();
    if (capture && (!sameOwner() || capture.orderId !== deliveryId)) {
      handleRetake();
      return;
    }
    // While the metadata commit is pending, a blur must not unlink the JPEG.
    ownedPhoto.current = null;
    if (capture) {
      const cameraGeneration = generation.current;
      acceptingPhoto.current = photo;
      setConfirming(true);
      try {
        await acceptProofPhoto(photo);
      } catch {
        if (generation.current === cameraGeneration && sameOwner()) {
          ownedPhoto.current = photo;
          Alert.alert('Photo not saved', 'Keep this photo open and tap Use Photo to try again.');
        } else {
          await deletePhotoFile(photo.uri);
        }
        return;
      } finally {
        acceptingPhoto.current = null;
        if (generation.current === cameraGeneration) setConfirming(false);
      }
      if (generation.current !== cameraGeneration || !sameOwner()) return;
    }
    navigation.popTo('DeliveryDetails', {
      capturedPhoto: photo,
      photoSource: source,
    }, { merge: true });
  };

  // ── Permission states ──────────────────────────────────────────────────────

  if (!isFocused) return <View style={styles.flex} />;

  if (!permission) {
    return (
      <View style={styles.centered}>
        <Text style={styles.whiteText}>Requesting camera permission...</Text>
      </View>
    );
  }

  if (!permission.granted) {
    return (
      <View style={[styles.centered, { paddingHorizontal: 24 }]}>
        <Ionicons name="camera-outline" size={64} color="#666" />
        <Text style={[styles.whiteText, { textAlign: 'center', marginTop: 16, marginBottom: 10 }]}>
          We need your permission to use the camera
        </Text>
        <TouchableOpacity style={styles.grantBtn} onPress={requestPermission}>
          <Text style={styles.btnText}>Grant Permission</Text>
        </TouchableOpacity>
      </View>
    );
  }

  // ── Review screen (photo taken) ────────────────────────────────────────────

  if (photo) {
    const previewUri = photo.uri;

    return (
      <View style={styles.flex}>
        <Image source={{ uri: previewUri }} style={styles.flex} resizeMode="contain" />
        <View style={styles.reviewBar}>
          <View style={styles.reviewRow}>
            <TouchableOpacity disabled={confirming} style={[styles.reviewBtn, { backgroundColor: '#4b5563' }]} onPress={handleRetake}>
              <Text style={styles.btnText}>Retake</Text>
            </TouchableOpacity>
            <TouchableOpacity disabled={confirming} style={[styles.reviewBtn, { backgroundColor: '#2563eb' }]} onPress={handleConfirm}>
              <Text style={styles.btnText}>{confirming ? 'Saving…' : 'Use Photo'}</Text>
            </TouchableOpacity>
          </View>
        </View>
      </View>
    );
  }

  // ── Live viewfinder ────────────────────────────────────────────────────────

  const isBusy = compressing || isCapturing;

  return (
    <View style={styles.flex}>
      {/* Camera fills the whole screen — no pointerEvents manipulation */}
      <CameraView
        ref={cameraRef}
        style={StyleSheet.absoluteFill}
        facing="back"
        pictureSize={Platform.OS === 'android' ? '1600x1200' : undefined}
        enableTorch={isFlashOn}
        onCameraReady={() => setIsCameraReady(true)}
        onMountError={(error) => {
          // A real hardware-level failure (e.g. camera resource unavailable
          // — can happen if another app, like an active phone call's camera
          // hooks, is holding it) — unlike a takePictureAsync failure, the
          // camera never finished initializing here, so the shutter button
          // must stay disabled rather than let the driver tap into a broken
          // capture.
          logger.error('Camera failed to mount:', error);
          setIsCameraReady(false);
        }}
      />

      {/* UI overlay sits OUTSIDE <Camera> — normal touch handling */}
      <View style={[StyleSheet.absoluteFill, styles.overlay]}>
        {/* Header */}
        <View style={styles.header}>
          <TouchableOpacity style={styles.iconBtn} onPress={() => navigation.goBack()}>
            <Ionicons name="close" size={28} color="white" />
          </TouchableOpacity>
          <TouchableOpacity
            style={[styles.iconBtn, isFlashOn && styles.flashActive]}
            onPress={toggleFlash}
            activeOpacity={0.8}
          >
            <Ionicons name={isFlashOn ? 'flash' : 'flash-off'} size={20} color="white" />
          </TouchableOpacity>
        </View>

        {/* Capture button */}
        <View style={styles.captureArea}>
          {door && <Text style={styles.readyText}>Photograph the customer’s door or pickup location.</Text>}
          {!isCameraReady && (
            <Text style={styles.readyText}>Camera initializing...</Text>
          )}
          <TouchableOpacity
            style={[styles.captureBtn, isBusy && styles.captureBtnBusy]}
            accessibilityLabel={door ? 'Take door photo' : 'Take delivery photo'}
            onPress={handleCapture}
            activeOpacity={0.7}
            disabled={isBusy || !isCameraReady}
          >
            {isBusy ? (
              <ActivityIndicator size="small" color="#4fa1ff" />
            ) : (
              <View style={styles.captureInner} />
            )}
          </TouchableOpacity>
          {isBusy && (
            <Text style={styles.statusText}>
              {isCapturing && !compressing ? 'Taking photo…' : 'Compressing…'}
            </Text>
          )}
        </View>
      </View>
    </View>
  );
};

const styles = StyleSheet.create({
  flex: { flex: 1, backgroundColor: '#000' },
  centered: { flex: 1, justifyContent: 'center', alignItems: 'center', backgroundColor: '#000' },
  whiteText: { color: '#fff', fontSize: 16 },
  overlay: { justifyContent: 'space-between' },
  header: { paddingTop: 48, paddingHorizontal: 24, flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  iconBtn: { width: 40, height: 40, borderRadius: 20, backgroundColor: 'rgba(0,0,0,0.5)', alignItems: 'center', justifyContent: 'center' },
  flashActive: { backgroundColor: 'rgba(234,179,8,0.8)' },
  captureArea: { paddingBottom: 40, paddingHorizontal: 24, alignItems: 'center' },
  captureBtn: { width: 80, height: 80, borderRadius: 40, backgroundColor: '#fff', alignItems: 'center', justifyContent: 'center', borderWidth: 4, borderColor: '#d1d5db' },
  captureBtnBusy: { opacity: 0.7 },
  captureInner: { width: 64, height: 64, borderRadius: 32, backgroundColor: '#fff' },
  statusText: { color: '#fff', fontSize: 12, marginTop: 12, opacity: 0.7 },
  readyText: { color: '#fff', fontSize: 12, marginBottom: 12, opacity: 0.6 },
  grantBtn: { backgroundColor: '#2563eb', paddingHorizontal: 24, paddingVertical: 16, borderRadius: 8, marginTop: 20 },
  reviewBar: { position: 'absolute', bottom: 0, left: 0, right: 0, paddingBottom: 40, paddingHorizontal: 24, backgroundColor: 'rgba(0,0,0,0.8)' },
  reviewRow: { flexDirection: 'row', justifyContent: 'space-around', gap: 16 },
  reviewBtn: { flex: 1, paddingVertical: 16, borderRadius: 8 },
  btnText: { color: '#fff', fontSize: 16, fontWeight: '600', textAlign: 'center' },
});

export default CameraScreen;
