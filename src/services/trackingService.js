import { requireOptionalNativeModule } from 'expo-modules-core';
import Constants from 'expo-constants';

// Production keeps its existing workflows until native capture is qualified.
export const trackingEnabled = () => Constants?.expoConfig?.extra?.environment === 'staging';
const native = () => trackingEnabled() ? requireOptionalNativeModule('MatterDriverTracking') : null;
const decode = value => typeof value === 'string' ? JSON.parse(value) : value;
let activeAccount = null;
let accountGeneration = 0;
let accountConfiguration = Promise.resolve();
const required = () => {
  const module = native();
  if (!module) throw new Error('Tracking module unavailable. Install the staging APK; Expo Go cannot track this shift.');
  return module;
};

export const trackingService = {
  async configureAccount(accountId, sessionToken = null) {
    if (!trackingEnabled()) return;
    const module = required();
    const owner = accountId ? String(accountId) : null;
    const generation = ++accountGeneration;
    activeAccount = null;
    const configured = accountConfiguration.catch(() => {}).then(async () => {
      if (generation !== accountGeneration) return;
      await module.configureAccount(owner);
      if (generation !== accountGeneration) return;
      await module.configureTransport(owner, sessionToken, Constants?.expoConfig?.extra?.apiUrl || null);
      if (generation !== accountGeneration) return;
      activeAccount = owner;
      return decode(await module.getStatus());
    });
    accountConfiguration = configured;
    return configured;
  },
  async startShift() { return decode(await required().startShift()); },
  async stopShift(reason = 'explicit_stop') { return decode(await required().stopShift(reason)); },
  async requestUpload() { return decode(await required().requestUpload()); },
  async getStatus() { return decode(await required().getStatus()); },
  async getCaptureContext() {
    if (!trackingEnabled()) return null;
    return decode(await required().getCaptureContext());
  },
  async recordPhoto(metadata) {
    if (!trackingEnabled()) return;
    return decode(await required().recordPhoto(JSON.stringify(metadata)));
  },
  async recordAction(metadata) {
    if (!trackingEnabled()) return null;
    if (!activeAccount) throw new Error('Sign in before recording delivery evidence.');
    const resourceId = metadata.resourceId;
    const value = { ...metadata, accountId: activeAccount,
      ...(metadata.eventType === 'bag.return_requested' ? { bagId: resourceId } : { deliveryId: resourceId }) };
    return decode(await required().recordAction(JSON.stringify(value)));
  },
  async getPendingUpdateCount() {
    if (!trackingEnabled()) return 0;
    return required().getPendingUpdateCount();
  },
};
