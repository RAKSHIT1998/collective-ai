// The extra community relays this phone publishes to and reads from, on
// top of the coordinators. A preference, not a secret.
import AsyncStorage from '@react-native-async-storage/async-storage';

const KEY = 'collective.community.relays.v1';

export async function loadRelays(): Promise<string[]> {
  const raw = await AsyncStorage.getItem(KEY);
  return raw ? (JSON.parse(raw) as string[]) : [];
}

export const saveRelays = (urls: string[]) => AsyncStorage.setItem(KEY, JSON.stringify(urls));

/** Normalises a relay address typed by a person; null when it isn't one. */
export function normaliseRelayUrl(input: string): string | null {
  let u = input.trim().replace(/\/+$/, '');
  if (!u) return null;
  if (!/^https?:\/\//i.test(u)) u = `https://${u}`;
  try {
    const parsed = new URL(u);
    if (parsed.protocol !== 'https:' && !/^(localhost|127\.|10\.|192\.168\.)/.test(parsed.hostname)) return null;
    return `${parsed.protocol}//${parsed.host}${parsed.pathname.replace(/\/+$/, '')}`;
  } catch {
    return null;
  }
}
