let state = null;
export const updateNetworkStatus = next => { state = next; };
export const isDefinitelyOffline = () => state?.isConnected === false || state?.isInternetReachable === false;
