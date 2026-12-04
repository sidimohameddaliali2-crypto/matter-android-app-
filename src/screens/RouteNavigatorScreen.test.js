// Integration-level simulation of a full driver session in Route Navigator.
// Renders the real screen component (real reducer, real geometry math),
// with only the genuinely native pieces mocked (the map view, GPS hardware,
// navigation focus plumbing) and a synthetic directions response
// as fixture data — so this exercises actual component state transitions
// and rendered UI text, not just extracted pure functions like the other
// test file in this folder. Still short of a real device: no real map
// rendering, no real GPS chip, no real touch/gesture feel.
import React from 'react';
import { Provider } from 'react-redux';
import { configureStore } from '@reduxjs/toolkit';
import { render, screen, fireEvent, waitFor, act, userEvent } from '@testing-library/react-native';
import RouteNavigatorScreen from './RouteNavigatorScreen';
import deliveriesReducer, { clearCompletedDeliveries, markDeliveryCompleted } from '../store/deliveriesSlice';
import * as routeTracking from '../location/runTracking';
import routeFixture from './__fixtures__/routeDirections.json';
import { useIsFocused } from '@react-navigation/native';
import { useAuth } from '../contexts/AuthContext';
import AsyncStorage from '@react-native-async-storage/async-storage';
import NetInfo from '@react-native-community/netinfo';

jest.mock('@react-native-community/netinfo', () => ({
  addEventListener: jest.fn(() => () => {}),
}));

jest.mock('react-native-maps', () => {
  const React = require('react');
  const { View } = require('react-native');
  const redraw = jest.fn();
  const mapUnmount = jest.fn();
  const markerUnmount = jest.fn();
  // The real MapView's ref exposes imperative methods (animateCamera,
  // fitToCoordinates) that RouteNavigatorScreen calls directly — stub them
  // so those calls are no-ops here instead of throwing.
  const MapView = React.forwardRef((props, ref) => {
    React.useEffect(() => () => mapUnmount(), []);
    React.useImperativeHandle(ref, () => ({
      animateCamera: jest.fn(),
      fitToCoordinates: jest.fn()
    }));
    return <View {...props} testID="route-map" />;
  });
  const Marker = React.forwardRef((props, ref) => {
    React.useEffect(() => () => markerUnmount(), []);
    React.useImperativeHandle(ref, () => ({ redraw }));
    return <View {...props} testID="route-marker" />;
  });
  return {
    __esModule: true,
    default: MapView,
    Marker,
    __redraw: redraw,
    __mapUnmount: mapUnmount,
    __markerUnmount: markerUnmount,
    Polyline: (props) => <View {...props} />,
    Circle: (props) => <View {...props} />,
    PROVIDER_GOOGLE: 'google'
  };
});

jest.mock('@react-navigation/native', () => {
  const React = require('react');
  return {
    ...jest.requireActual('@react-navigation/native'),
    // No real NavigationContainer/focus plumbing in this render tree — treat
    // the screen as always focused, matching an actual mounted Route tab.
    useIsFocused: jest.fn(() => true),
    useFocusEffect: (callback) => {
      const focused = require('@react-navigation/native').useIsFocused();
      React.useEffect(() => focused ? callback() : undefined, [callback, focused]);
    }
  };
});

jest.mock('react-native-safe-area-context', () => ({
  ...jest.requireActual('react-native-safe-area-context'),
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 })
}));

jest.mock('../contexts/AuthContext', () => ({
  useAuth: jest.fn(() => ({ user: { id: 'driver-1' }, driverProfile: { id: 'driver-1' } }))
}));

// Captures the watchPositionAsync callback so the test can manually fire
// simulated GPS fixes, exactly like a real location update arriving.
let watchCallback = null;
const DESTINATION = { lat: 20.03, lng: -139.984 };

jest.mock('expo-location', () => ({
  Accuracy: { Balanced: 3 },
  requestForegroundPermissionsAsync: jest.fn().mockResolvedValue({ status: 'granted' }),
  getCurrentPositionAsync: jest.fn().mockResolvedValue({
    coords: { latitude: 20, longitude: -140, heading: -1 }
  }),
  watchPositionAsync: jest.fn((_options, callback) => {
    watchCallback = callback;
    return Promise.resolve({ remove: jest.fn() });
  })
}));

jest.mock('../services/driverService', () => ({
  driverService: {
    getRouteDirections: jest.fn().mockResolvedValue(require('./__fixtures__/routeDirections.json'))
  }
}));

const TEST_DELIVERY = {
  _id: 'test-delivery-1',
  status: 'assigned',
  // Normally computed by attachDisplayStatus() inside the real
  // fetchDriverDeliveries thunk (deliveriesSlice.js) — set directly here
  // since this test preloads Redux state rather than dispatching that
  // thunk through the real network layer.
  displayStatus: 'pending',
  customerName: 'Test Customer',
  address: '10 Example Street',
  gpsLocation: { lat: DESTINATION.lat, lng: DESTINATION.lng },
  scheduledTime: '2025-11-05T05:00:00.000Z',
  routeOrder: 0,
  bagsAssigned: 2
};

function buildStore(deliveries) {
  return configureStore({
    reducer: { deliveries: deliveriesReducer },
    preloadedState: {
      deliveries: {
        deliveries,
        allDeliveries: [],
        history: [],
        meta: null,
        loading: false,
        error: null,
        showTodayOnly: true,
        completedDeliveries: [],
        syncQueue: [],
        syncStatus: 'idle',
        syncError: null
      }
    }
  });
}

async function renderScreen(deliveries) {
  const navigation = { navigate: jest.fn() };
  const store = buildStore(deliveries);
  const result = await render(
    <Provider store={store}>
      <RouteNavigatorScreen navigation={navigation} />
    </Provider>
  );
  const rerender = async () => await result.rerender(
    <Provider store={store}>
      <RouteNavigatorScreen navigation={navigation} />
    </Provider>
  );
  return { navigation, store, rerender, unmount: result.unmount };
}

// Feeds one simulated GPS fix to the component via the captured
// watchPositionAsync callback, the same way a real location update arrives.
async function simulateGpsFix(position) {
  await act(async () => {
    watchCallback({ coords: { latitude: position.latitude, longitude: position.longitude, heading: -1 } });
  });
}

beforeEach(async () => {
  useIsFocused.mockReturnValue(true);
  useAuth.mockReturnValue({ user: { id: 'driver-1' }, driverProfile: { id: 'driver-1' } });
  watchCallback = null;
  jest.clearAllMocks();
  require('../services/driverService').driverService.getRouteDirections.mockReset().mockResolvedValue(routeFixture);
  await AsyncStorage.clear();
  jest.spyOn(routeTracking, 'getActiveRun').mockResolvedValue(null);
});

afterEach(() => jest.restoreAllMocks());

it('bounds automatic route requests during ten minutes of lost internet and keeps arrival available', async () => {
  const directions = require('../services/driverService').driverService.getRouteDirections;
  jest.spyOn(routeTracking, 'startRun').mockResolvedValue();
  jest.spyOn(require('../utils/logger').default, 'warn').mockImplementation(() => {});
  let now = 1_800_000_000_000;
  jest.spyOn(Date, 'now').mockImplementation(() => now);
  await renderScreen([TEST_DELIVERY]);
  await fireEvent.press(await screen.findByText('Start route'));
  await screen.findByText(routeFixture.legs[0].steps[0].text);
  directions.mockRejectedValue(new Error('Network unavailable'));

  for (let fix = 0; fix < 120; fix += 1) {
    now += 5000;
    await simulateGpsFix({ latitude: 20.1 + fix * 0.0001, longitude: -140.1 });
  }
  // One successful request, then an immediate failure followed by bounded
  // 30s/60s/120s/240s retries (capped at 300s thereafter). No real network.
  expect(directions.mock.calls.length).toBeLessThanOrEqual(6);
  expect(screen.getByText("I've arrived")).toBeTruthy();
});

it('removes the previous stop directions when the next stop cannot be downloaded', async () => {
  const directions = require('../services/driverService').driverService.getRouteDirections;
  directions.mockResolvedValue(routeFixture);
  jest.spyOn(routeTracking, 'startRun').mockResolvedValue();
  const { store } = await renderScreen([
    TEST_DELIVERY,
    { ...TEST_DELIVERY, _id: 'next-stop', customerName: 'Next customer', routeOrder: 1,
      gpsLocation: { lat: 20.06, lng: -139.95 } },
  ]);
  await fireEvent.press(await screen.findByText('Start route'));
  await screen.findByText(routeFixture.legs[0].steps[0].text);
  directions.mockRejectedValue(new Error('Network unavailable'));
  await act(async () => store.dispatch(markDeliveryCompleted(TEST_DELIVERY._id)));
  expect(screen.queryByText(routeFixture.legs[0].steps[0].text)).toBeNull();
  expect(screen.getByText('Next customer')).toBeTruthy();
  expect(screen.getByText("I've arrived")).toBeTruthy();
});

it('does not overlap a slow reroute with later GPS updates or user retries', async () => {
  const directions = require('../services/driverService').driverService.getRouteDirections;
  jest.spyOn(routeTracking, 'startRun').mockResolvedValue();
  let now = 1_800_000_000_000;
  jest.spyOn(Date, 'now').mockImplementation(() => now);
  let finishRequest;
  await renderScreen([TEST_DELIVERY]);
  await fireEvent.press(await screen.findByText('Start route'));
  await screen.findByText(routeFixture.legs[0].steps[0].text);
  directions.mockImplementation(() => new Promise(resolve => { finishRequest = resolve; }));
  for (let fix = 0; fix < 20; fix += 1) {
    now += 5000;
    await simulateGpsFix({ latitude: 20.1 + fix * 0.0001, longitude: -140.1 });
  }
  expect(directions).toHaveBeenCalledTimes(2);
  expect(screen.getByText('Loading route…')).toBeTruthy();
  await act(async () => finishRequest(routeFixture));
});

it('resumes the same recorded run with matching saved directions after an offline restart', async () => {
  const directions = require('../services/driverService').driverService.getRouteDirections;
  const start = jest.spyOn(routeTracking, 'startRun').mockResolvedValue();
  jest.spyOn(require('../offline/uuid'), 'createClientId').mockReturnValue('resume-run');
  const first = await renderScreen([TEST_DELIVERY]);
  await fireEvent.press(await screen.findByText('Start route'));
  await screen.findByText(routeFixture.legs[0].steps[0].text);
  await waitFor(async () => expect(await AsyncStorage.getItem('matter.route-directions.v1')).toContain('resume-run'));
  await first.unmount();
  routeTracking.getActiveRun.mockResolvedValue({
    runId: 'resume-run', ownerKey: JSON.stringify(['driver-1', 'driver-1']), startedAt: Date.now(),
  });
  directions.mockRejectedValue(new Error('Network unavailable'));
  await renderScreen([TEST_DELIVERY]);
  await fireEvent.press(await screen.findByText('Resume route'));
  expect(await screen.findByText('Using saved directions. Refresh unavailable.')).toBeTruthy();
  expect(screen.getByText(routeFixture.legs[0].steps[0].text)).toBeTruthy();
  expect(screen.getByText('Saved estimate')).toBeTruthy();
  expect(start).toHaveBeenCalledTimes(1);
});

it('discards late directions after switching accounts', async () => {
  const directions = require('../services/driverService').driverService.getRouteDirections;
  jest.spyOn(routeTracking, 'startRun').mockResolvedValue();
  let finishRequest;
  directions.mockImplementation(() => new Promise(resolve => { finishRequest = resolve; }));
  const { rerender } = await renderScreen([TEST_DELIVERY]);
  await userEvent.setup().press(await screen.findByText('Start route'));
  await waitFor(() => expect(directions).toHaveBeenCalledTimes(1));
  useAuth.mockReturnValue({ user: { id: 'another-account' }, driverProfile: { id: 'driver-2' } });
  await act(async () => await rerender());
  await act(async () => finishRequest(routeFixture));
  expect(screen.queryByText(routeFixture.legs[0].steps[0].text)).toBeNull();
  expect(await AsyncStorage.getItem('matter.route-directions.v1')).toBeNull();
  expect(screen.getByText('Not started')).toBeTruthy();
});

it('avoids requests when Android reports no connection and retries on reconnection', async () => {
  const directions = require('../services/driverService').driverService.getRouteDirections;
  jest.spyOn(routeTracking, 'startRun').mockResolvedValue();
  await renderScreen([TEST_DELIVERY]);
  await screen.findByText('Start route');
  const notifyNetwork = NetInfo.addEventListener.mock.calls.at(-1)[0];
  await act(async () => notifyNetwork({ isConnected: false, isInternetReachable: false }));
  await fireEvent.press(screen.getByText('Start route'));
  await screen.findByText('Directions could not refresh.');
  expect(directions).not.toHaveBeenCalled();
  await act(async () => notifyNetwork({ isConnected: true, isInternetReachable: true }));
  expect(await screen.findByText(routeFixture.legs[0].steps[0].text)).toBeTruthy();
  expect(directions).toHaveBeenCalledTimes(1);
});

it('shows saved route-history problems without checking storage on every GPS update', async () => {
  const status = jest.spyOn(require('../offline/syncEngine'), 'getGpsSyncStatus').mockResolvedValue({
    pendingPoints: 5000, blocked: true, message: 'Route history is still saved on this phone. Server support is required.',
  });
  jest.spyOn(routeTracking, 'startRun').mockResolvedValue();
  await renderScreen([TEST_DELIVERY]);
  await fireEvent.press(await screen.findByText('Start route'));
  await screen.findByText(routeFixture.legs[0].steps[0].text);
  expect(await screen.findByText('Route history is still saved on this phone. Server support is required.')).toBeTruthy();
  const checks = status.mock.calls.length;
  for (const point of routeFixture.polyline) await simulateGpsFix(point);
  expect(status).toHaveBeenCalledTimes(checks);
});

it('lets the driver stop a restored recording even when no stops are loaded', async () => {
  routeTracking.getActiveRun.mockResolvedValue({
    runId: 'restored-run', ownerKey: JSON.stringify(['driver-1', 'driver-1']), startedAt: 1,
  });
  const end = jest.spyOn(routeTracking, 'endRun')
    .mockRejectedValueOnce(new Error('Native stop interrupted'))
    .mockResolvedValueOnce();
  await renderScreen([]);
  expect(await screen.findByText('Route recording is still running.')).toBeTruthy();
  await fireEvent.press(screen.getByText('End route recording'));
  expect(await screen.findByText('Could not stop route recording. Try again.')).toBeTruthy();
  await fireEvent.press(screen.getByText('End route recording'));
  await waitFor(() => expect(screen.queryByText('End route recording')).toBeNull());
  expect(end).toHaveBeenCalledTimes(2);
});

it('continues navigation after recording fails and retries the same run from the arrival screen', async () => {
  let finishRetry;
  const start = jest.spyOn(routeTracking, 'startRun')
    .mockRejectedValueOnce(new Error('Allow background location.'))
    .mockImplementationOnce(() => new Promise(resolve => { finishRetry = resolve; }));
  const directions = require('../services/driverService').driverService.getRouteDirections;
  await renderScreen([TEST_DELIVERY]);
  await fireEvent.press(await screen.findByText('Start route'));
  expect(await screen.findByText('Route recording is off. Allow background location.')).toBeTruthy();
  expect(await screen.findByText(routeFixture.legs[0].steps[0].text)).toBeTruthy();
  await fireEvent.press(screen.getByText("I've arrived"));
  const retry = screen.getByText('Retry route recording');
  // Both user inputs finish while the first retry's recording request is held.
  const user = userEvent.setup();
  await user.press(retry);
  await user.press(retry);
  expect(start).toHaveBeenCalledTimes(2);
  expect(start.mock.calls[1]).toEqual(start.mock.calls[0]);
  expect(start.mock.calls[0]).toEqual([expect.any(String), JSON.stringify(['driver-1', 'driver-1'])]);
  expect(screen.getByText('Starting route recording…')).toBeTruthy();
  await act(async () => finishRetry());
  expect(screen.queryByText('Starting route recording…')).toBeNull();
  expect(screen.queryByText('Retry route recording')).toBeNull();
  expect(screen.getByText('Scan bags & complete')).toBeTruthy();
  expect(directions).toHaveBeenCalledTimes(1);
});

it('ignores a delayed tracking failure from a route that already ended', async () => {
  let failFirstStart;
  jest.spyOn(require('../offline/uuid'), 'createClientId')
    .mockReturnValueOnce('first-run').mockReturnValueOnce('second-run');
  const start = jest.spyOn(routeTracking, 'startRun')
    .mockImplementationOnce(() => new Promise((_, reject) => { failFirstStart = reject; }))
    .mockResolvedValueOnce();
  const end = jest.spyOn(routeTracking, 'endRun').mockResolvedValue();
  const { store } = await renderScreen([TEST_DELIVERY]);
  await fireEvent.press(await screen.findByText('Start route'));
  expect(await screen.findByText('Starting route recording…')).toBeTruthy();
  await act(async () => store.dispatch(markDeliveryCompleted(TEST_DELIVERY._id)));
  expect(end).toHaveBeenCalled();
  await fireEvent.press(screen.getByText('Back to dashboard'));
  await act(async () => store.dispatch(clearCompletedDeliveries()));
  await fireEvent.press(await screen.findByText('Start route'));
  expect(start.mock.calls.map(([runId]) => runId)).toEqual(['first-run', 'second-run']);
  await act(async () => failFirstStart(new Error('Old run stopped.')));
  expect(screen.queryByText(/Old run stopped/)).toBeNull();
  expect(screen.queryByText('Retry route recording')).toBeNull();
  expect(screen.getByText('Navigating')).toBeTruthy();
});

it('redraws changed pins without continuously tracking them or redrawing on GPS updates', async () => {
  const redraw = require('react-native-maps').__redraw;
  await renderScreen([TEST_DELIVERY]);
  await waitFor(() => expect(redraw).toHaveBeenCalled());
  expect(screen.getByTestId('route-marker').props.tracksViewChanges).toBe(false);

  const initialCount = redraw.mock.calls.length;
  await fireEvent.press(screen.getByText('Start route'));
  await waitFor(() => expect(redraw.mock.calls.length).toBeGreaterThan(initialCount));
  await waitFor(() => expect(screen.getByText(routeFixture.legs[0].steps[0].text)).toBeTruthy());
  const drivingCount = redraw.mock.calls.length;
  await simulateGpsFix(routeFixture.polyline[0]);
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 60)); });
  expect(redraw).toHaveBeenCalledTimes(drivingCount);
});

it('reuses the map, removes overlays and location on blur, and restores route progress on focus', async () => {
  const { rerender } = await renderScreen([TEST_DELIVERY]);
  await waitFor(() => expect(screen.getByText('Start route')).toBeTruthy());
  await fireEvent.press(screen.getByText('Start route'));
  await waitFor(() => expect(screen.getByText('Navigating')).toBeTruthy());
  expect(screen.getByTestId('route-map')).toBeTruthy();

  useIsFocused.mockReturnValue(false);
  await act(async () => await rerender());
  expect(screen.getByTestId('route-map').props.showsUserLocation).toBe(false);
  expect(screen.queryByTestId('route-marker')).toBeNull();

  useIsFocused.mockReturnValue(true);
  await act(async () => await rerender());
  expect(screen.getByTestId('route-map')).toBeTruthy();
  expect(screen.getByTestId('route-map').props.showsUserLocation).toBe(true);
  expect(screen.getByText('Navigating')).toBeTruthy();
});

it('keeps redraws bounded through 100 GPS updates and releases 30 pins on each of 25 tab switches', async () => {
  const maps = require('react-native-maps');
  const deliveries = Array.from({ length: 30 }, (_, i) => ({
    ...TEST_DELIVERY, _id: `stress-${i}`, routeOrder: i,
  }));
  const { rerender } = await renderScreen(deliveries);
  await waitFor(() => expect(screen.getByText('Start route')).toBeTruthy());
  await fireEvent.press(screen.getByText('Start route'));
  await waitFor(() => expect(screen.getByText(routeFixture.legs[0].steps[0].text)).toBeTruthy());
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 60)); });
  const initialRedraws = maps.__redraw.mock.calls.length;
  for (let update = 0; update < 100; update += 1) {
    await simulateGpsFix(routeFixture.polyline[update % Math.min(10, routeFixture.polyline.length)]);
  }
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 60)); });
  expect(maps.__redraw).toHaveBeenCalledTimes(initialRedraws);

  for (let cycle = 0; cycle < 25; cycle += 1) {
    useIsFocused.mockReturnValue(false);
    await act(async () => await rerender());
    expect(screen.getByTestId('route-map').props.showsUserLocation).toBe(false);
    expect(screen.queryAllByTestId('route-marker')).toHaveLength(0);
    expect(maps.__mapUnmount).not.toHaveBeenCalled();
    expect(maps.__markerUnmount).toHaveBeenCalledTimes((cycle + 1) * 30);
    useIsFocused.mockReturnValue(true);
    await act(async () => await rerender());
    expect(screen.getAllByTestId('route-marker')).toHaveLength(30);
    for (const marker of screen.getAllByTestId('route-marker')) {
      expect(marker.props.tracksViewChanges).toBe(false);
    }
    expect(screen.getByText('Navigating')).toBeTruthy();
  }
});

describe('Route Navigator — full simulated driver session', () => {
  it('walks a simulated route from idle through arrival', async () => {
    const { navigation } = await renderScreen([TEST_DELIVERY]);

    // Idle screen: the test stop shows up (filtered/sorted from real Redux
    // state), and the Start button enables once the one-time GPS fix lands.
    // (Both the header subtitle and the sheet title say "1 stop", so this
    // checks at least one match exists rather than requiring uniqueness.)
    await waitFor(() => expect(screen.getAllByText(/1 stop/).length).toBeGreaterThan(0));
    const startButton = await waitFor(() => screen.getByText('Start route'));

    await fireEvent.press(startButton);

    // Driving phase: directions were fetched (the mocked service
    // returned the fixture) and the first instruction from
    // that fixture is now on screen.
    await waitFor(() => expect(screen.getByText('Navigating')).toBeTruthy());
    await waitFor(() => expect(screen.getByText(routeFixture.legs[0].steps[0].text)).toBeTruthy());

    // Simulate driving: feed GPS fixes along the returned polyline.
    // The arrival-proximity gate was deliberately removed — "I've arrived"
    // is always available, regardless of the driver's actual distance from
    // the stop — so this only checks that the progress/instruction banner
    // keeps updating as the driver moves, not any gating behavior.
    const polyline = routeFixture.polyline;
    await simulateGpsFix(polyline[Math.floor(polyline.length * 0.1)]);
    await simulateGpsFix(polyline[Math.floor(polyline.length * 0.5)]);

    const arriveButton = await waitFor(() => screen.getByText("I've arrived"));
    await fireEvent.press(arriveButton);
    await waitFor(() => expect(screen.getByText(/ARRIVED/)).toBeTruthy());

    const completeButton = await waitFor(() => screen.getByText('Scan bags & complete'));
    await fireEvent.press(completeButton);

    expect(navigation.navigate).toHaveBeenCalledWith('Deliveries', {
      screen: 'DeliveryDetails',
      params: { deliveryId: TEST_DELIVERY._id, delivery: expect.objectContaining({ _id: TEST_DELIVERY._id }) }
    });
  });

  it('shows the empty state when no stops have GPS coordinates', async () => {
    await renderScreen([{ ...TEST_DELIVERY, gpsLocation: {} }]);
    await waitFor(() => expect(screen.getByText('No routable stops')).toBeTruthy());
  });

  it('lets the driver complete a delivery while genuinely far from the test pin (arrival-proximity gate removed)', async () => {
    const { navigation } = await renderScreen([TEST_DELIVERY]);

    const startButton = await waitFor(() => screen.getByText('Start route'));
    await fireEvent.press(startButton);
    await waitFor(() => expect(screen.getByText('Navigating')).toBeTruthy());

    // Keep the simulated driver at the start of the route.
    await simulateGpsFix(routeFixture.polyline[0]);
    const farDistance = Math.round(
      (() => {
        const a = routeFixture.polyline[0];
        const toRad = (d) => (d * Math.PI) / 180;
        const dLat = toRad(DESTINATION.lat - a.latitude);
        const dLng = toRad(DESTINATION.lng - a.longitude);
        const x = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.latitude)) * Math.cos(toRad(DESTINATION.lat)) * Math.sin(dLng / 2) ** 2;
        return 2 * 6371000 * Math.asin(Math.sqrt(x));
      })()
    );
    expect(farDistance).toBeGreaterThan(1000); // sanity-check the simulated position really is far away

    // No "Get closer"/distance-gated text should exist anywhere anymore.
    expect(screen.queryByText(/Get closer/)).toBeNull();

    const arriveButton = screen.getByText("I've arrived");
    await fireEvent.press(arriveButton);
    await waitFor(() => expect(screen.getByText(/ARRIVED/)).toBeTruthy());

    expect(screen.queryByText(/moved.*away/)).toBeNull();

    const completeButton = screen.getByText('Scan bags & complete');
    await fireEvent.press(completeButton);

    expect(navigation.navigate).toHaveBeenCalledWith('Deliveries', {
      screen: 'DeliveryDetails',
      params: { deliveryId: TEST_DELIVERY._id, delivery: expect.objectContaining({ _id: TEST_DELIVERY._id }) }
    });
  });
});
