// Community keys live in the device keystore (Keychain / Android Keystore via
// SecureStore), one identity per coordinator account. They leave the phone
// only if the member makes a passphrase-encrypted backup (communityClient
// backUp), which the relay stores but cannot open. Without a backup, losing
// the phone loses access to past direct messages.
import * as SecureStore from 'expo-secure-store';
import * as Crypto from 'expo-crypto';
import AsyncStorage from '@react-native-async-storage/async-storage';
import type { CommunityIdentity } from '../core/community';
import type { IdentityStore } from '../core/communityClient';

const keyFor = (baseUrl: string, userId: string) =>
  `collective.community.v1.${userId}.${baseUrl.replace(/[^A-Za-z0-9]/g, '_')}`.slice(0, 200);

export function identityStore(baseUrl: string, userId: string): IdentityStore {
  const key = keyFor(baseUrl, userId);
  return {
    async load() {
      const raw = await SecureStore.getItemAsync(key);
      return raw ? (JSON.parse(raw) as CommunityIdentity) : null;
    },
    async save(id) {
      await SecureStore.setItemAsync(key, JSON.stringify(id), { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY });
    },
  };
}

export const random = (n: number) => Crypto.getRandomBytes(n);

// Blocked people and the "I understand" notice are preferences, not secrets.
const BLOCKED = 'collective.community.blocked.v1';
const JOINED = 'collective.community.joined.v1';

export async function loadBlocked(): Promise<Set<string>> {
  const raw = await AsyncStorage.getItem(BLOCKED);
  return new Set(raw ? (JSON.parse(raw) as string[]) : []);
}
export const saveBlocked = (s: Set<string>) => AsyncStorage.setItem(BLOCKED, JSON.stringify([...s]));
export const hasJoined = async () => (await AsyncStorage.getItem(JOINED)) === '1';
export const markJoined = () => AsyncStorage.setItem(JOINED, '1');
