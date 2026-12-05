import { deliveryInstructions } from './deliveryInstructions';

describe('deliveryInstructions', () => {
  it('uses the delivery notes the server sends when no special instruction exists', () => {
    expect(deliveryInstructions({ notes: '  Leave at the door. Do not ring. ' })).toBe('Leave at the door. Do not ring.');
  });

  it('prefers customer, then delivery special instructions', () => {
    expect(deliveryInstructions({ customer: { specialInstructions: 'Customer' }, specialInstructions: 'Delivery', notes: 'Notes' })).toBe('Customer');
    expect(deliveryInstructions({ customer: { specialInstructions: '  ' }, specialInstructions: 'Delivery', notes: 'Notes' })).toBe('Delivery');
  });

  it('returns an empty string for missing or non-text values', () => {
    expect(deliveryInstructions(null)).toBe('');
    expect(deliveryInstructions({ customer: 'x', notes: 42 })).toBe('');
  });
});
