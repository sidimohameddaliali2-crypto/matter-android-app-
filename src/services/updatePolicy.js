import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Application from 'expo-application';
import api from './api';
import logger from '../utils/logger';

const CACHE_KEY = 'mobile_update_policy';
const DEFAULT_MESSAGE = 'Update Delivery Driver to continue.';
export const STORE_URL = 'market://details?id=com.matterapp.online';
export const STORE_WEB_URL = 'https://play.google.com/store/apps/details?id=com.matterapp.online';

const buildNumber = (value) => {
  const text = String(value ?? '').trim();
  return /^\d+$/.test(text) && Number.isSafeInteger(Number(text)) ? Number(text) : 0;
};

export function readPolicy(payload) {
  const android = payload?.data?.android || payload?.android;
  if (!android || typeof android !== 'object') return null;
  const message = typeof android.message === 'string' && android.message.trim() ? android.message.trim().slice(0, 500) : DEFAULT_MESSAGE;
  const updateUrl = typeof android.updateUrl === 'string' && /^https:\/\/[^\s]+$/.test(android.updateUrl) ? android.updateUrl : null;
  return { minimumBuild: buildNumber(android.minimumBuild), message, updateUrl };
}

export function updateDecision(policy, installedBuild) {
  const installed = buildNumber(installedBuild);
  if (!policy || policy.minimumBuild <= 0 || installed <= 0) return { required: false };
  return installed < policy.minimumBuild
    ? { required: true, message: policy.message, updateUrl: policy.updateUrl || null, installedBuild: installed, minimumBuild: policy.minimumBuild }
    : { required: false };
}

export async function checkForRequiredUpdate({
  get = (path, options) => api.get(path, options),
  storage = AsyncStorage,
  installedBuild = Application.nativeBuildVersion,
} = {}) {
  let policy = null;
  try {
    const response = await get('/mobile/update-policy', { timeout: 8000 });
    policy = readPolicy(response?.data);
    if (policy) await storage.setItem(CACHE_KEY, JSON.stringify(policy));
  } catch (error) {
    logger.warn('Update policy unavailable, using the last saved policy:', error?.message || error);
    try {
      policy = readPolicy({ android: JSON.parse((await storage.getItem(CACHE_KEY)) || 'null') });
    } catch {
      policy = null;
    }
  }
  return updateDecision(policy, installedBuild);
}
