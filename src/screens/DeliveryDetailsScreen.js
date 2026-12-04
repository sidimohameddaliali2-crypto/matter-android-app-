// screens/DeliveryDetailsScreen.js
import React, { useState, useEffect, useRef } from 'react';
import { View, Text, TouchableOpacity, ScrollView, Alert, ActivityIndicator, Linking, TextInput } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';
import Svg, { Path, Circle, Rect, Text as SvgText } from 'react-native-svg';
import * as Clipboard from 'expo-clipboard';
import * as Location from 'expo-location';
import { useDispatch, useSelector } from 'react-redux';
import { deliveryService } from '../services/deliveryService';
import { offlineSyncService } from '../services/offlineSyncService';
import { completeDelivery, updateDeliveryStatus } from '../store/deliveriesSlice';
import { attachDisplayStatus, isBagCollectionStop } from '../services/deliveryParser';
import { foregroundPosition } from '../services/cameraProof';
import { releaseProofPhoto, restoreProofPhoto } from '../services/photoStorage';
import useCollectionCapture, { addCollectionLabel, collectionQuantities } from '../hooks/useCollectionCapture';
import { isBagCode, hasBagExceptions } from '../utils/bagId';
import logger from '../utils/logger';
import { colors } from '../theme/matterTheme';

// Matches the "MATTER Driver App" design's brand marks for the two map buttons.
const GoogleMapsIcon = ({ size = 22 }) => (
  <Svg width={size} height={size} viewBox="0 0 24 24">
    <Path d="M12 2a7 7 0 00-7 7c0 5.2 7 13 7 13s7-7.8 7-13a7 7 0 00-7-7z" fill="#ea4335" />
    <Path d="M12 2a7 7 0 016.7 5H8.3A7 7 0 0112 2z" fill="#fbbc04" />
    <Path d="M5.3 7h13.4a7 7 0 01.1 2H5.2a7 7 0 01.1-2z" fill="#34a853" />
    <Circle cx="12" cy="9" r="2.6" fill="#ffffff" />
  </Svg>
);

const TwoGisIcon = ({ size = 22 }) => (
  <Svg width={size} height={size} viewBox="0 0 24 24">
    <Rect x="1.5" y="1.5" width="21" height="21" rx="6" fill="#19aa1e" />
    <SvgText x="12" y="15.6" textAnchor="middle" fontFamily="Archivo, sans-serif" fontSize="8.6" fontWeight="700" fill="#ffffff">
      2GIS
    </SvgText>
  </Svg>
);

const FAIL_REASONS = [
  { key: 'kitchen', label: 'No meal in the kitchen', hint: 'Order was not prepared', icon: 'fast-food-outline' },
  { key: 'location', label: 'Wrong location', hint: 'Address does not match the stop', icon: 'location-outline' },
];

const hasValue = (value) => {
  if (value === null || value === undefined) return false;
  if (typeof value === 'string') return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'object') return Object.keys(value).length > 0;
  return true;
};

const pickAddressDetailValue = (source, keys = []) => {
  for (const key of keys) {
    const value = source?.[key];
    if (hasValue(value)) {
      return String(value).trim();
    }
  }
  return null;
};

const mergeWithFallback = (primary = {}, fallback = {}) => {
  const merged = { ...fallback, ...primary };

  Object.keys(fallback).forEach((key) => {
    const primaryValue = primary?.[key];
    const fallbackValue = fallback[key];

    if (
      primaryValue &&
      fallbackValue &&
      typeof primaryValue === 'object' &&
      typeof fallbackValue === 'object' &&
      !Array.isArray(primaryValue) &&
      !Array.isArray(fallbackValue)
    ) {
      merged[key] = mergeWithFallback(primaryValue, fallbackValue);
      return;
    }

    if (!hasValue(primaryValue) && hasValue(fallbackValue)) {
      merged[key] = fallbackValue;
    }
  });

  return merged;
};

// Older and previously uploaded photos keep their ordinary completion location.
async function legacyLocation() {
  const position = await foregroundPosition(Location.requestForegroundPermissionsAsync(), Location.Accuracy.Balanced);
  return position?.coords ? { lat: position.coords.latitude, lng: position.coords.longitude } : null;
}

function belongsToCurrentSession(capture, deliveryId) {
  return capture.orderId === deliveryId && capture.actorId === offlineSyncService.getAccountId() &&
    capture.session === offlineSyncService.getSessionGeneration();
}

const savedDeliveryPhoto = delivery => delivery?.proof?.photoUrl || delivery?.proof?.images?.[0] || delivery?.deliveryPhoto || null;
const hasPendingCompletion = (queue, orderId) => queue.some(item => item.deliveryId === orderId &&
  (item.action === 'completeDelivery' || item.action === 'completeDeliveryWithPhoto') &&
  (item.status === 'pending' || item.status === 'syncing' || item.status === 'waiting_auth' || (item.status === 'failed' && item.retryable !== false)));
const latestReview = (queue, orderId) => queue.slice().reverse().find(item =>
  item.deliveryId === orderId && item.status === 'needs_review');

const DeliveryDetailsScreen = ({ navigation, route }) => {
  const dispatch = useDispatch();
  const insets = useSafeAreaInsets();
  const initialDelivery = route?.params?.delivery || null;
  const deliveryId = route?.params?.deliveryId || initialDelivery?._id;
  const actorId = offlineSyncService.getAccountId();
  const session = offlineSyncService.getSessionGeneration();
  const photoScope = actorId && deliveryId ? JSON.stringify([actorId, deliveryId, session]) : null;
  const syncQueue = useSelector(state => state.deliveries.syncQueue);
  const rosterRow = useSelector(state => state.deliveries.deliveries.find(row => (row._id || row.id) === deliveryId));
  const rosterStatus = useSelector(state => state.deliveries.worklistStatus);
  const listedScope = useRef(null);
  if (rosterRow && photoScope) listedScope.current = photoScope;
  const assignmentRemoved = !!photoScope && listedScope.current === photoScope && !rosterRow && rosterStatus?.source === 'server' && !rosterStatus.stale;
  const currentOrder = useRef(deliveryId);
  currentOrder.current = deliveryId;
  const selectedCameraPhoto = useRef(null);
  const pendingSubmission = useRef(null);
  const consumedScannerResult = useRef(null);
  useEffect(() => () => { currentOrder.current = null; }, []);
  useEffect(() => {
    selectedCameraPhoto.current = null;
    setCameraSelection(null);
    pendingSubmission.current = null;
  }, [deliveryId, session]);
  const [delivery, setDelivery] = useState(initialDelivery);
  const [cameraSelection, setCameraSelection] = useState(null);
  const [refreshedOrder, setRefreshedOrder] = useState(null);
  const [loading, setLoading] = useState(!initialDelivery);
  const [submitting, setSubmitting] = useState(false);
  const [step, setStep] = useState('details'); // details | fail | done
  const [doneMode, setDoneMode] = useState('delivered'); // delivered | failed
  const [failReason, setFailReason] = useState(null);
  const [failNote, setFailNote] = useState('');
  const [failSubmitting, setFailSubmitting] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [addressCopied, setAddressCopied] = useState(false);
  const [acknowledgingChange, setAcknowledgingChange] = useState(false);
  const [recovery, setRecovery] = useState(null);
  const [recoveryAttempt, retryRecovery] = useState(0);
  const [observedSubmission, setObservedSubmission] = useState(null);
  const review = latestReview(syncQueue, deliveryId) ||
    (photoScope && recovery?.scope === photoScope && recovery.review);
  const selectedPhoto = cameraSelection?.orderId === deliveryId && cameraSelection?.session === session && cameraSelection.photo;
  const selectedDoorPhoto = selectedPhoto?.capture?.purpose === 'collection-door' ? selectedPhoto : null;
  const cameraPhoto = selectedDoorPhoto ? null : selectedPhoto;
  const reviewPhoto = review?.data?.photo;
  const heldPhoto = review?.data?.photoUrl || reviewPhoto;
  const usesReviewPhoto = Boolean(heldPhoto && (!cameraPhoto || (cameraPhoto.uri && cameraPhoto.uri === (reviewPhoto?.uri || reviewPhoto))));
  useEffect(() => {
    if (!rosterRow || rosterRow.type !== 'Collection') return;
    setDelivery(previous => {
      if (previous?._id !== deliveryId || Date.parse(previous.updatedAt) > Date.parse(rosterRow.updatedAt)) return previous;
      return attachDisplayStatus({ ...previous, ...rosterRow });
    });
  }, [rosterRow, deliveryId]);
  const displayedDelivery = (delivery?._id || delivery?.id) === deliveryId ? delivery : initialDelivery;
  const deliveryPhoto = (usesReviewPhoto && heldPhoto) || cameraPhoto || savedDeliveryPhoto(displayedDelivery);
  const canReportNoBags = displayedDelivery?.type === 'Collection' && displayedDelivery?.displayStatus !== 'delivered' &&
    !review && !displayedDelivery.collectionDetails?.syncReview?.eventId && !displayedDelivery.proof?.returnedBags?.length;
  const noBagsAllowed = useRef(false);
  noBagsAllowed.current = canReportNoBags && !assignmentRemoved;
  const doorPhoto = canReportNoBags ? selectedDoorPhoto : null;
  const checkingPhoto = photoScope !== null && recovery?.scope !== photoScope;
  const pendingCompletion = photoScope !== null && recovery?.scope === photoScope && recovery.pendingCompletion;
  const awaitingRemotePhoto = !deliveryPhoto && refreshedOrder !== deliveryId;
  const queuedSubmission = syncQueue.slice().reverse().find(item => item.deliveryId === deliveryId && item.action !== 'returnBag');
  const latestSubmission = queuedSubmission || (observedSubmission?.scope === photoScope && observedSubmission.item) ||
    (recovery?.scope === photoScope && recovery.submission);
  useEffect(() => {
    if (queuedSubmission) setObservedSubmission({ scope: photoScope, item: queuedSubmission });
  }, [queuedSubmission, photoScope]);
  useEffect(() => {
    if (latestSubmission?.status !== 'failed' || latestSubmission.retryable !== false) return;
    setDelivery(previous => previous && attachDisplayStatus({ ...previous, status: initialDelivery?.status || previous.serverStatus || previous.status }));
  }, [latestSubmission?.id, latestSubmission?.status, latestSubmission?.retryable, initialDelivery?.status]);

  useEffect(() => {
    // A reopened saved completion renders its receipt immediately. Keep that
    // receipt as the screen step too, so an acknowledgement cannot drop the
    // driver back into an editable, apparently unfinished stop. A collection
    // review still returns to correction through collection-offline below.
    if (!pendingCompletion || step === 'done' || !latestSubmission || !hasPendingCompletion([latestSubmission], deliveryId)) return;
    setDoneMode(latestSubmission.data?.noBagsAvailable === true ? 'no-bags-offline'
      : isBagCollectionStop(displayedDelivery) ? 'collection-offline' : 'delivered-offline');
    setStep('done');
  }, [pendingCompletion, step, latestSubmission?.id, latestSubmission?.status, deliveryId, displayedDelivery?.type, displayedDelivery?.taskType]);

  useEffect(() => {
    if (latestSubmission?.status !== 'synced' || step !== 'done') return;
    const failed = latestSubmission.action === 'updateStatus' && latestSubmission.data?.status === 'cancelled';
    setDoneMode(latestSubmission.data?.noBagsAvailable === true ? 'no-bags' : failed ? 'failed' : latestSubmission.bagUnderReview ? 'delivered-review' : 'delivered');
  }, [latestSubmission?.id, latestSubmission?.status, step]);


  useEffect(() => {
    if (!photoScope) return;
    let active = true;
    setRecovery(previous => previous?.scope === photoScope && !previous.failed ? previous : null);
    Promise.all([restoreProofPhoto(actorId, deliveryId), offlineSyncService.getSyncQueue()]).then(([photo, queue]) => {
      if (!active || session !== offlineSyncService.getSessionGeneration()) return;
      if (photo && !selectedCameraPhoto.current && belongsToCurrentSession(photo.capture, deliveryId)) {
        selectedCameraPhoto.current = photo;
        setCameraSelection({ orderId: deliveryId, session, photo });
      }
      setRecovery({ scope: photoScope, pendingCompletion: hasPendingCompletion(queue, deliveryId),
        review: latestReview(queue, deliveryId), submission: queue.slice().reverse().find(item => item.deliveryId === deliveryId && item.action !== 'returnBag') });
    }).catch(() => {
      if (active) setRecovery({ scope: photoScope, failed: true });
    });
    return () => { active = false; };
  }, [actorId, deliveryId, session, photoScope, recoveryAttempt, syncQueue]);

  useEffect(() => {
    // React Navigation reuses this SAME screen instance when navigating to
    // "DeliveryDetails" again for a different delivery (navigate() on an
    // already-mounted route doesn't remount the component) — all local
    // state below otherwise carries over from whichever delivery was open
    // last. Concretely: finish delivery A (step becomes 'done'), go back to
    // the list, tap delivery B — without this reset, the screen would still
    // be sitting in the 'done' state from A, briefly showing A's name and
    // then B's (once the fetch below resolves) on the "Delivered ✓" screen,
    // making a delivery that was never touched look already completed.
    setDelivery(initialDelivery);
    setRefreshedOrder(null);
    setStep('details');
    setDoneMode('delivered');
    setFailReason(null);
    setFailNote('');
    setSubmitting(false);
    setFailSubmitting(false);
    setRetrying(false);
    setAddressCopied(false);
    setAcknowledgingChange(false);

    if (!deliveryId) {
      setLoading(false);
      return;
    }

    let isMounted = true;

    const fetchDelivery = async () => {
      if (!initialDelivery) setLoading(true);

      try {
        const response = await deliveryService.getDelivery(deliveryId);
        if (isMounted) {
          // `displayStatus` is a client-computed convenience field (see
          // deliveryParser.js) — it only ever gets attached on the LIST
          // endpoint's response, never on this single-delivery fetch. So it
          // doesn't exist on `response`, and mergeWithFallback would keep
          // whatever stale `displayStatus` came in via nav params forever
          // (e.g. this screen would keep showing "Delivery Complete" for an
          // actually-still-pending delivery). Recompute it explicitly from
          // the merged, now-genuinely-fresh `status` field instead of
          // trusting the merge to carry it forward.
          //
          // Base the merge on `initialDelivery` (this delivery's own nav
          // params), not the `currentDelivery` updater arg — since the
          // reset above already set state to initialDelivery, they're the
          // same right now, but using the updater's `currentDelivery` here
          // would silently reintroduce cross-delivery staleness the moment
          // this effect's closure runs after a rapid deliveryId change.
          const refreshed = attachDisplayStatus(mergeWithFallback(response, initialDelivery || {}));
          setDelivery(previous => previous?._id === deliveryId && previous.type === 'Collection' &&
            Date.parse(previous.updatedAt) > Date.parse(refreshed.updatedAt) ? previous : refreshed);
        }
      } catch (error) {
        logger.error('Failed to load delivery details:', error);
        const message = error.response?.data?.message || 'Unable to load this delivery. Please try again.';
        // React Navigation keeps this screen instance mounted (not
        // unmounted) when the driver navigates forward to Camera/QRScanner,
        // so `isMounted` alone doesn't mean this screen is what the driver
        // is currently looking at — a slow request from when this screen
        // first opened can still resolve after they've already moved on.
        // Without the focus check, that stale failure popped an alert and
        // called goBack() over whatever screen they'd since navigated to
        // (e.g. yanking them out of an in-progress photo capture). If we're
        // not focused, just keep showing what we already had from nav
        // params instead of disrupting the driver's current screen.
        //
        // Separately: this fetch is just a background refresh — the screen
        // already has `initialDelivery` from nav params to render from (the
        // list screen fetched it moments earlier). A driver who's offline
        // will ALWAYS hit this catch the instant they open any delivery,
        // and previously that meant an error alert + getting bounced back to
        // the list on every single attempt — offline drivers couldn't view
        // or complete any delivery at all. Only treat this as fatal when
        // there's truly nothing to fall back on; otherwise just keep
        // showing the cached data and let the driver carry on (the
        // completion flow itself already queues offline via
        // offlineSyncService).
        if (isMounted && navigation.isFocused() && !initialDelivery) {
          Alert.alert('Error', message, [{ text: 'OK', onPress: () => navigation.goBack() }]);
        }
      } finally {
        if (isMounted) {
          setRefreshedOrder(deliveryId);
          if (!initialDelivery) setLoading(false);
        }
      }
    };

    fetchDelivery();
    return () => { isMounted = false; };
  }, [deliveryId, initialDelivery, navigation, session]);

  const isCollectionStop = isBagCollectionStop(displayedDelivery);
  const assignedPickup = displayedDelivery?.type === 'Collection';
  const captureDraft = useCollectionCapture({ enabled: assignedPickup, owner: actorId, orderId: deliveryId,
    session, scheduledTime: displayedDelivery?.scheduledTime });
  const draft = captureDraft.draft;
  const scannerMode = assignedPickup ? 'assigned_collection' : isCollectionStop ? 'collection' : 'delivery';
  const changeDraft = update => captureDraft.change(update).then(() => true).catch(error => {
    if (currentOrder.current === deliveryId && session === offlineSyncService.getSessionGeneration()) {
      Alert.alert('Pickup draft', error.message);
    }
    return false;
  });
  const receiptDetails = latestSubmission?.serverReceipt?.data?.delivery?.collectionDetails ||
    displayedDelivery?.collectionDetails;


  // Handle photo returned from camera
  useEffect(() => {
    if (route.params?.capturedPhoto && !checkingPhoto) {
      const { capturedPhoto, photoSource } = route.params;
      navigation.setParams({ capturedPhoto: undefined, photoSource: undefined });
      if (pendingCompletion || (assignedPickup && assignmentRemoved) || (capturedPhoto.capture && !belongsToCurrentSession(capturedPhoto.capture, deliveryId))) {
        return;
      }
      selectedCameraPhoto.current = capturedPhoto;
      setCameraSelection({ orderId: deliveryId, session, photo: capturedPhoto });

      // Continue the same flow automatically after photo capture.
      if (photoSource === 'complete-delivery' || photoSource === 'start-delivery' || photoSource === 'take-photo') {
        navigation.navigate('QRScanner', {
          deliveryId,
          mode: scannerMode
        });
      }
    }
  }, [deliveryId, navigation, route.params?.capturedPhoto, checkingPhoto, pendingCompletion, scannerMode, assignedPickup, assignmentRemoved]);

  const customer = delivery?.customer || {};
  const customerName = customer.name || delivery?.customerName || 'Customer';
  const address = customer.address || delivery?.address || 'Address not available';
  const customerZone =
    customer.zone || customer.area || customer.district || customer.sector ||
    delivery?.zone || delivery?.area || delivery?.district || delivery?.sector || 'Zone —';
  const customerPhone = customer.phone || delivery?.phone || delivery?.customerPhone || 'N/A';
  const bagsAssigned = delivery?.bagsAssigned ?? delivery?.items ?? 0;
  const stopNumber = delivery?.stop ?? delivery?.sequence ?? delivery?.order ?? null;
  const statusMeta = isCollectionStop
    ? { label: 'Collection', color: colors.purple }
    : delivery?.displayStatus === 'delivered' ? { label: 'Delivered', color: colors.lime }
    : delivery?.displayStatus === 'cancelled' ? { label: 'Failed', color: colors.danger }
    : { label: 'Pending', color: colors.blue };
  const rawAddressDetails = customer.addressDetails || delivery?.addressDetails || {};
  const addressDetails = [
    {
      label: 'Apartment',
      value: pickAddressDetailValue(rawAddressDetails, ['areaApartment', 'apartment', 'Apartment', 'apartmentNo', 'flat', 'unit'])
    },
    {
      label: 'Area',
      value: pickAddressDetailValue(rawAddressDetails, ['area', 'Area'])
    },
    {
      label: 'Building',
      value: pickAddressDetailValue(rawAddressDetails, ['building', 'Building', 'buildingName'])
    },
    {
      label: 'Floor',
      value: pickAddressDetailValue(rawAddressDetails, ['floor', 'Floor'])
    },
    {
      label: 'Street',
      value: pickAddressDetailValue(rawAddressDetails, ['street', 'Street'])
    },
  ].filter((item) => hasValue(item.value));
  const hasAddressDetails = addressDetails.length > 0;
  const fullAddressText = hasAddressDetails ? addressDetails.map((d) => d.value).join(', ') : address;
  const hasAddressText = !!fullAddressText && fullAddressText !== 'Address not available';
  const gpsLocation = delivery?.gpsLocation || {};
  const hasCoords = typeof gpsLocation.lat === 'number' && typeof gpsLocation.lng === 'number';
  // Google Maps only lights up when a real pin (lat/lng) is provided — no
  // falling back to a text-search link, per product intent.
  const mapsUrl = hasCoords
    ? `https://www.google.com/maps/search/?api=1&query=${gpsLocation.lat},${gpsLocation.lng}`
    : '';
  const hasMapLink = hasCoords;
  const twoGisUrl = hasCoords
    ? `https://2gis.ae/search/${gpsLocation.lat},${gpsLocation.lng}`
    : hasAddressText
      ? `https://2gis.ae/search/${encodeURIComponent(fullAddressText)}`
      : '';
  const has2GisTarget = twoGisUrl.length > 0;
  const deliveryWindow = (() => {
    const rawWindow = typeof delivery?.deliveryTime === 'string' ? delivery.deliveryTime.trim() : '';

    if (rawWindow) {
      const parts = rawWindow.split('•').map((part) => part.trim()).filter(Boolean);
      if (parts.length >= 2) {
        return {
          date: parts[0],
          time: parts.slice(1).join(' • '),
        };
      }

      return {
        date: '',
        time: rawWindow,
      };
    }

    if (delivery?.scheduledTime) {
      const date = new Date(delivery.scheduledTime);
      if (!Number.isNaN(date.getTime())) {
        return {
          date: date.toLocaleDateString(),
          time: date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        };
      }
    }

    return {
      date: 'Schedule pending',
      time: '',
    };
  })();
  const specialInstructions = customer.specialInstructions || delivery?.specialInstructions;

  const handleCopyAddress = async () => {
    if (!fullAddressText) return;

    try {
      await Clipboard.setStringAsync(fullAddressText);
      setAddressCopied(true);
      setTimeout(() => setAddressCopied(false), 1500);
    } catch (error) {
      logger.error('Failed to copy address:', error);
      Alert.alert('Copy failed', 'Could not copy the address. Please try again.');
    }
  };

  const handleAcknowledgeChange = async () => {
    if (acknowledgingChange) return;
    setAcknowledgingChange(true);
    try {
      await deliveryService.acknowledgeChange(deliveryId);
      setDelivery((d) => (d ? { ...d, changeFlag: { ...d.changeFlag, active: false } } : d));
    } catch (error) {
      logger.error('Failed to acknowledge delivery change:', error);
      Alert.alert('Could not clear', 'Please try again.');
    } finally {
      setAcknowledgingChange(false);
    }
  };

  const handleOpenMap = async () => {
    if (!hasMapLink) {
      return;
    }

    try {
      const supported = await Linking.canOpenURL(mapsUrl);
      if (!supported) {
        Alert.alert('Map unavailable', 'This Google Maps link cannot be opened on this device.');
        return;
      }

      await Linking.openURL(mapsUrl);
    } catch (error) {
      logger.error('Failed to open map link:', error);
      Alert.alert('Map unavailable', 'Unable to open the Google Maps link right now.');
    }
  };

  const handleOpenIn2GIS = async () => {
    if (!has2GisTarget) return;

    try {
      await Clipboard.setStringAsync(fullAddressText);
      setAddressCopied(true);
      setTimeout(() => setAddressCopied(false), 1500);

      const supported = await Linking.canOpenURL(twoGisUrl);
      if (!supported) {
        Alert.alert('2GIS unavailable', 'Address copied, but 2GIS could not be opened on this device.');
        return;
      }

      await Linking.openURL(twoGisUrl);
    } catch (error) {
      logger.error('Failed to open 2GIS:', error);
      Alert.alert('2GIS unavailable', 'Address copied, but unable to open 2GIS right now.');
    }
  };

  const handleCompleteDeliveryFlow = () => {
    if (checkingPhoto || pendingCompletion || delivery?.displayStatus === 'delivered' || submitting) {
      return;
    }
    if (photoScope && recovery?.failed) {
      retryRecovery(attempt => attempt + 1);
      return;
    }

    if (assignedPickup) {
      if (draft && !deliveryPhoto) navigation.navigate('Camera', {deliveryId, source:'collection-pickup'});
      else navigation.navigate('QRScanner', {deliveryId, mode:scannerMode});
      return;
    }
    const capture = selectedCameraPhoto.current?.capture;
    if (!deliveryPhoto || (capture && !belongsToCurrentSession(capture, deliveryId))) {
      navigation.navigate('Camera', {
        deliveryId,
        source: 'complete-delivery'
      });
      return;
    }

    navigation.navigate('QRScanner', {
      deliveryId,
      mode: scannerMode
    });
  };

  const submitDeliveryCompletion = async (bagId, acquisition, pickup) => {
    if (submitting || pendingSubmission.current || (assignedPickup && assignmentRemoved)) return;
    const session = offlineSyncService.getSessionGeneration();
    const submission = {};
    pendingSubmission.current = submission;
    setSubmitting(true);
    try {
      const quantities = pickup ? collectionQuantities(pickup) : null;
      if (pickup && (!deliveryPhoto || !captureDraft.ready || captureDraft.error)) throw new Error('Check that the pickup draft and photo are saved before submitting.');
      const capture = cameraPhoto?.capture;
      if (capture && !belongsToCurrentSession(capture, deliveryId)) throw new Error('Retake the photo for this delivery.');
      const now = new Date().toISOString();
      // A handset clock or fix in the future cannot substantiate this submission.
      const held = usesReviewPhoto && review.data.proof;
      const binding = held?.cameraBinding;
      const evidence = capture?.evidence || (binding?.actorId === actorId && binding?.orderId === deliveryId &&
        binding.capturedAt === held.photoCapturedAt && held.photoSource === 'camera' ? held : null);
      const camera = evidence?.photoCapturedAt && evidence.photoCapturedAt <= now ? evidence : {};
      const { location: shutterLocation, handsetFix, cameraBinding, photoSource, photoCapturedAt } = camera;
      const validFix = shutterLocation && handsetFix && handsetFix.observedAt <= now;
      const location = validFix ? shutterLocation : await legacyLocation();
      const labels = pickup?.labels;
      const cameraRead = pickup ? labels.length > 0 && labels.every(item => item.method === 'qr') && !quantities.incompleteIdentification
        : !!bagId && acquisition?.method === 'qr';
      let notes = cameraRead ? 'Bag label read by camera' : bagId ? 'Bag ID submitted without camera verification' : 'Driver completed delivery without a bag ID';
      if (pickup) notes = quantities.incompleteIdentification ? 'Pickup with incomplete label identification' : 'Pickup labels recorded at the assigned stop';
      if (cameraBinding && !validFix) {
        notes += '. Photo time is from the camera. GPS was unavailable at capture.';
        if (location) notes += ' The location was recorded at delivery completion.';
      }
      const proof = {
        timestamp: new Date().toISOString(),
        type: isCollectionStop ? 'bag_collection' : cameraRead ? 'qr_and_photo' : 'photo_only',
        verified: cameraRead,
        bagId: pickup && labels.length === 1 ? labels[0].bagId : bagId || null,
        ...(pickup ? { scannedBags: labels.map(item => item.bagId), bagAcquisitions: labels } : isCollectionStop && bagId && { scannedBags: [bagId] }),
        ...(bagId && acquisition && { bagAcquisitions: [{ orderId: deliveryId, bagId, ...acquisition }] }),
        deliveryMethod: cameraRead ? 'qr_verified' : 'photo_only',
        qrSkipped: pickup ? !labels.length : !bagId,
        notes,
        ...(cameraBinding && { cameraBinding, photoSource, photoCapturedAt }),
        ...(validFix && { location, handsetFix }),
      };
      const assertCurrent = () => {
        if (pendingSubmission.current !== submission || currentOrder.current !== deliveryId ||
            session !== offlineSyncService.getSessionGeneration()) {
          throw new Error('Delivery or account changed. Please try again.');
        }
      };
      assertCurrent();
      const photoAsset = cameraPhoto?.uri ? { uri: cameraPhoto.uri, clientId: cameraPhoto.clientId, orderId: deliveryId }
        : (usesReviewPhoto && reviewPhoto) || deliveryPhoto;
      const photoUrl = typeof deliveryPhoto === 'string' && /^(https?:\/\/|\/uploads\/)/i.test(deliveryPhoto) ? deliveryPhoto : null;
      const proofData = { ...proof, images: photoUrl ? [photoUrl] : [], photoUrl };
      assertCurrent();
      const photo = !photoUrl && photoAsset ? (typeof photoAsset === 'string' ? { uri: photoAsset } : photoAsset) : undefined;
      // The queue owns the JPEG and the original observation before any upload.
      // Saving succeeds locally; "synced" is shown only after server acceptance.
      const result = await dispatch(completeDelivery({ deliveryId, proof: proofData, photo, photoUrl, bagId, location,
        stopType: displayedDelivery?.type, expectedScheduledTime: pickup?.expectedScheduledTime || displayedDelivery?.scheduledTime,
        ...(pickup && { ...quantities, operationId: pickup.operationId }), background: true,
      })).unwrap();
      if (pickup) await captureDraft.submitted(pickup.operationId).catch(() => logger.warn('Pickup saved in queue; draft cleanup pending'));
      if (capture) await releaseProofPhoto(cameraPhoto, { keepFile: !!(result?.queued || result?.collectionOpen) })
        .catch(() => logger.warn('Could not release uploaded photo draft'));
      assertCurrent();
      if (result?.collectionOpen) {
        Alert.alert('Collection still open', 'Bag submitted for review. Your photo and scan are saved.');
        return;
      }

      if (!(result?.queued && isCollectionStop)) setDelivery((d) => (d ? { ...d, displayStatus: 'delivered' } : d));
      setDoneMode(result?.queued ? (isCollectionStop ? 'collection-offline' : 'delivered-offline') : hasBagExceptions(result) ? 'delivered-review' : 'delivered');
      setStep('done');
    } catch (error) {
      if (pendingSubmission.current !== submission || currentOrder.current !== deliveryId ||
          session !== offlineSyncService.getSessionGeneration()) return;
      logger.error('Could not complete delivery:', error?.message);
      Alert.alert('Delivery not saved', typeof error === 'string' ? error : error?.message || 'Please try again.');
    } finally {
      if (pendingSubmission.current === submission) {
        pendingSubmission.current = null;
        if (currentOrder.current === deliveryId) setSubmitting(false);
      }
    }
  };

  const handleReportFailed = async () => {
    if (!failReason || failSubmitting) return;
    setFailSubmitting(true);
    try {
      const result = await dispatch(updateDeliveryStatus({
        deliveryId,
        status: 'cancelled',
        background: true,
        proof: {
          timestamp: new Date().toISOString(),
          failReason,
          note: failNote.trim(),
        },
      })).unwrap();
      setDelivery((d) => (d ? { ...d, displayStatus: 'cancelled' } : d));
      setDoneMode(result?.queued ? 'failed-offline' : 'failed');
      setStep('done');
    } catch (error) {
      Alert.alert('Report not saved', typeof error === 'string' ? error : error?.message || 'Please try again.');
    } finally {
      setFailSubmitting(false);
    }
  };

  const captureDoor = () => navigation.navigate('Camera', {deliveryId, source:'collection-door', expectedScheduledTime:displayedDelivery.scheduledTime});
  const handleReportNoBags = () => {
    if (!noBagsAllowed.current || !captureDraft.ready || captureDraft.error || submitting || pendingSubmission.current || pendingCompletion || checkingPhoto) return;
    if (!doorPhoto) {
      if (!draft) { captureDoor(); return; }
      Alert.alert('Discard pickup draft?', 'Remove the labels and quantity entered for this pickup and take a new door photo?', [
        {text:'Keep pickup',style:'cancel'},
        {text:'Discard and take photo',style:'destructive',onPress:async()=>{
          if (!noBagsAllowed.current || pendingSubmission.current || currentOrder.current!==deliveryId || session!==offlineSyncService.getSessionGeneration()) return;
          const switching = {};
          pendingSubmission.current=switching; setSubmitting(true);
          try {
            await captureDraft.submitted(draft.operationId);
            if (cameraPhoto) await releaseProofPhoto(cameraPhoto);
            if (!noBagsAllowed.current || currentOrder.current!==deliveryId || session!==offlineSyncService.getSessionGeneration()) return;
            selectedCameraPhoto.current=null; setCameraSelection(null); captureDoor();
          } catch (error) {
            Alert.alert('Could not switch attempt',error.message || 'Reopen the pickup and try again.');
          } finally {
            if (pendingSubmission.current===switching) {pendingSubmission.current=null;setSubmitting(false);}
          }
        }},
      ]);
      return;
    }
    const { capture, clientId, uri } = doorPhoto;
    const evidence = capture.evidence;
    if (!belongsToCurrentSession(capture, deliveryId) || !uri || !clientId ||
        evidence?.photoSource !== 'camera' || evidence.cameraBinding?.orderId !== deliveryId ||
        evidence.cameraBinding?.actorId !== actorId || evidence.cameraBinding?.capturedAt !== evidence.photoCapturedAt ||
        !Number.isFinite(Date.parse(evidence.photoCapturedAt)) || Date.parse(evidence.photoCapturedAt) > Date.now() ||
        !capture.expectedScheduledTime || Date.parse(capture.expectedScheduledTime) !== Date.parse(displayedDelivery.scheduledTime)) {
      Alert.alert('Retake door photo', 'The saved photo does not match this visit. Take a new door photo.');
      return;
    }
    let confirmed = false;
    Alert.alert('No bags available?', 'Confirm this visit with the door photo. No pickup will be recorded.', [
      {text:'Cancel', style:'cancel'},
      {text:'Confirm no bags', onPress:async () => {
        if (!noBagsAllowed.current || currentOrder.current !== deliveryId || !belongsToCurrentSession(capture, deliveryId) ||
            selectedCameraPhoto.current !== doorPhoto || pendingSubmission.current || confirmed) return;
        confirmed = true;
        const submission = {};
        pendingSubmission.current = submission; setSubmitting(true);
        try {
          const result = await dispatch(completeDelivery({deliveryId,stopType:'Collection',noBagsAvailable:true,
            reportedQuantity:0,incompleteIdentification:false,expectedScheduledTime:capture.expectedScheduledTime,
            operationId:'mobile:door:'+clientId,photo:{uri,clientId,orderId:deliveryId},
            proof:{...evidence,type:'bag_collection',timestamp:evidence.photoCapturedAt,notes:'Driver reported no bags at the pickup location.'},
            ...(evidence.handsetFix && evidence.location && {location:evidence.location}), background:true,
          })).unwrap();
          await releaseProofPhoto(doorPhoto,{keepFile:!!result?.queued}).catch(()=>logger.warn('Door photo draft cleanup pending'));
          if (currentOrder.current !== deliveryId || !belongsToCurrentSession(capture, deliveryId)) return;
          setDoneMode(result?.queued ? 'no-bags-offline' : 'no-bags'); setStep('done');
        } catch (error) {
          if (currentOrder.current === deliveryId && belongsToCurrentSession(capture, deliveryId)) Alert.alert('Report not saved', typeof error==='string' ? error : error.message);
        } finally {
          if (pendingSubmission.current === submission) {pendingSubmission.current=null; setSubmitting(false);}
        }
      }},
    ]);
  };
  const cancelDoor = async () => {
    if (!doorPhoto || submitting || pendingSubmission.current) return;
    try {
      await releaseProofPhoto(doorPhoto);
      if (selectedCameraPhoto.current === doorPhoto) {selectedCameraPhoto.current=null;setCameraSelection(null);}
    } catch { Alert.alert('Door photo retained', 'Could not clear the saved selection. Reopen this stop and retry.'); }
  };
  const confirmPickup = () => {
    if (!draft || !deliveryPhoto || doorPhoto || !captureDraft.ready || submitting || assignmentRemoved) return;
    let confirmed = false;
    Alert.alert('Confirm pickup?', 'Submit the pickup photo and recorded bag details for this stop?', [
      {text:'Cancel',style:'cancel'}, {text:'Confirm pickup',onPress:()=>{
        if (confirmed || currentOrder.current!==deliveryId || actorId!==offlineSyncService.getAccountId() || session!==offlineSyncService.getSessionGeneration()) return;
        confirmed = true;
        return submitDeliveryCompletion(null,null,draft);
      }},
    ]);
  };

  const handleRetryDelivery = async () => {
    if (retrying) return;
    setRetrying(true);
    try {
      await dispatch(updateDeliveryStatus({ deliveryId, status: 'pending', background: true })).unwrap();
      setDelivery((d) => (d ? { ...d, displayStatus: 'pending' } : d));
    } catch (error) {
      Alert.alert('Retry not saved', typeof error === 'string' ? error : error?.message || 'Please try again.');
    } finally {
      setRetrying(false);
    }
  };

  useEffect(() => {
    const scannedBagId = route.params?.scannedBagId;
    const skip = route.params?.qrSkipped === true;
    if (!scannedBagId && !skip) { consumedScannerResult.current = null; return; }
    const resultKey = JSON.stringify([deliveryId, session, scannedBagId, skip, route.params?.acquisition]);
    if (consumedScannerResult.current === resultKey || checkingPhoto || (photoScope && recovery?.failed)) {
      return;
    }

    if (!pendingCompletion && (awaitingRemotePhoto || (assignedPickup && !captureDraft.ready))) return;
    consumedScannerResult.current = resultKey;
    navigation.setParams({ scannedBagId: undefined, acquisition: undefined, qrSkipped: undefined });
    if (pendingCompletion || (assignedPickup && assignmentRemoved) || delivery?.displayStatus === 'delivered') return;

    if (assignedPickup && (skip || isBagCode(scannedBagId))) {
      if (doorPhoto) return;
      const acquisition = route.params?.acquisition;
      changeDraft(value => skip ? { ...value, unreadable: true } : addCollectionLabel(value, deliveryId, scannedBagId, acquisition)).then(saved=>{
        if (saved && !deliveryPhoto && currentOrder.current===deliveryId && session===offlineSyncService.getSessionGeneration()) {
          navigation.navigate('Camera',{deliveryId,source:'collection-pickup'});
        }
      });
      return;
    }
    if ((skip && !isCollectionStop) || isBagCode(scannedBagId)) {
      if (!deliveryPhoto) {
        navigation.navigate('Camera', { deliveryId, source: 'complete-delivery' });
        return;
      }
      submitDeliveryCompletion(scannedBagId || null, route.params?.acquisition);
      return;
    }

    Alert.alert('Invalid Bag', 'Please scan a valid bag QR code starting with BAG_');
  }, [navigation, route.params?.scannedBagId, route.params?.qrSkipped, checkingPhoto, photoScope, recovery?.failed, pendingCompletion, awaitingRemotePhoto, assignedPickup, assignmentRemoved, captureDraft.ready]);

  const getNextStep = () => {
    if (delivery?.displayStatus === 'delivered') {
      return {
        title: isCollectionStop ? 'Collection closed' : 'Delivery Complete',
        description: isCollectionStop ? receiptDetails?.noBagsAvailable ? 'No bags were available at this stop' : receiptDetails?.partialReturn ? 'Partial pickup recorded' : 'This collection stop has been completed' : 'This delivery has been completed',
        buttonText: isCollectionStop ? 'Collection closed' : 'Delivered',
        onPress: null,
        icon: 'checkmark-circle',
        color: colors.lime,
        disabled: true
      };
    }

    return {
      title: 'Complete Delivery',
      description: assignedPickup && assignmentRemoved ? 'This pickup is no longer on your worklist.' : checkingPhoto ? 'Checking for a saved photo'
        : photoScope && recovery?.failed ? 'Could not read the saved photo on this device'
        : review ? 'This collection is still open. Your original photo and scan are saved.'
        : assignedPickup ? draft && !deliveryPhoto ? 'Take a pickup photo to continue' : 'Add a label to this pickup' : deliveryPhoto
        ? 'Continue to QR scan and submit delivery proof'
        : 'Take photo first, then QR scanner opens automatically',
      buttonText: photoScope && recovery?.failed ? 'Retry photo recovery' : review ? 'Scan corrected bag label' : assignedPickup ? draft && !deliveryPhoto ? 'Take pickup photo' : draft ? 'Scan another label' : 'Scan bag' : 'Complete Delivery',
      onPress: handleCompleteDeliveryFlow,
      icon: deliveryPhoto ? 'qr-code' : 'camera',
      color: colors.lime,
      disabled: (assignedPickup && (assignmentRemoved || !captureDraft.ready)) || checkingPhoto
    };
  };

  const nextStep = getNextStep();
  const isFailed = delivery?.displayStatus === 'cancelled';
  const backToDeliveries = () => navigation.popTo('DeliveriesList', { refresh: true }, { merge: true });

  if (loading) {
    return (
      <View className="flex-1 justify-center items-center bg-matterBg p-6">
        <ActivityIndicator size="large" color={colors.lime} />
        <Text className="mt-3 text-base text-matterMuted text-center">Loading delivery...</Text>
      </View>
    );
  }

  if (!delivery) {
    return (
      <View className="flex-1 justify-center items-center bg-matterBg p-6">
        <Ionicons name="alert-circle-outline" size={40} color={colors.muted} />
        <Text className="mt-3 text-base text-matterMuted text-center">Delivery details unavailable.</Text>
      </View>
    );
  }

  // ── STEP: FAIL — pick a reason, add a note, report the stop as failed ──
  if (step === 'fail' && !pendingCompletion) {
    const failReady = !!failReason;
    return (
      <View className="flex-1 bg-matterBg">
        <View className="px-5 flex-row items-center gap-3" style={{ paddingTop: insets.top + 16 }}>
          <TouchableOpacity
            className="w-10 h-10 rounded-full bg-matterCard items-center justify-center"
            onPress={() => setStep('details')}
          >
            <Ionicons name="arrow-back" size={20} color={colors.text} />
          </TouchableOpacity>
          <Text className="text-xl font-black text-matterText">Can't deliver</Text>
        </View>
        <ScrollView className="flex-1 px-5 pt-5">
          <Text className="text-sm text-matterMuted mb-4">Why can't this stop be delivered?</Text>
          <View className="gap-2.5">
            {FAIL_REASONS.map((reason) => {
              const active = failReason === reason.key;
              return (
                <TouchableOpacity
                  key={reason.key}
                  className="flex-row items-center gap-3 rounded-3xl p-4"
                  style={{
                    backgroundColor: active ? colors.danger : colors.card,
                    borderWidth: 1.5,
                    borderColor: active ? colors.danger : colors.border,
                  }}
                  onPress={() => setFailReason(reason.key)}
                  activeOpacity={0.85}
                >
                  <View
                    className="w-10 h-10 rounded-full items-center justify-center"
                    style={{ backgroundColor: active ? colors.bgAlt : colors.bg }}
                  >
                    <Ionicons name={reason.icon} size={18} color={colors.text} />
                  </View>
                  <View className="flex-1">
                    <Text className="text-base font-bold text-matterText">{reason.label}</Text>
                    <Text className="text-xs mt-0.5" style={{ color: active ? 'rgba(237,229,222,.8)' : colors.muted }}>
                      {reason.hint}
                    </Text>
                  </View>
                </TouchableOpacity>
              );
            })}
          </View>

          <Text className="text-xs uppercase tracking-[1px] text-matterMuted mt-5 mb-2">Note to ops (optional)</Text>
          <TextInput
            value={failNote}
            onChangeText={setFailNote}
            placeholder="Anything ops should know"
            placeholderTextColor={colors.muted}
            className="bg-matterCard border border-matterBorder rounded-2xl px-4 py-3.5 text-base text-matterText"
            multiline
          />

          <TouchableOpacity
            className="rounded-full py-4 items-center mt-5"
            style={{ backgroundColor: failReady ? colors.danger : colors.border, opacity: failSubmitting ? 0.7 : 1 }}
            onPress={handleReportFailed}
            disabled={!failReady || failSubmitting}
          >
            {failSubmitting ? (
              <ActivityIndicator size="small" color={colors.text} />
            ) : (
              <Text className="font-bold text-base" style={{ color: failReady ? colors.text : colors.muted }}>
                Report failed stop
              </Text>
            )}
          </TouchableOpacity>
          <TouchableOpacity className="py-3.5 items-center" onPress={() => setStep('details')}>
            <Text className="text-matterMuted font-semibold">Cancel</Text>
          </TouchableOpacity>
        </ScrollView>
      </View>
    );
  }

  // ── STEP: DONE — confirmation after completing or failing a stop ──
  const collectionNeedsCorrection = review && doneMode === 'collection-offline';
  if ((step === 'done' && !collectionNeedsCorrection) || pendingCompletion) {
    const noBagsDone = latestSubmission?.data?.noBagsAvailable === true || doneMode.startsWith('no-bags');
    const failedDone = !pendingCompletion && (doneMode === 'failed' || doneMode === 'failed-offline');
    const blocked = latestSubmission?.status === 'failed' && latestSubmission.retryable === false;
    const waitingAuth = latestSubmission?.status === 'waiting_auth';
    const offline = !blocked && (pendingCompletion || doneMode.endsWith('-offline'));
    return (
      <View className="flex-1 bg-matterBg items-center justify-center px-8">
        <View
          className="w-20 h-20 rounded-full items-center justify-center mb-4"
          style={{ backgroundColor: failedDone ? colors.danger : colors.lime }}
        >
          <Text className="text-4xl font-black" style={{ color: failedDone ? colors.text : colors.bgAlt }}>
            {failedDone ? '!' : '✓'}
          </Text>
        </View>
        <Text className="text-2xl font-black text-matterText text-center">
          {blocked ? 'Needs attention' : noBagsDone ? (offline ? 'No-bag report saved' : 'No bags available') : failedDone ? (offline ? 'Report saved' : 'Reported failed') : isCollectionStop ? (offline ? 'Collection pending sync' : receiptDetails?.partialReturn ? 'Partial pickup recorded' : 'Collection recorded') : offline ? 'Delivery saved' : 'Delivered'}
        </Text>
        <Text className="text-sm text-matterMuted text-center mt-2">
          {customerName} · {blocked ? 'saved evidence needs correction' : offline ? 'proof saved on this device' : noBagsDone ? 'checked location, no pickup' : failedDone ? 'ops notified, stop moved to Failed' : 'proof submitted'}
        </Text>
        <Text className="text-xs font-bold mt-2" style={{ color: offline ? colors.blue : colors.lime }}>
          {blocked ? latestSubmission.error : waitingAuth ? "Sign in again to send this saved action." : offline ? "Saved on this phone. Waiting for server confirmation." : noBagsDone ? 'Server confirmed the no-bag report. No pickup was recorded.' : doneMode === 'delivered-review' ? 'Food delivery saved. Bag submitted for review.' : 'Synced to ops'}
        </Text>
        {assignedPickup && (
          <Text className="text-sm text-matterMuted mt-2">
            Reported bags: {latestSubmission?.data?.reportedQuantity ?? receiptDetails?.reportedQuantity ?? (noBagsDone ? 0 : 'Not recorded')}
          </Text>
        )}
        <TouchableOpacity
          className="rounded-full px-10 py-4 mt-7 bg-matterBlue"
          onPress={backToDeliveries}
        >
          <Text className="text-matterBgAlt font-bold text-base">Back to deliveries</Text>
        </TouchableOpacity>
      </View>
    );
  }

  // ── STEP: DETAILS ──
  return (
    <View className="flex-1 bg-matterBg">
      <View className="px-5 flex-row items-center gap-3" style={{ paddingTop: insets.top + 16 }}>
        <TouchableOpacity
          className="w-10 h-10 rounded-full bg-matterCard items-center justify-center"
          onPress={() => navigation.goBack()}
        >
          <Ionicons name="arrow-back" size={20} color={colors.text} />
        </TouchableOpacity>
        <Text className="text-xl font-black text-matterText">Stop details</Text>
      </View>
      <ScrollView className="flex-1" contentContainerStyle={{ padding: 20 }}>
        <View className="bg-matterCard rounded-3xl p-[22px]">
          <View className="flex-row justify-between items-center gap-2">
            <View className="flex-row items-center gap-[10px] flex-1">
              <View className="rounded-[10px] w-7 h-7 items-center justify-center" style={{ backgroundColor: colors.cardAlt }}>
                <Text className="text-matterMuted text-[13px] font-bold">{stopNumber ?? '•'}</Text>
              </View>
              <Text className="text-[21px] font-black text-matterText flex-1" numberOfLines={1}>{customerName}</Text>
            </View>
            <View className="rounded-full px-3 py-[5px]" style={{ backgroundColor: statusMeta.color }}>
              <Text className="text-[11px] font-bold" style={{ color: colors.bgAlt }}>{statusMeta.label}</Text>
            </View>
          </View>

          <View className="mt-[18px] gap-3">
            <View className="flex-row justify-between gap-3">
              <Text className="text-sm text-matterMuted">Zone</Text>
              <Text className="text-sm font-semibold text-matterText">{customerZone}</Text>
            </View>
            <View className="flex-row justify-between items-start gap-3">
              <Text className="text-sm text-matterMuted mt-0.5">Address</Text>
              <TouchableOpacity
                className="flex-1 flex-row items-center justify-end gap-1.5 ml-4"
                onPress={handleCopyAddress}
                activeOpacity={0.6}
                hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
              >
                <Text className="text-sm font-semibold text-matterText text-right flex-1">
                  {fullAddressText}
                </Text>
                <Ionicons
                  name={addressCopied ? 'checkmark-circle' : 'copy-outline'}
                  size={16}
                  color={addressCopied ? colors.lime : colors.muted}
                />
              </TouchableOpacity>
            </View>
            <View className="flex-row justify-between gap-3">
              <Text className="text-sm text-matterMuted">Window</Text>
              <Text className="text-sm font-semibold text-matterText">
                {assignedPickup ? [deliveryWindow.date, 'Time not confirmed'].filter(Boolean).join(' · ') : [deliveryWindow.date, deliveryWindow.time].filter(Boolean).join(' · ') || 'Schedule pending'}
              </Text>
            </View>
            <View className="flex-row justify-between gap-3">
              <Text className="text-sm text-matterMuted">Phone</Text>
              <Text className="text-sm font-semibold text-matterText">{customerPhone}</Text>
            </View>
            <View className="flex-row justify-between items-center gap-3">
              <Text className="text-sm text-matterMuted">{assignedPickup ? 'Expected bags' : 'Bags'}</Text>
              <View className="rounded-full px-3 py-[5px]" style={{ backgroundColor: 'rgba(77,158,255,0.16)' }}>
                <Text className="text-xs font-bold" style={{ color: colors.blue }}>
                  {assignedPickup ? displayedDelivery.collectionRequest?.expectedQuantity ?? 'Not confirmed' : '📦 ' + bagsAssigned + (bagsAssigned === 1 ? ' bag' : ' bags')}
                </Text>
              </View>
            </View>
          </View>
        </View>

        {assignedPickup && (receiptDetails?.completionReceipt || receiptDetails?.syncReview || receiptDetails?.manualReport || delivery?.displayStatus === 'delivered') && (
          <View className="bg-matterCard rounded-3xl mt-3 p-4">
            <Text className="text-matterText font-bold">
              {receiptDetails?.syncReview?.eventId ? 'Needs review' : receiptDetails?.noBagsAvailable ? 'No-bag attempt' : receiptDetails?.partialReturn ? 'Partial pickup' : delivery?.status === 'collected' ? 'Pickup recorded' : 'Collection history'}
            </Text>
            <Text className="text-matterMuted">Reported bags: {receiptDetails?.syncReview?.reportedQuantity ?? receiptDetails?.reportedQuantity ?? (receiptDetails?.noBagsAvailable ? 0 : 'Not recorded')}</Text>
            <Text className="text-matterMuted">Validated labels: {receiptDetails?.validatedLabelCount ?? (receiptDetails?.noBagsAvailable ? 0 : 'Not recorded')}</Text>
            {!!(receiptDetails?.syncReview?.occurredAt || receiptDetails?.completionReceipt?.occurredAt) && (
              <Text className="text-matterMuted">Attempt: {receiptDetails.syncReview?.occurredAt || receiptDetails.completionReceipt.occurredAt}</Text>
            )}
            {!!(receiptDetails?.syncReview?.receivedAt || receiptDetails?.completionReceipt?.receivedAt) && (
              <Text className="text-matterMuted">Server receipt: {receiptDetails.syncReview?.receivedAt || receiptDetails.completionReceipt.receivedAt}</Text>
            )}
          </View>
        )}

        {!!delivery?.changeFlag?.active && (
          <View
            className="mt-3.5 rounded-3xl p-4"
            style={{ backgroundColor: colors.card, borderWidth: 1.5, borderColor: colors.purple }}
          >
            <View className="flex-row gap-3 items-center">
              <View
                className="w-[34px] h-[34px] rounded-full items-center justify-center"
                style={{ backgroundColor: colors.purple }}
              >
                <Text style={{ color: colors.bgAlt, fontSize: 17 }}>⟳</Text>
              </View>
              <View className="flex-1">
                <Text className="text-[10.5px] uppercase tracking-[1px] font-bold" style={{ color: colors.purple }}>
                  Changed since assignment
                </Text>
                <Text className="text-sm font-semibold mt-1 text-matterText">{delivery.changeFlag.note}</Text>
              </View>
            </View>
            <TouchableOpacity
              className="rounded-full items-center mt-3 py-2.5"
              style={{ backgroundColor: colors.purple, opacity: acknowledgingChange ? 0.7 : 1 }}
              onPress={handleAcknowledgeChange}
              disabled={acknowledgingChange}
            >
              {acknowledgingChange ? (
                <ActivityIndicator size="small" color={colors.bgAlt} />
              ) : (
                <Text style={{ color: colors.bgAlt, fontWeight: '700', fontSize: 13 }}>Got it</Text>
              )}
            </TouchableOpacity>
          </View>
        )}

        {!!specialInstructions && (
          <View
            className="mt-3.5 rounded-3xl p-5 flex-row gap-3.5 items-start overflow-hidden"
            style={{ backgroundColor: colors.paper }}
          >
            <View
              className="absolute rounded-full"
              style={{ right: -26, top: -26, width: 96, height: 96, backgroundColor: 'rgba(5,23,71,0.06)' }}
            />
            <View className="w-[38px] h-[38px] rounded-full items-center justify-center bg-matterBgAlt">
              <Text style={{ fontSize: 17 }}>📝</Text>
            </View>
            <View className="flex-1">
              <Text className="text-[11px] uppercase tracking-[1px] font-bold" style={{ color: colors.bgAlt, opacity: 0.6 }}>
                Customer note
              </Text>
              <Text className="text-[15px] font-semibold mt-1" style={{ color: colors.bgAlt }}>{specialInstructions}</Text>
            </View>
          </View>
        )}

        <View className="flex-row gap-2.5 mt-3.5">
          <TouchableOpacity
            className="flex-1 flex-row items-center justify-center rounded-full"
            style={{
              backgroundColor: colors.card,
              borderWidth: 1.5,
              borderColor: colors.border,
              paddingVertical: 13,
              gap: 10,
              opacity: hasMapLink ? 1 : 0.45,
            }}
            onPress={handleOpenMap}
            disabled={!hasMapLink}
            activeOpacity={0.7}
          >
            <GoogleMapsIcon size={22} />
            <Text style={{ color: colors.text, fontSize: 14, fontWeight: '700' }}>Maps</Text>
          </TouchableOpacity>

          <TouchableOpacity
            className="flex-1 flex-row items-center justify-center rounded-full"
            style={{
              backgroundColor: colors.card,
              borderWidth: 1.5,
              borderColor: colors.border,
              paddingVertical: 13,
              gap: 10,
              opacity: has2GisTarget ? 1 : 0.45,
            }}
            onPress={handleOpenIn2GIS}
            disabled={!has2GisTarget}
            activeOpacity={0.7}
          >
            <TwoGisIcon size={22} />
            <Text style={{ color: colors.text, fontSize: 14, fontWeight: '700' }}>2GIS</Text>
          </TouchableOpacity>
        </View>

        {isFailed ? (
          <View className="mt-3.5 rounded-3xl p-5" style={{ borderWidth: 1.5, borderColor: colors.danger }}>
            <View className="flex-row items-start gap-3">
              <Text style={{ color: colors.danger, fontSize: 18 }}>⚠</Text>
              <View className="flex-1">
                <Text className="text-xs uppercase tracking-[1px] font-bold" style={{ color: colors.danger }}>
                  Marked failed
                </Text>
                <Text className="text-sm text-matterMuted mt-1.5">
                  Ops has been notified. Retry once resolved.
                </Text>
              </View>
            </View>
            <TouchableOpacity
              className="rounded-full py-3.5 items-center mt-4 bg-matterBlue"
              style={{ opacity: retrying ? 0.7 : 1 }}
              onPress={handleRetryDelivery}
              disabled={retrying}
            >
              {retrying ? (
                <ActivityIndicator size="small" color={colors.bgAlt} />
              ) : (
                <Text className="text-matterBgAlt font-bold">Retry this stop</Text>
              )}
            </TouchableOpacity>
          </View>
        ) : (
          <>
            {!doorPhoto && <TouchableOpacity
              className="flex-row items-center p-5 mt-3.5 rounded-3xl"
              style={{ backgroundColor: nextStep.color, opacity: nextStep.disabled || submitting ? 0.6 : 1 }}
              onPress={nextStep.onPress}
              disabled={nextStep.disabled || submitting}
            >
              {submitting ? (
                <>
                  <ActivityIndicator size="small" color={colors.bgAlt} />
                  <View className="flex-1 ml-3">
                    <Text className="text-matterBgAlt text-lg font-bold">Processing...</Text>
                    <Text className="text-matterBgAlt/80 text-sm mt-0.5">Completing delivery</Text>
                  </View>
                </>
              ) : (
                <>
                  <Ionicons name={nextStep.icon} size={24} color={colors.bgAlt} />
                  <View className="flex-1 ml-3">
                    <Text className="text-matterBgAlt text-lg font-bold">{nextStep.buttonText}</Text>
                    <Text className="text-matterBgAlt/80 text-sm mt-0.5">{nextStep.description}</Text>
                  </View>
                  {!nextStep.disabled && <Ionicons name="chevron-forward" size={20} color={colors.bgAlt} />}
                </>
              )}
            </TouchableOpacity>}

            {assignedPickup && !doorPhoto && !!draft && !nextStep.disabled && (
              <View className="bg-matterCard rounded-3xl mt-3 p-4">
                <Text className="text-matterText font-bold">Pickup evidence</Text>
                {draft.labels.map(item => <Text key={item.bagId} className="text-matterMuted">{item.bagId} · {item.method === 'qr' ? 'Camera scan' : 'Manual entry'}</Text>)}
                {draft.unreadable && <Text className="text-matterMuted">Unreadable label recorded</Text>}
                <Text className="text-matterText mt-3">Number picked up (optional)</Text>
                <TextInput accessibilityLabel="Number picked up" placeholder="Not recorded" placeholderTextColor={colors.muted}
                  keyboardType="number-pad" maxLength={3} value={draft.quantity} editable={!submitting}
                  className="bg-matterBg text-matterText p-3 my-2 rounded-xl"
                  onChangeText={quantity => changeDraft(previous => ({ ...previous, quantity }))} />
                <TouchableOpacity accessibilityRole="button" className="bg-matterLime p-4 rounded-xl items-center"
                  disabled={!deliveryPhoto || submitting || !captureDraft.ready || !!captureDraft.error || checkingPhoto || pendingCompletion}
                  onPress={confirmPickup}>
                  <Text className="text-matterBgAlt font-bold">Submit pickup</Text>
                </TouchableOpacity>
              </View>
            )}
            {!!captureDraft.error && assignedPickup && <Text accessibilityRole="alert" className="text-matterMuted">{captureDraft.error}</Text>}
            {canReportNoBags && (
              <TouchableOpacity accessibilityRole="button" className="items-center py-4"
                onPress={handleReportNoBags} disabled={assignmentRemoved || !captureDraft.ready || !!captureDraft.error || submitting || checkingPhoto || pendingCompletion || recovery?.failed}>
                <Text className="text-matterBlue font-bold">{doorPhoto ? 'Confirm no bags' : 'Bag not there'}</Text>
              </TouchableOpacity>
            )}

            {doorPhoto && !nextStep.disabled && <View className="flex-row justify-around">
              <TouchableOpacity accessibilityRole="button" disabled={submitting} onPress={captureDoor}><Text className="text-matterBlue p-3">Retake door photo</Text></TouchableOpacity>
              <TouchableOpacity accessibilityRole="button" disabled={submitting} onPress={cancelDoor}><Text className="text-matterMuted p-3">Cancel no-bag report</Text></TouchableOpacity>
            </View>}
            {!assignedPickup && !nextStep.disabled && (
              <TouchableOpacity
                className="items-center py-4"
                onPress={() => { setFailReason(null); setFailNote(''); setStep('fail'); }}
              >
                <Text className="text-matterMuted font-semibold">Can't deliver? Report an issue</Text>
              </TouchableOpacity>
            )}
          </>
        )}
      </ScrollView>
    </View>
  );
};

export default DeliveryDetailsScreen;
