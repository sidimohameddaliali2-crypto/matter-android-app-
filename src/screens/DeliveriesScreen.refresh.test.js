import React from 'react';
import {Alert} from 'react-native';
import {Provider} from 'react-redux';
import {configureStore} from '@reduxjs/toolkit';
import {render,waitFor,act} from '@testing-library/react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import DeliveriesScreen from './DeliveriesScreen';
import reducer,{fetchDriverDeliveries} from '../store/deliveriesSlice';
import {driverService} from '../services/driverService';
import {offlineSyncService} from '../services/offlineSyncService';

let mockFocused=true;
const mockUser={id:'driver'};
const mockProfile={id:'driver'};
jest.mock('@expo/vector-icons',()=>({Ionicons:'Ionicons'}));
jest.mock('react-native-safe-area-context',()=>({useSafeAreaInsets:()=>({top:0,bottom:0,left:0,right:0})}));
jest.mock('@react-navigation/native',()=>({useFocusEffect:callback=>require('react').useEffect(()=>mockFocused?callback():undefined,[callback,mockFocused])}));
jest.mock('../contexts/AuthContext',()=>({useAuth:()=>({user:mockUser,driverProfile:mockProfile})}));
jest.mock('../services/notificationService',()=>({notificationService:{requestPermissions:jest.fn(),notifyNewDeliveries:jest.fn()}}));
jest.mock('../services/driverService',()=>({driverService:{getTodayDeliveries:jest.fn()}}));
jest.mock('../utils/logger',()=>({__esModule:true,default:{log:jest.fn(),warn:jest.fn(),error:jest.fn()}}));
const stops=()=>[
  {_id:'completed-a',customerName:'Completed stop',status:'delivered',scheduledTime:new Date().toISOString()},
  {_id:'pending-b',customerName:'Next stop',status:'assigned',scheduledTime:new Date().toISOString()},
];
function setup(refresh=true){
  const store=configureStore({reducer:{deliveries:reducer}});
  const route={params:{refresh}};
  const navigation={navigate:jest.fn(),setParams:jest.fn(params=>Object.assign(route.params,params))};
  const tree=()=> <Provider store={store}><DeliveriesScreen navigation={navigation} route={route}/></Provider>;
  return {...render(tree()),store,tree};
}
beforeEach(async()=>{
  jest.clearAllMocks();mockFocused=true;
  await offlineSyncService.configureAccount('driver');await AsyncStorage.clear();
  jest.spyOn(Alert,'alert').mockImplementation(()=>{});
  driverService.getTodayDeliveries.mockResolvedValue(stops());
});
afterEach(()=>jest.restoreAllMocks());

test('returning from completion with a refresh hint loads correct counts without a false error',async()=>{
  const ui=setup();
  await waitFor(()=>expect(ui.getByText('Pending · 1')).toBeTruthy());
  await waitFor(()=>expect(ui.store.getState().deliveries.loading).toBe(false));
  expect(ui.getByText('Delivered · 1')).toBeTruthy();
  expect(Alert.alert).not.toHaveBeenCalled();
  expect(driverService.getTodayDeliveries).toHaveBeenCalledTimes(1);
});

test('a newer successful refresh supersedes an older screen request without a popup or stale counts',async()=>{
  let failOld;
  driverService.getTodayDeliveries.mockImplementationOnce(()=>new Promise((_,reject)=>{failOld=reject;}));
  const ui=setup(false);
  await waitFor(()=>expect(failOld).toBeDefined());
  driverService.getTodayDeliveries.mockResolvedValue(stops());
  await act(async()=>{await ui.store.dispatch(fetchDriverDeliveries('driver')).unwrap();});
  await act(async()=>{failOld(new Error('Old request lost its connection'));});
  expect(ui.getByText('Pending · 1')).toBeTruthy();
  expect(ui.getByText('Delivered · 1')).toBeTruthy();
  expect(Alert.alert).not.toHaveBeenCalled();
});

test('a real current refresh failure is still reported',async()=>{
  driverService.getTodayDeliveries.mockRejectedValue(new Error('Offline with no saved stops'));
  setup(false);
  await waitFor(()=>expect(Alert.alert).toHaveBeenCalledWith('Error',expect.any(String)));
});

test('a list request failing after leaving for a photo cannot show an alert over the camera',async()=>{
  let reject;
  driverService.getTodayDeliveries.mockReturnValue(new Promise((_,fail)=>{reject=fail;}));
  const ui=setup(false);
  await waitFor(()=>expect(driverService.getTodayDeliveries).toHaveBeenCalledTimes(1));
  mockFocused=false;ui.rerender(ui.tree());
  await act(async()=>{reject(new Error('Late background failure'));});
  expect(Alert.alert).not.toHaveBeenCalled();
});
