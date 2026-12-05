// Real device telemetry only. Unknown values are null, never guessed.
import * as Device from 'expo-device';
import * as Battery from 'expo-battery';
import * as Network from 'expo-network';
import * as Crypto from 'expo-crypto';
import * as SecureStore from 'expo-secure-store';
import { ed25519 } from '@noble/curves/ed25519';
import { Platform } from 'react-native';

export interface DeviceSnapshot {
  model: string | null;
  totalMemoryMb: number | null;
  batteryLevel: number | null; // 0..1
  charging: boolean | null;
  network: 'wifi' | 'cellular' | 'none' | 'other' | null;
  online: boolean;
}

export async function snapshot(): Promise<DeviceSnapshot> {
  const [level, state, net] = await Promise.all([
    Battery.getBatteryLevelAsync().catch(() => -1),
    Battery.getBatteryStateAsync().catch(() => Battery.BatteryState.UNKNOWN),
    Network.getNetworkStateAsync().catch(() => null),
  ]);
  const t = net?.type;
  return {
    model: Device.modelName ?? null,
    totalMemoryMb: Device.totalMemory ? Math.round(Device.totalMemory / 1048576) : null,
    batteryLevel: level >= 0 ? level : null,
    charging: state === Battery.BatteryState.UNKNOWN ? null : state === Battery.BatteryState.CHARGING || state === Battery.BatteryState.FULL,
    network: !t ? null : t === Network.NetworkStateType.WIFI ? 'wifi' : t === Network.NetworkStateType.CELLULAR ? 'cellular' : t === Network.NetworkStateType.NONE ? 'none' : 'other',
    online: !!net?.isConnected && net?.isInternetReachable !== false,
  };
}

const KEY = 'collective.device.ed25519.v1';
/** Device identity: Ed25519 key generated on device; private key stays in the keystore. */
export async function deviceIdentity(): Promise<{ publicKey: string }> {
  let seedHex = await SecureStore.getItemAsync(KEY);
  if (!seedHex) {
    const seed = Crypto.getRandomBytes(32);
    seedHex = Array.from(seed, (b) => b.toString(16).padStart(2, '0')).join('');
    await SecureStore.setItemAsync(KEY, seedHex, { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY });
  }
  const seed = new Uint8Array(seedHex.match(/../g)!.map((h) => parseInt(h, 16)));
  const pub = ed25519.getPublicKey(seed);
  const b64 = btoa(String.fromCharCode(...pub)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return { publicKey: b64 };
}

export const platform = Platform.OS === 'ios' ? 'ios' : Platform.OS === 'android' ? 'android' : 'web';
