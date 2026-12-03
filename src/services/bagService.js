import api from './api';
import { toBagResourceId } from '../utils/bagId';

export const bagService = {
  async returnBag(bagId, notes, photoUrl = null, evidence = {}) {
    const normalizedBagId = toBagResourceId(bagId);
    const payload = { bagId: normalizedBagId, notes, ...evidence, ...(photoUrl && { photoUrl }) };
    const response = await api.patch(`/bags/${normalizedBagId}/return`, payload);
    return response.data;
  },

  async pendingHandovers() {
    const response = await api.get('/bag-operations/pending');
    return response.data.data;
  },

  async acceptHandover(bag) {
    const version = bag.custodyVersion || 0;
    const response = await api.post('/bag-operations/movements', {
      bagId: bag.bagId,
      action: bag.pendingHandover?.transfer ? 'accept_transfer' : 'accept',
      eventId: `accept:${bag._id}:${version}`,
      expectedVersion: version,
      note: 'Driver checked the physical bag and accepted handover.',
    });
    return response.data;
  },

  async collectBag(bagId, qrCode = null) {
    const normalizedBagId = toBagResourceId(bagId);
    const payload = { bagId: normalizedBagId };
    if (qrCode) payload.qrCode = qrCode;
    const response = await api.post(`/bags/${normalizedBagId}/collect`, payload);
    return response.data;
  },

  async getBagDetails(bagId) {
    const normalizedBagId = toBagResourceId(bagId);
    const response = await api.get(`/bags/${normalizedBagId}`);
    return response.data?.data || response.data;
  },

  async getBagInventory() {
    const response = await api.get('/bags/inventory');
    return response.data?.data || response.data;
  },

  async assignBag(bagId, customerId, customerName, deliveryId) {
    const normalizedBagId = toBagResourceId(bagId);
    const response = await api.patch('/bags/reassign', {
      bagId: normalizedBagId,
      customerId,
      customerName,
      deliveryId,
    });
    return response.data;
  },

  async markBagAvailable(bagId) {
    const normalizedBagId = toBagResourceId(bagId);
    // Legacy caller. A driver's return reports customer collection. Warehouse
    // receipt and availability are confirmed separately by warehouse staff.
    const response = await api.patch(`/bags/${normalizedBagId}/return`, { status: 'available' });
    return response.data;
  }
};
