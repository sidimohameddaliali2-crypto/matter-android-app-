import AsyncStorage from '@react-native-async-storage/async-storage';

export type DriverSession = { ownerKey: string; driverId: string; token: string };

export function driverOwnerKey(accountId: string, driverId: string): string {
  return JSON.stringify([accountId, driverId]);
}

export async function readDriverSession(): Promise<DriverSession | null> {
  const [[, token], [, raw]] = await AsyncStorage.multiGet(['token', 'authSession']);
  if (!token || !raw) return null;
  let session;
  try {
    session = JSON.parse(raw);
  } catch {
    return null;
  }
  const accountId = session?.user?.id || session?.user?._id;
  const driverId = session?.driverProfile?.id || session?.driverProfile?._id || accountId;
  if (session?.token !== token || !accountId || !driverId) return null;
  return { ownerKey: driverOwnerKey(String(accountId), String(driverId)), driverId: String(driverId), token };
}
