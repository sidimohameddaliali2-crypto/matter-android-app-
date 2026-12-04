// Keep the list underneath every external entry into the delivery stack.
// Otherwise a first Dashboard/push entry can make Details the stack root.
export const deliveryDetailsTarget = (deliveryId, delivery) => ({
  screen: 'DeliveryDetails',
  initial: false,
  params: { deliveryId, ...(delivery && { delivery }) },
});

// A tab press means "show my delivery list", including when coming from
// another tab or reselecting Delivery while a detail screen is open.
export const deliveryTabListeners = ({ navigation }) => ({
  tabPress: event => {
    event.preventDefault();
    navigation.navigate('Deliveries', { screen: 'DeliveriesList' });
  },
});
