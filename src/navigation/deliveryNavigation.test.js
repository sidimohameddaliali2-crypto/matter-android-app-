import React from 'react';
import {View,Text,Button} from 'react-native';
import {NavigationContainer,createNavigationContainerRef,createNavigatorFactory,useNavigationBuilder} from '@react-navigation/native';
import {StackRouter,TabRouter} from '@react-navigation/routers';
import {render,fireEvent,waitFor} from '@testing-library/react-native';
import {deliveryDetailsTarget,deliveryTabListeners} from './deliveryNavigation';

// Real React Navigation state, nested parameter handling and tab events, with
// plain views in place of native animations/gestures. Tabs remain lazy as in app.
function PlainNavigator({router,children,initialRouteName}) {
  const {state,navigation,descriptors,NavigationContent}=useNavigationBuilder(router,{children,initialRouteName});
  const visited=React.useRef(new Set());visited.current.add(state.routes[state.index].key);
  return <NavigationContent>
    {router===TabRouter && state.routes.map(route=><Button key={route.key} title={'Tab '+route.name} onPress={()=>{
      const event=navigation.emit({type:'tabPress',target:route.key,canPreventDefault:true});
      if(!event.defaultPrevented) navigation.navigate(route.name);
    }}/>)}
    {state.routes.map((route,index)=>router===TabRouter&&!visited.current.has(route.key)?null:
      <View key={route.key} style={{display:index===state.index?'flex':'none'}} accessibilityElementsHidden={index!==state.index}>
        {descriptors[route.key].render()}
      </View>)}
  </NavigationContent>;
}
const Test=createNavigatorFactory(PlainNavigator)();
function List({navigation}) {return <View><Text>Delivery list</Text><Button title="Open stop B" onPress={()=>navigation.navigate('DeliveryDetails',{deliveryId:'stop-b'})}/></View>;}
function Details({route}) {return <Text>{'Details '+route.params.deliveryId}</Text>;}
function Dashboard({navigation}) {return <Button title="Dashboard next stop" onPress={()=>navigation.navigate('Deliveries',deliveryDetailsTarget('stop-a',{_id:'stop-a'}))}/>;}
function DeliveryStack() {return <Test.Navigator router={StackRouter} initialRouteName="DeliveriesList">
  <Test.Screen name="DeliveriesList" component={List}/><Test.Screen name="DeliveryDetails" component={Details}/>
</Test.Navigator>;}
function setup(initialState) {
  const ref=createNavigationContainerRef();
  const ui=render(<NavigationContainer ref={ref} initialState={initialState}>
    <Test.Navigator router={TabRouter} initialRouteName="Dashboard">
      <Test.Screen name="Dashboard" component={Dashboard}/>
      <Test.Screen name="Deliveries" component={DeliveryStack} listeners={deliveryTabListeners}/>
    </Test.Navigator>
  </NavigationContainer>);
  return {...ui,ref};
}
const deliveryRoutes=ref=>ref.getRootState().routes.find(route=>route.name==='Deliveries').state.routes.map(route=>route.name);

test('a cold Dashboard entry keeps the delivery list underneath details',async()=>{
  const ui=setup();fireEvent.press(ui.getByText('Dashboard next stop'));
  await waitFor(()=>expect(ui.getByText('Details stop-a')).toBeTruthy());
  expect(deliveryRoutes(ui.ref)).toEqual(['DeliveriesList','DeliveryDetails']);
});
test('Delivery returns to the list after switching to Dashboard from details',async()=>{
  const ui=setup();fireEvent.press(ui.getByText('Dashboard next stop'));
  await waitFor(()=>expect(ui.getByText('Details stop-a')).toBeTruthy());
  fireEvent.press(ui.getByText('Tab Dashboard'));fireEvent.press(ui.getByText('Tab Deliveries'));
  await waitFor(()=>expect(ui.getByText('Delivery list')).toBeTruthy());
  expect(deliveryRoutes(ui.ref)).toEqual(['DeliveriesList']);
});
test('reselecting the already active Delivery tab also returns to its list',async()=>{
  const ui=setup();fireEvent.press(ui.getByText('Tab Deliveries'));
  await waitFor(()=>expect(ui.getByText('Open stop B')).toBeTruthy());
  fireEvent.press(ui.getByText('Open stop B'));
  await waitFor(()=>expect(ui.getByText('Details stop-b')).toBeTruthy());
  fireEvent.press(ui.getByText('Tab Deliveries'));
  await waitFor(()=>expect(ui.getByText('Delivery list')).toBeTruthy());
  expect(deliveryRoutes(ui.ref)).toEqual(['DeliveriesList']);
});
test('a cold notification entry without a delivery snapshot still has a list to return to',async()=>{
  const ui=setup({index:1,routes:[{name:'Dashboard'},{name:'Deliveries',params:deliveryDetailsTarget('notification-stop')}]});
  await waitFor(()=>expect(ui.getByText('Details notification-stop')).toBeTruthy());
  expect(deliveryRoutes(ui.ref)).toEqual(['DeliveriesList','DeliveryDetails']);
  fireEvent.press(ui.getByText('Tab Deliveries'));
  await waitFor(()=>expect(ui.getByText('Delivery list')).toBeTruthy());
});
