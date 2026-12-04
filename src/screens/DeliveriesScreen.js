import React, { useState, useCallback, useMemo, useEffect, useRef } from 'react';
import {
  View,
  Text,
  FlatList,
  TouchableOpacity,
  RefreshControl,
  Alert,
  ActivityIndicator,
  StyleSheet,
  TextInput,
} from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useDispatch, useSelector, useStore } from 'react-redux';
import { fetchDriverDeliveries, markDeliveryCompleted, processSyncQueue, recordQueuedAction } from '../store/deliveriesSlice';
import { offlineSyncService } from '../services/offlineSyncService';
import { isBagCollectionStop as isCollectionItem } from '../services/deliveryParser';
import { useAuth } from '../contexts/AuthContext';
import { notificationService } from '../services/notificationService';
import { isAvailableDeliveryDay } from '../utils/uaeTime';
import { colors } from '../theme/matterTheme';
import DeliveryDataNotice from '../components/DeliveryDataNotice';

const STATUS_TABS = [
  { key: 'pending', label: 'Pending', color: colors.blue },
  { key: 'collection', label: 'Collection', color: colors.purple },
  { key: 'delivered', label: 'Delivered', color: colors.lime },
  { key: 'failed', label: 'Failed', color: colors.danger },
];

const STATUS_META = {
  pending: { label: 'Pending', color: colors.blue },
  delivered: { label: 'Delivered', color: colors.lime },
  cancelled: { label: 'Failed', color: colors.danger },
};

const formatTiming = (scheduledTime) => {
  if (!scheduledTime) return 'Time pending';
  const date = new Date(scheduledTime);
  if (Number.isNaN(date.getTime())) return 'Time pending';
  return date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
};

const noteIcon = (text) => {
  if (/dog|animal|pet/i.test(text)) return '🐕';
  if (/call/i.test(text)) return '📞';
  if (/gate|lift|lobby|door/i.test(text)) return '🔑';
  return '📝';
};

const DeliveryItem = ({ item, index, onPress }) => {
  const customer = item.customer || {};
  const customerName = customer.name || item.customerName || 'Customer';
  const customerAddress = customer.address || item.address || 'Address not available';
  const customerZone =
    customer.zone || customer.area || customer.district || customer.sector ||
    item.zone || item.area || item.district || item.sector || 'Zone —';
  const instructions = customer.specialInstructions || item.specialInstructions || item.notes;
  const bagsAssigned = item.bagsAssigned ?? item.items ?? 0;
  const stopNumber = item.stop ?? item.sequence ?? item.order ?? index + 1;

  const isCollection = isCollectionItem(item);
  const meta = isCollection && item.displayStatus === 'pending'
    ? { label: 'Collection', color: colors.purple }
    : STATUS_META[item.displayStatus] || STATUS_META.pending;

  return (
    <TouchableOpacity
      className="bg-matterCard rounded-3xl p-[18px] mb-3 border-l-[5px]"
      style={{ borderLeftColor: meta.color }}
      onPress={() => onPress(item)}
      activeOpacity={0.85}
    >
      <View className="flex-row justify-between items-center gap-2">
        <View className="flex-row items-center gap-[9px] flex-1">
          <View className="bg-matterBg rounded-lg w-6 h-6 items-center justify-center">
            <Text className="text-matterMuted text-xs font-bold">{stopNumber}</Text>
          </View>
          <Text className="text-[17px] font-bold text-matterText flex-1" numberOfLines={1}>{customerName}</Text>
        </View>
        <View className="flex-row items-center gap-[6px]">
          {!!item.changeFlag?.active && (
            <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: colors.purple }} />
          )}
          <View className="rounded-full px-[11px] py-1" style={{ backgroundColor: meta.color }}>
            <Text className="text-xs font-bold" style={{ color: colors.bgAlt }}>{meta.label}</Text>
          </View>
        </View>
      </View>

      <View className="flex-row items-center gap-2 mt-2.5">
        <View className="rounded-full px-2.5 py-0.5 flex-shrink-0" style={{ borderWidth: 1.5, borderColor: colors.blue }}>
          <Text className="text-[11px] font-bold" style={{ color: colors.blue }}>{customerZone}</Text>
        </View>
        <Text className="text-matterPaper text-[13px] flex-1" numberOfLines={1}>{customerAddress}</Text>
      </View>

      <View className="flex-row items-center gap-2 mt-[9px]">
        <View className="rounded-full px-[11px] py-1" style={{ backgroundColor: 'rgba(77,158,255,0.16)' }}>
          <Text className="text-[11px] font-bold" style={{ color: colors.blue }}>
            📦 {bagsAssigned} bag{bagsAssigned === 1 ? '' : 's'}
          </Text>
        </View>
        <Text className="text-matterMuted text-[13px] font-semibold">⏱ {formatTiming(item.scheduledTime)}</Text>
      </View>

      {!!instructions && (
        <View className="flex-row items-start gap-2 mt-3 bg-matterBg rounded-2xl px-[13px] py-[11px]">
          <Text className="text-matterPaper text-[13px] leading-[18px] flex-1">
            {noteIcon(instructions)} {instructions}
          </Text>
        </View>
      )}
    </TouchableOpacity>
  );
};

const DeliveriesScreen = ({ navigation, route }) => {
  const dispatch = useDispatch();
  const store = useStore();
  const refreshPass = useRef(null);
  const listFocused = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const insets = useSafeAreaInsets();
  const { user, driverProfile } = useAuth();
  const { deliveries, loading, showTodayOnly, completedDeliveries, syncQueue, syncError } = useSelector((state) => state.deliveries);
  const [refreshing, setRefreshing] = useState(false);
  const [statusTab, setStatusTab] = useState('pending');
  const [searchTerm, setSearchTerm] = useState('');
  const openReviews = syncQueue.filter(item => item.status === 'needs_review');
  const checkReview = async item => {
    const session = offlineSyncService.getSessionGeneration();
    try {
      const closed = await offlineSyncService.checkCollectionReview(item.id);
      if (session !== offlineSyncService.getSessionGeneration()) return;
      if (closed) {
        dispatch(recordQueuedAction(closed));
        Alert.alert('Collection closed', 'The server confirmed this collection is complete. Its photo, scan and review receipt are saved.');
      } else {
        Alert.alert('Collection still open', 'Your photo and scan are saved. Contact operations or scan the corrected label at this stop.');
      }
    } catch {
      if (session === offlineSyncService.getSessionGeneration()) Alert.alert('Status unavailable', 'Your saved evidence is still on this device.');
    }
  };
  // Track previous delivery count to detect newly assigned deliveries
  const prevDeliveryCountRef = React.useRef(null);

  // Request notification permissions once when the screen first mounts
  useEffect(() => {
    notificationService.requestPermissions();
  }, []);

  // Fire a notification when new deliveries are added since the last fetch
  useEffect(() => {
    const current = Array.isArray(deliveries) ? deliveries.length : 0;
    if (prevDeliveryCountRef.current !== null && current > prevDeliveryCountRef.current) {
      notificationService.notifyNewDeliveries(current - prevDeliveryCountRef.current);
    }
    prevDeliveryCountRef.current = current;
  }, [deliveries]);

  const loadDeliveries = useCallback(() => {
    const driverId = driverProfile?.id || user?.id || user?._id;
    const session = offlineSyncService.getSessionGeneration();
    // Focus, an explicit refresh hint and a pull can describe the same refresh.
    // Share that pass rather than starting requests which invalidate each other.
    if (refreshPass.current && refreshPass.current.driverId === driverId && refreshPass.current.session === session) {
      return refreshPass.current.promise;
    }
    const pass = { driverId, session, promise: null };
    refreshPass.current = pass;
    const current = () => mounted.current && refreshPass.current === pass &&
      session === offlineSyncService.getSessionGeneration() &&
      (!driverId || String(driverId) === offlineSyncService.getAccountId());
    setRefreshing(true);
    pass.promise = (async () => {
      let request;
      try {
        if (driverId) {
          request = dispatch(fetchDriverDeliveries(driverId));
          await request.unwrap();
        } else if (current() && listFocused.current) {
          Alert.alert('Error', 'Driver profile not loaded. Please log in again.');
        }
      } catch (error) {
        // Another foreground recovery fetch may already have won. Its result
        // owns the list; an obsolete request must not display a failure alert.
        const latest = store.getState().deliveries.requests?.fetchDriverDeliveries;
        if (current() && listFocused.current && (!request || request.requestId === latest)) {
          Alert.alert('Error', typeof error === 'string' ? error : error?.message || 'Unable to load deliveries');
        }
      } finally {
        if (current() && driverId) {
          try { await dispatch(processSyncQueue()).unwrap(); } catch { /* Displayed by syncError below. */ }
        }
        if (refreshPass.current === pass) {
          refreshPass.current = null;
          if (mounted.current) setRefreshing(false);
        }
      }
    })();
    return pass.promise;
  }, [dispatch, store, driverProfile?.id, user?.id, user?._id]);

  useFocusEffect(
    useCallback(() => {
      listFocused.current = true;
      loadDeliveries();
      return () => { listFocused.current = false; };
    }, [loadDeliveries])
  );

  useEffect(() => {
    const shouldRefresh = route?.params?.refresh;
    const openTab = route?.params?.openTab;
    const completedDeliveryId = route?.params?.completedDeliveryId;

    if (!shouldRefresh && !openTab && !completedDeliveryId) {
      return;
    }

    if (openTab && STATUS_TABS.some((tab) => tab.key === openTab)) {
      setStatusTab(openTab);
    }

    if (completedDeliveryId) {
      dispatch(markDeliveryCompleted(completedDeliveryId));
    }

    loadDeliveries();

    navigation.setParams({
      refresh: undefined,
      openTab: undefined,
      completedDeliveryId: undefined,
    });
  }, [
    route?.params?.refresh,
    route?.params?.openTab,
    route?.params?.completedDeliveryId,
    loadDeliveries,
    navigation,
    dispatch,
  ]);

  // Memoized filtering and searching
  const filteredDeliveries = useMemo(() => {
    let filtered = deliveries;

    if (showTodayOnly) {
      filtered = filtered.filter(d => isAvailableDeliveryDay(d.scheduledTime));
    }

    if (statusTab === 'collection') {
      filtered = filtered.filter(d => isCollectionItem(d) && d.displayStatus === 'pending');
      filtered = filtered.filter(d => !completedDeliveries.includes(d._id));
    } else if (statusTab === 'pending') {
      filtered = filtered.filter(d => d.displayStatus === 'pending' && !isCollectionItem(d));
      filtered = filtered.filter(d => !completedDeliveries.includes(d._id));
    } else if (statusTab === 'failed') {
      filtered = filtered.filter(d => d.displayStatus === 'cancelled');
    } else {
      filtered = filtered.filter(d => d.displayStatus === statusTab && !isCollectionItem(d));
    }

    if (searchTerm.trim()) {
      const searchLower = searchTerm.trim().toLowerCase();
      filtered = filtered.filter(d => {
        const customerName = String(d.customer?.name || d.customerName || '').toLowerCase();
        const address = String(d.customer?.address || d.address || '').toLowerCase();
        const customerId = String(d.customer?.customerId || d.customerId || '').toLowerCase();
        const phone = String(d.customer?.phone || d.phone || d.customerPhone || '').toLowerCase();
        return customerName.includes(searchLower) || address.includes(searchLower) ||
               customerId.includes(searchLower) || phone.includes(searchLower);
      });
    }

    return filtered;
  }, [deliveries, statusTab, completedDeliveries, searchTerm, showTodayOnly]);

  const stats = useMemo(() => {
    const statsDeliveries = showTodayOnly
      ? deliveries.filter(d => isAvailableDeliveryDay(d.scheduledTime))
      : deliveries;
    const collections = statsDeliveries.filter(d => isCollectionItem(d) && d.displayStatus === 'pending' && !completedDeliveries.includes(d._id));
    const normalDeliveries = statsDeliveries.filter(d => !isCollectionItem(d));
    return {
      pending: normalDeliveries.filter(d => d.displayStatus === 'pending' && !completedDeliveries.includes(d._id)).length,
      delivered: normalDeliveries.filter(d => d.displayStatus === 'delivered').length,
      failed: statsDeliveries.filter(d => d.displayStatus === 'cancelled').length,
      collection: collections.length,
    };
  }, [deliveries, showTodayOnly, completedDeliveries]);

  const handleOpenDelivery = useCallback((delivery) => {
    if (!delivery?._id) return;
    navigation.navigate('DeliveryDetails', { deliveryId: delivery._id, delivery });
  }, [navigation]);

  const renderDeliveryItem = useCallback(({ item, index }) => (
    <DeliveryItem item={item} index={index} onPress={handleOpenDelivery} />
  ), [handleOpenDelivery]);

  const emptyStateLabel = STATUS_TABS.find((tab) => tab.key === statusTab)?.label.toLowerCase() ?? 'current';

  const statusCountMap = { pending: stats.pending, delivered: stats.delivered, collection: stats.collection, failed: stats.failed };

  const renderEmptyState = useMemo(() => {
    if (loading) {
      return (
        <View style={styles.loadingState}>
          <ActivityIndicator size="large" color={colors.lime} />
          <Text style={styles.emptySubtitle}>Loading deliveries...</Text>
        </View>
      );
    }
    return (
      <View style={styles.emptyState}>
        <Text style={styles.emptyTitle}>{`No ${emptyStateLabel} deliveries`}</Text>
        <Text style={styles.emptySubtitle}>Pull to refresh to check for new assignments</Text>
      </View>
    );
  }, [loading, emptyStateLabel]);

  return (
    <View style={styles.screen}>
      {/* ── Fixed header ── */}
      <View style={[styles.fixedHeader, { paddingTop: insets.top + 16 }]}>
        <Text style={styles.screenTitle}>Deliveries</Text>

        {syncQueue.some(item => item.bagUnderReview && item.status === 'synced') && (
          <Text style={{ color: colors.blue }}>Bag submissions sent for review.</Text>
        )}
        {(syncError || syncQueue.some(item => ['pending', 'syncing', 'failed'].includes(item.status))) && (
          <View style={{ paddingVertical: 10 }}>
            <Text style={{ color: syncError ? colors.danger : colors.blue }}>
              {syncError || 'Saved offline. Pull to refresh to sync.'}
            </Text>
          </View>
        )}

        {/* Search bar */}
        <View style={styles.searchWrapper}>
          <TextInput
            style={styles.searchInput}
            placeholder="Search by name, address or phone…"
            placeholderTextColor={colors.muted}
            value={searchTerm}
            onChangeText={setSearchTerm}
            clearButtonMode="while-editing"
            autoCapitalize="none"
            autoCorrect={false}
            returnKeyType="search"
          />
        </View>

        <DeliveryDataNotice />
        {/* Filter pills */}
        <View style={styles.tabBar}>
          {STATUS_TABS.map((tab) => {
            const isActive = statusTab === tab.key;
            return (
              <TouchableOpacity
                key={tab.key}
                style={[
                  styles.tabPill,
                  {
                    backgroundColor: isActive ? tab.color : 'transparent',
                    borderColor: isActive ? tab.color : colors.border,
                  },
                ]}
                onPress={() => setStatusTab(tab.key)}
                activeOpacity={0.85}
              >
                <Text style={[styles.tabPillText, { color: isActive ? colors.bgAlt : colors.muted }]}>
                  {tab.label} · {statusCountMap[tab.key] ?? 0}
                </Text>
              </TouchableOpacity>
            );
          })}
        </View>
      </View>

      <FlatList
        data={filteredDeliveries}
        renderItem={renderDeliveryItem}
        keyExtractor={(item) => item._id || item.id}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={loadDeliveries} tintColor={colors.lime} />}
        ListEmptyComponent={renderEmptyState}
        ListHeaderComponent={<>{openReviews.map(item => {
          const stop = deliveries.find(delivery => (delivery._id || delivery.id) === item.deliveryId);
          return (
            <View key={item.id} style={{ paddingVertical: 8 }}>
              <Text style={{ color: colors.text }}>Collection awaiting bag review · {stop?.customer?.name || item.deliveryId}</Text>
              <Text style={{ color: colors.muted }}>{item.reviewReceipt?.bagExceptions?.[0]?.reason || 'Your submitted bag evidence is saved.'}</Text>
              <TouchableOpacity accessibilityRole="button" onPress={() => checkReview(item)} style={{ paddingVertical: 8 }}>
                <Text style={{ color: colors.blue }}>Check collection status</Text>
              </TouchableOpacity>
            </View>
          );
        })}</>}
        contentContainerStyle={styles.listContent}
        showsVerticalScrollIndicator={false}
        removeClippedSubviews
        maxToRenderPerBatch={8}
        updateCellsBatchingPeriod={50}
        windowSize={5}
        initialNumToRender={8}
      />
    </View>
  );
};

const styles = StyleSheet.create({
  screen: {
    flex: 1,
    backgroundColor: colors.bg,
  },
  fixedHeader: {
    paddingHorizontal: 20,
    paddingTop: 20,
    paddingBottom: 8,
    backgroundColor: colors.bg,
  },
  screenTitle: {
    fontSize: 26,
    fontWeight: '900',
    color: colors.text,
    marginBottom: 16,
  },
  listContent: {
    paddingHorizontal: 20,
    paddingBottom: 32,
  },
  searchWrapper: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: colors.card,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: colors.border,
    paddingHorizontal: 14,
    paddingVertical: 10,
    marginBottom: 14,
  },
  searchInput: {
    flex: 1,
    fontSize: 15,
    color: colors.text,
  },
  tabBar: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    marginBottom: 4,
  },
  tabPill: {
    borderRadius: 999,
    paddingHorizontal: 15,
    paddingVertical: 9,
    borderWidth: 1.5,
  },
  tabPillText: {
    fontSize: 13,
    fontWeight: '700',
  },
  emptyState: {
    alignItems: 'center',
    paddingVertical: 80,
  },
  emptyTitle: {
    fontSize: 18,
    color: colors.muted,
    fontWeight: '600',
  },
  emptySubtitle: {
    marginTop: 8,
    fontSize: 14,
    color: colors.muted,
    textAlign: 'center',
  },
  loadingState: {
    alignItems: 'center',
    paddingVertical: 60,
  },
});

export default DeliveriesScreen;
