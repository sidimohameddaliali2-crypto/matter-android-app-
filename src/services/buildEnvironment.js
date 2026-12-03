import Constants from 'expo-constants';
export const STAGING_API = 'https://staging.matterapp.online/api';
export const IS_STAGING_BUILD = Constants.expoConfig?.extra?.environment === 'staging'
  || process.env.EXPO_PUBLIC_APP_ENV === 'staging';
export const BUILD_LABEL = Constants.expoConfig?.extra?.buildLabel || '';

export function assertStagingRequest(config) {
  if (config.baseURL !== STAGING_API || typeof config.url !== 'string'
      || !config.url.startsWith('/') || config.url.startsWith('//')
      || config.url.includes('\\') || /(?:^|\/)\.\.(?:\/|$)/.test(config.url)) {
    throw new Error('This staging build can contact only staging.matterapp.online/api.');
  }
}
