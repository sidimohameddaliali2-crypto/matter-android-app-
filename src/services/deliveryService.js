import AsyncStorage from '@react-native-async-storage/async-storage';
import { File, Paths, UploadType } from 'expo-file-system';
import { createClientId } from '../offline/uuid';
import api from './api';
import logger from '../utils/logger';

const maxInlinePhotoLength = Math.ceil(10 * 1024 * 1024 / 3) * 4;

function prepareUploadPhoto(input) {
  const uri = typeof input === 'string' ? input : input?.uri;
  if (typeof uri === 'string' && /^(file|content):\/\//.test(uri)) {
    const file = new File(uri);
    const mimeType = (input?.type?.startsWith('image/') && input.type) || (file.type?.startsWith('image/') && file.type)
      || (/\.png$/i.test(uri) ? 'image/png' : 'image/jpeg');
    return { file, mimeType };
  }
  // Older queues may hold an inline camera image. Keep the original queue
  // entry intact and stream a temporary decoded file through the same uploader.
  if (typeof uri === 'string' && uri.startsWith('data:image/')) {
    const comma = uri.indexOf(',');
    const mime = /^data:(image\/[a-z0-9.+-]+);base64$/i.exec(uri.slice(0, comma));
    const length = uri.length - comma - 1;
    if (mime && length > 0 && length <= maxInlinePhotoLength) {
      const base64 = uri.slice(comma + 1);
      if (/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) {
        const file = new File(Paths.cache, 'upload-' + createClientId() + '.' + mime[1].slice(6));
        return { file, mimeType: mime[1], base64 };
      }
    }
  }
  throw Object.assign(new Error('Invalid delivery photo format'), { retryable: false });
}

export const deliveryService = {
  // DELIVERY RETRIEVAL
  async getDeliveries(params = {}) {
    const response = await api.get('/deliveries', { params });
    // Handle both success wrapped and direct data responses
    return response.data?.data || response.data;
  },

  async getDelivery(id) {
    const response = await api.get(`/deliveries/${id}`);
    // Handle both success wrapped and direct data responses
    const payload = response.data?.data || response.data;
    // The server nests the delivery (plus any bags) as { delivery, bags } —
    // unwrap so callers get a flat delivery object, not that wrapper.
    return payload?.delivery || payload;
  },

  // Driver acknowledges the "changed since assignment" banner, clearing it.
  async acknowledgeChange(id) {
    const response = await api.patch(`/deliveries/${id}/acknowledge-change`);
    return response.data?.data?.delivery || response.data;
  },

  // DELIVERY STATUS UPDATES
  async completeDelivery(id, data) {
    const response = await api.post(`/deliveries/${id}/complete`, data);
    return response.data;
  },

  async updateDeliveryStatus(id, status, proof = null, bagId = null) {
    if (status === 'delivered') {
      return this.completeDelivery(id, {
        status,
        ...(proof && { proof }),
        ...(bagId && { bagId })
      });
    }

    const payload = {
      status,
      ...(proof && { proof }),
      ...(bagId && { bagId })
    };
    
    logger.log('📤 Updating delivery status:', {
      deliveryId: id,
      payload
    });
    
    const response = await api.patch(`/deliveries/${id}/status`, payload);
    return response.data;
  },

  // PHOTO UPLOAD
  async uploadDeliveryPhoto(id, photoData) {
    const response = await api.post(`/deliveries/${id}/photo`, photoData);
    return response.data;
  },

  async uploadPhoto(photoInput, sessionToken) {
    const { file, mimeType, base64 } = prepareUploadPhoto(photoInput);
    const privateName = /\/delivery-photos\/([a-zA-Z0-9_-]+\.jpg)$/.exec(file.uri)?.[1];
    const clientId = photoInput?.clientId || (privateName ? `legacy-proof:${privateName}` : null);
    const orderId = photoInput?.orderId || photoInput?.capture?.orderId;
    const token = sessionToken === undefined ? await AsyncStorage.getItem('token') : sessionToken;
    const url = `${api.defaults.baseURL}/upload/delivery-photo`;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 30_000);
    let task;
    let response;
    try {
      if (base64) await file.write(base64, { encoding: 'base64' });
      // Expo's global fetch no longer accepts React Native URI-only FormData
      // parts. This public native uploader streams the original private file
      // without loading another whole image or multipart copy into JS memory.
      task = file.createUploadTask(url, {
        httpMethod: 'POST',
        uploadType: UploadType.MULTIPART,
        fieldName: 'image',
        mimeType,
        parameters: {
          ...(clientId ? { clientId } : {}),
          ...(orderId ? { orderId } : {}),
        },
        headers: {
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          Accept: 'application/json',
        },
        sessionType: 'foreground',
        signal: controller.signal,
      });
      response = await task.uploadAsync();
    } catch (error) {
      if (controller.signal.aborted) throw new Error('Photo upload timed out. Please try again.');
      throw error;
    } finally {
      clearTimeout(timeout);
      task?.release();
      if (base64) {
        try { await file.delete(); } catch { /* The original inline proof is retained in its queue. */ }
      }
    }
    let payload = null;

    try {
      payload = response.body ? JSON.parse(response.body) : null;
    } catch (error) {
      payload = null;
    }

    if (!(response.status >= 200 && response.status < 300)) {
      const headers = Object.fromEntries(Object.entries(response.headers || {}).map(([key, value]) => [key.toLowerCase(), value]));
      throw Object.assign(new Error(payload?.message || 'Photo upload failed'), {
        status: response.status,
        response: { status: response.status, data: payload, headers },
      });
    }

    const photoUrl = payload?.url || payload?.data?.url || payload?.data?.photoUrl;
    if (typeof photoUrl !== 'string' || !photoUrl.trim()) {
      throw Object.assign(new Error('Photo upload returned no image URL. Please try again.'), { retryable: false });
    }
    return photoUrl;
  },

  // DELIVERY HISTORY - fetches completed deliveries with date filtering
  async getDeliveryHistory(params = {}) {
    // params: { driverId, status: 'delivered', dateFrom, dateTo }
    const response = await api.get('/deliveries', { params });
    return response.data?.data || response.data;
  },

  // TASK SPECIFIC - for bag collection tasks
  async completeBagCollectionTask(deliveryId, collectedBagIds = []) {
    const payload = {
      status: 'completed',
      bagIds: collectedBagIds
    };
    logger.log('📤 Completing bag collection task:', payload);
    const response = await api.put(`/deliveries/${deliveryId}/status`, payload);
    return response.data;
  }
};
