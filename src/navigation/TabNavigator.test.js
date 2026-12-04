import React from 'react';
import 'react-native-gesture-handler/jestSetup';
import { Dimensions, Platform, StyleSheet } from 'react-native';
import { act, fireEvent, render } from '@testing-library/react-native';
import { createNavigationContainerRef, NavigationContainer } from '@react-navigation/native';
import { SafeAreaFrameContext, SafeAreaInsetsContext } from 'react-native-safe-area-context';
import TabNavigator from './TabNavigator';

jest.mock('../components/MatterNavIcon', () => 'MatterNavIcon');
jest.mock('../screens/DashboardScreen', () => 'DashboardScreen');
jest.mock('../screens/DeliveriesScreen', () => 'DeliveriesScreen');
jest.mock('../screens/DeliveryDetailsScreen', () => 'DeliveryDetailsScreen');
jest.mock('../screens/CameraScreen', () => 'CameraScreen');
jest.mock('../screens/QRScannerScreen', () => 'QRScannerScreen');
jest.mock('../screens/ProfileScreen', () => 'ProfileScreen');
jest.mock('../screens/BagReturnScreen', () => 'BagReturnScreen');
jest.mock('../screens/RouteNavigatorScreen', () => 'RouteNavigatorScreen');

const initialWindow = Dimensions.get('window');
const initialScreen = Dimensions.get('screen');
const initialPlatform = Platform.OS;
const frame = { x: 0, y: 0, width: 400, height: 800 };
const zeroInsets = { top: 0, right: 0, bottom: 0, left: 0 };

function renderedTabs(insets, navigation, layout = frame) {
  return (
    <SafeAreaFrameContext.Provider value={layout}>
      <SafeAreaInsetsContext.Provider value={insets}>
        <NavigationContainer ref={navigation}>
          <TabNavigator />
        </NavigationContainer>
      </SafeAreaInsetsContext.Provider>
    </SafeAreaFrameContext.Provider>
  );
}

function barStyle(view, includeHiddenElements = false) {
  let node = view.getByText('Return Bag', { includeHiddenElements });
  while (node) {
    const style = StyleSheet.flatten(node.props.style);
    if (typeof style?.height === 'number' && typeof style?.paddingBottom === 'number') return style;
    node = node.parent;
  }
  throw new Error('The actual bottom tab bar did not render its layout.');
}

async function resizeNavigator(view, layout) {
  let node = view.getByText('Return Bag');
  let provider;
  while (node) {
    if (typeof node.props.onLayout === 'function') provider = node;
    node = node.parent;
  }
  expect(provider).toBeTruthy();
  await fireEvent(provider, 'layout', { nativeEvent: { layout } });
}

beforeEach(() => {
  Platform.OS = 'android';
  jest.spyOn(Platform, 'select').mockImplementation(spec => spec[Platform.OS] ?? spec.native ?? spec.default);
  Dimensions.set({ window: { ...frame, scale: 1, fontScale: 1 }, screen: { ...frame, scale: 1, fontScale: 1 } });
});

afterEach(() => {
  jest.restoreAllMocks();
  Platform.OS = initialPlatform;
  Dimensions.set({ window: initialWindow, screen: initialScreen });
});

test('the rendered tab bar keeps its full content above changing system navigation insets', async () => {
  const navigation = createNavigationContainerRef();
  const view = await render(renderedTabs(zeroInsets, navigation));
  const initial = barStyle(view);
  expect(view.getAllByRole('tab')).toHaveLength(5);
  for (const label of ['Dashboard', 'Delivery', 'Return Bag', 'Route', 'Profile']) {
    expect(view.getByText(label)).toBeTruthy();
  }
  for (const bottom of [24, 48, 0]) {
    await view.rerender(renderedTabs({ ...zeroInsets, bottom }, navigation));
    const actual = barStyle(view);
    expect(actual.paddingBottom - initial.paddingBottom).toBe(bottom);
    expect(actual.height - actual.paddingBottom).toBe(initial.height - initial.paddingBottom);
    expect(actual.paddingBottom).toBeGreaterThanOrEqual(bottom);
  }
});

test('rotation and tablet layouts retain side insets and the library adaptive label position', async () => {
  const navigation = createNavigationContainerRef();
  const view = await render(renderedTabs(zeroInsets, navigation));
  await resizeNavigator(view, frame);
  const portrait = StyleSheet.flatten(view.getByRole('tab', { name: 'Return Bag' }).props.style);
  expect(portrait.flexDirection).toBe('column');
  for (const layout of [{ ...frame, width: 800, height: 400 }, { ...frame, width: 1024, height: 1366 }]) {
    await view.rerender(renderedTabs({ ...zeroInsets, bottom: 24, left: 44, right: 16 }, navigation, layout));
    await resizeNavigator(view, layout);
    expect(barStyle(view).paddingHorizontal).toBe(44);
    expect(StyleSheet.flatten(view.getByRole('tab', { name: 'Return Bag' }).props.style).flexDirection).toBe('row');
    expect(view.getAllByRole('tab')).toHaveLength(5);
  }
});

test('larger system text gets more content height without shrinking or disabling labels', async () => {
  const navigation = createNavigationContainerRef();
  const view = await render(renderedTabs({ ...zeroInsets, bottom: 32 }, navigation));
  const original = barStyle(view);
  const originalFontSize = StyleSheet.flatten(view.getByText('Return Bag').props.style).fontSize;
  await act(async () => {
    Dimensions.set({ window: { ...frame, scale: 1, fontScale: 2 }, screen: { ...frame, scale: 1, fontScale: 2 } });
  });
  const enlarged = barStyle(view);
  expect(enlarged.paddingBottom).toBe(original.paddingBottom);
  expect(enlarged.height - enlarged.paddingBottom).toBeGreaterThan(original.height - original.paddingBottom);
  for (const label of ['Dashboard', 'Delivery', 'Return Bag', 'Route', 'Profile']) {
    const text = view.getByText(label);
    expect(text.props.allowFontScaling).not.toBe(false);
    expect(StyleSheet.flatten(text.props.style).fontSize).toBe(originalFontSize);
  }
});

test.each(['Camera', 'QRScanner'])('%s hides the bar and returning restores current measured insets', async screen => {
  const navigation = createNavigationContainerRef();
  const view = await render(renderedTabs({ ...zeroInsets, bottom: 24 }, navigation));
  await fireEvent.press(view.getByRole('tab', { name: 'Delivery' }));
  expect(navigation.getCurrentRoute().name).toBe('DeliveriesList');
  const visible = barStyle(view);
  await act(async () => navigation.navigate('Deliveries', { screen }));
  expect(navigation.getCurrentRoute().name).toBe(screen);
  expect(barStyle(view, true).display).toBe('none');
  expect(view.queryByText('Return Bag')).toBeNull();
  await view.rerender(renderedTabs({ ...zeroInsets, bottom: 48 }, navigation));
  await act(async () => navigation.goBack());
  expect(navigation.getCurrentRoute().name).toBe('DeliveriesList');
  const restored = barStyle(view);
  expect(restored.display).not.toBe('none');
  expect(restored.paddingBottom - visible.paddingBottom).toBe(24);
  expect(restored.height - restored.paddingBottom).toBe(visible.height - visible.paddingBottom);
  expect(view.getAllByRole('tab')).toHaveLength(5);
});
