const text = (value) => (typeof value === 'string' ? value.trim() : '');

export function deliveryInstructions(delivery) {
  if (!delivery || typeof delivery !== 'object') return '';
  const customer = delivery.customer && typeof delivery.customer === 'object' ? delivery.customer : {};
  return text(customer.specialInstructions) || text(delivery.specialInstructions) || text(delivery.notes);
}
