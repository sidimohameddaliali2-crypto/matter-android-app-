import { CommonActions, StackActions, StackRouter } from '@react-navigation/routers';

// Real router transitions behind screen tests, with native view rendering mocked
// separately. This catches a return action that accidentally pushes a new stop.
export function createDeliveryStackNavigation(routes) {
  const router = StackRouter({ initialRouteName: 'DeliveriesList' });
  const options = {
    routeNames: ['DeliveriesList', 'DeliveryDetails', 'Camera', 'QRScanner'],
    routeParamList: {},
    routeGetIdList: {},
  };
  let state = router.getRehydratedState({ stale: true, routes, index: routes.length - 1 }, options);
  const apply = action => {
    const next = router.getStateForAction(state, action, options);
    if (!next) throw new Error(`The delivery stack did not handle ${action.type}`);
    state = next;
  };
  return {
    navigate: jest.fn((...args) => apply(CommonActions.navigate(...args))),
    popTo: jest.fn((...args) => apply(StackActions.popTo(...args))),
    setParams: jest.fn(params => apply(CommonActions.setParams(params))),
    goBack: jest.fn(() => apply(CommonActions.goBack())),
    getState: () => state,
    isFocused: () => true,
  };
}
